import { beforeEach, describe, expect, it } from 'vitest';
import type { HttpFetch } from '../src/auth/workos';
import { memoryStorage } from '../src/keys/storage-types';
import {
  createTeamSync,
  parseCached,
  policyOf,
  resetTeam,
  teamKey,
  teamScope,
  useTeam,
  TEAM_POLL_MS,
} from '../src/state/team';
import { createTeamApi, isNoPlan, TeamError } from '../src/team/client';

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fake cloud: answers per path, records every request. */
function fakeCloud(
  answer: (path: string, call: Call) => { status: number; body?: unknown },
) {
  const calls: Call[] = [];
  const fetch: HttpFetch = async (url, init) => {
    const call = { url, headers: init.headers };
    calls.push(call);
    const path = url.replace('https://api.test/', '');
    const r = answer(path, call);
    return {
      status: r.status,
      text: async () =>
        r.body === undefined
          ? ''
          : typeof r.body === 'string'
            ? r.body
            : JSON.stringify(r.body),
    };
  };
  return { fetch, calls };
}

const STATE = {
  team: true,
  org_id: 'org_1',
  rev: 7,
  role: 'member',
  repos: ['github:acme/app'],
  assignments: [
    {
      pr: 'github:acme/app#12',
      assignee: { kind: 'user', user_id: 'u1' },
      assigned_by: 'u2',
      assigned_at: 1000,
      state: 'open',
      done_at: null,
    },
    { pr: 'github:acme/app#13', assignee: { kind: 'robot' } },
  ],
  skills: [],
  config_yaml: null,
  policy: {
    agents: ['claude', 'codex'],
    models: null,
    modes: ['ask', 'plan', 'bogus'],
    max_effort: 'high',
    cloud_hours_per_member: 20,
    member_overrides: { u1: { cloud_hours: 40 } },
  },
};

describe('team client', () => {
  it('state: bearer, If-None-Match from the rev, 304 → unchanged', async () => {
    const { fetch, calls } = fakeCloud((_, c) =>
      c.headers['if-none-match'] === '"7"'
        ? { status: 304 }
        : { status: 200, body: STATE },
    );
    const api = createTeamApi('https://api.test/', fetch);
    const s = await api.state('tok');
    expect(calls[0].url).toBe('https://api.test/v1/team/state');
    expect(calls[0].headers.authorization).toBe('Bearer tok');
    expect(calls[0].headers['if-none-match']).toBeUndefined();
    expect(s !== 'unchanged' && s.team && s.rev).toBe(7);
    // Malformed parts dropped, not trusted.
    if (s !== 'unchanged' && s.team) {
      expect(s.assignments).toHaveLength(1);
      expect(s.policy.modes).toEqual(['ask', 'plan']);
      expect(s.policy.member_overrides.u1).toEqual({ cloud_hours: 40 });
    }
    expect(await api.state('tok', 7)).toBe('unchanged');
  });

  it('state: {team:false}', async () => {
    const { fetch } = fakeCloud(() => ({ status: 200, body: { team: false } }));
    expect(await createTeamApi('https://api.test', fetch).state('t')).toEqual({
      team: false,
    });
  });

  it('members and audit', async () => {
    const { fetch, calls } = fakeCloud((path) =>
      path.startsWith('v1/team/members')
        ? {
            status: 200,
            body: {
              members: [
                {
                  user_id: 'u1',
                  email: 'a@x',
                  name: 'Ann',
                  role: 'owner',
                  joined_at: 1,
                },
                { user_id: 'u2', email: 'b@x', role: 'nobody' },
              ],
              invites: [{ id: 'i1', email: 'c@x', role: 'member' }],
              seats: { used: 7, purchased: 10 },
            },
          }
        : {
            status: 200,
            body: {
              events: [
                {
                  id: 'e1',
                  at: 5,
                  kind: 'shipped',
                  user_id: 'u1',
                  where: 'cloud',
                },
                { id: 'e2', at: 5, kind: 'nope' },
              ],
              cursor: null,
            },
          },
    );
    const api = createTeamApi('https://api.test', fetch);
    const m = await api.members('t');
    expect(m.members.map((x) => x.user_id)).toEqual(['u1']);
    expect(m.invites).toHaveLength(1);
    expect(m.seats).toEqual({ used: 7, purchased: 10 });
    const a = await api.audit('t', { from: 100, user: 'u1', limit: 9999 });
    expect(calls[1].url).toBe(
      'https://api.test/v1/team/audit?from=100&user=u1&limit=500',
    );
    expect(a.events.map((e) => e.id)).toEqual(['e1']);
    expect(a.events[0].where).toBe('cloud');
  });

  it('refusals: 402 plan.limit_reached with its upgrade url, 403s, 5xx', async () => {
    const { fetch } = fakeCloud((path) => {
      if (path === 'v1/team/members')
        return {
          status: 402,
          body: {
            error: {
              code: 'plan.limit_reached',
              message: 'Team plan needed',
              limit: 'team',
              upgrade_url: 'https://theodore.cloud/pricing',
            },
          },
        };
      if (path.startsWith('v1/team/audit'))
        return {
          status: 403,
          body: { error: { code: 'team.forbidden', message: 'no' } },
        };
      return { status: 503, body: 'down' };
    });
    const api = createTeamApi('https://api.test', fetch);
    const e = await api.members('t').catch((x: unknown) => x);
    expect(isNoPlan(e)).toBe(true);
    expect((e as TeamError).upgradeUrl).toBe('https://theodore.cloud/pricing');
    const f = (await api.audit('t').catch((x: unknown) => x)) as TeamError;
    expect([f.status, f.code]).toEqual([403, 'team.forbidden']);
    const g = (await api.state('t').catch((x: unknown) => x)) as TeamError;
    expect([g.status, g.code]).toEqual([503, 'network']);
  });

  it('a non-https upgrade url is dropped', async () => {
    const { fetch } = fakeCloud(() => ({
      status: 402,
      body: {
        error: {
          code: 'plan.limit_reached',
          message: 'x',
          upgrade_url: 'javascript:alert(1)',
        },
      },
    }));
    const e = (await createTeamApi('https://api.test', fetch)
      .members('t')
      .catch((x: unknown) => x)) as TeamError;
    expect(e.upgradeUrl).toBeNull();
  });

  it('a transport error is network', async () => {
    const fetch: HttpFetch = async () => {
      throw new Error('offline');
    };
    const e = (await createTeamApi('https://api.test', fetch)
      .state('t')
      .catch((x: unknown) => x)) as TeamError;
    expect([e.status, e.code]).toEqual([0, 'network']);
  });
});

describe('team sync', () => {
  beforeEach(() => resetTeam());

  const scope = { userId: 'u1', orgId: 'org_1' };

  function setup(answer: Parameters<typeof fakeCloud>[0]) {
    const cloud = fakeCloud(answer);
    const storage = memoryStorage();
    let tick: (() => void) | null = null;
    let active: ((on: boolean) => void) | null = null;
    const sync = createTeamSync({
      api: createTeamApi('https://api.test', cloud.fetch),
      storage,
      token: async () => 'tok',
      orgName: async () => 'Acme',
      onActive: (l) => {
        active = l;
        return () => {};
      },
      timers: {
        every: (fn, ms) => {
          expect(ms).toBe(TEAM_POLL_MS);
          tick = fn;
          return 1;
        },
        clear: () => {
          tick = null;
        },
      },
    });
    return {
      sync,
      storage,
      calls: cloud.calls,
      tick: () => tick?.(),
      timerOn: () => tick !== null,
      setActive: (on: boolean) => active?.(on),
    };
  }

  it('fetches on scope, keeps it, revalidates with the rev', async () => {
    const t = setup((_, c) =>
      c.headers['if-none-match']
        ? { status: 304 }
        : { status: 200, body: STATE },
    );
    await t.sync.setScope(scope);
    const s = useTeam.getState();
    expect(s.orgName).toBe('Acme');
    expect(policyOf(s)?.agents).toEqual(['claude', 'codex']);
    const saved = parseCached(await t.storage.get(teamKey(teamScope(scope))));
    expect(saved?.orgName).toBe('Acme');
    // Every 60 s: If-None-Match, 304 keeps it.
    t.tick();
    await t.sync.refresh();
    expect(t.calls.at(-1)?.headers['if-none-match']).toBe('"7"');
    expect(policyOf(useTeam.getState())?.max_effort).toBe('high');
  });

  it('offline: the cached copy shows, marked stale', async () => {
    const t = setup(() => ({ status: 200, body: STATE }));
    await t.sync.setScope(scope);
    resetTeam();
    const offline = createTeamSync({
      api: createTeamApi('https://api.test', async () => {
        throw new Error('offline');
      }),
      storage: t.storage,
      token: async () => 'tok',
      orgName: async () => null,
      onActive: () => () => {},
      timers: { every: () => 1, clear: () => {} },
    });
    await offline.setScope(scope);
    const s = useTeam.getState();
    expect(s.stale).toBe(true);
    expect(s.orgName).toBe('Acme');
    expect(policyOf(s)?.cloud_hours_per_member).toBe(20);
  });

  it('foreground refetches; background stops the timer', async () => {
    const t = setup(() => ({ status: 200, body: STATE }));
    await t.sync.setScope(scope);
    expect(t.timerOn()).toBe(true);
    t.setActive(false);
    expect(t.timerOn()).toBe(false);
    const before = t.calls.length;
    t.setActive(true);
    await t.sync.refresh();
    expect(t.calls.length).toBeGreaterThan(before);
    expect(t.timerOn()).toBe(true);
  });

  it('org switch: the other org starts empty, then its own state', async () => {
    const t = setup(() => ({ status: 200, body: { team: false } }));
    await t.sync.setScope(scope);
    expect(useTeam.getState().state).toEqual({ team: false });
    expect(policyOf(useTeam.getState())).toBeNull();
    await t.sync.setScope(null);
    expect(useTeam.getState().state).toBeNull();
    expect(useTeam.getState().scope).toBeNull();
  });
});
