// /v1/team/*: the gate (token, org, personal org, plan, role), team org
// creation, the state with its ETag, CORS, and the Worker's plumbing.
import { describe, expect, it } from 'vitest';
import type { TeamState } from '../src/team/types';
import {
  ADMIN,
  errCode,
  MEMBER,
  ORG,
  OUTSIDER,
  OWNER,
  PERSONAL,
  TeamHarness,
  WEB,
} from './team-harness';

describe('the gate', () => {
  it('refuses a missing or forged token', async () => {
    const h = new TeamHarness();
    const r = await h.call(null, 'GET', '/v1/team/state');
    expect(r.status).toBe(401);
    expect(await errCode(r)).toBe('cloud.unauthorized');
  });

  it('refuses a token without org_id: 403 team.no_org', async () => {
    const h = new TeamHarness();
    for (const [m, p] of [
      ['GET', '/v1/team/state'],
      ['GET', '/v1/team/members'],
      ['PUT', '/v1/team/repos'],
    ] as const) {
      const r = await h.call(OWNER, m, p, m === 'GET' ? undefined : {}, {
        org: null,
      });
      expect([p, r.status, await errCode(r)]).toEqual([p, 403, 'team.no_org']);
    }
  });

  it('refuses a personal org: 403 team.personal_org, but state is team:false', async () => {
    const h = new TeamHarness();
    h.enabled.add(PERSONAL);
    const r = await h.call(OWNER, 'GET', '/v1/team/members', undefined, {
      org: PERSONAL,
    });
    expect(r.status).toBe(403);
    expect(await errCode(r)).toBe('team.personal_org');
    const s = await h.json(OWNER, 'GET', '/v1/team/state', undefined, {
      org: PERSONAL,
    });
    expect(s).toEqual({ status: 200, body: { team: false } });
  });

  it('refuses an org without team on: 402 plan.limit_reached with the limit and upgrade url', async () => {
    const h = new TeamHarness();
    h.enabled.clear();
    const r = await h.json(OWNER, 'PUT', '/v1/team/repos', { repos: [] });
    expect(r.status).toBe(402);
    expect(r.body).toEqual({
      error: {
        code: 'plan.limit_reached',
        message: expect.stringContaining('Acme'),
        limit: 'team',
        upgrade_url: 'https://theodore.test/upgrade',
      },
    });
    const s = await h.json(MEMBER, 'GET', '/v1/team/state');
    expect(s).toEqual({ status: 200, body: { team: false } });
  });

  it('refuses a role below the route: 403 team.forbidden', async () => {
    const h = new TeamHarness();
    for (const [m, p, b] of [
      ['PUT', '/v1/team/repos', { repos: [] }],
      ['PUT', '/v1/team/skills/x', { description: '', body: '' }],
      ['DELETE', '/v1/team/skills/x', undefined],
      ['PUT', '/v1/team/config', { yaml: null }],
      ['PUT', '/v1/team/policy', {}],
      ['POST', '/v1/team/invites', { email: 'a@b.test', role: 'member' }],
      ['DELETE', '/v1/team/invites/invitation_1', undefined],
      ['PATCH', `/v1/team/members/${ADMIN}`, { role: 'member' }],
      ['DELETE', `/v1/team/members/${ADMIN}`, undefined],
    ] as const) {
      const r = await h.call(MEMBER, m, p, b);
      expect([m, p, r.status, await errCode(r)]).toEqual([
        m,
        p,
        403,
        'team.forbidden',
      ]);
    }
  });

  it('refuses someone who is not in the org even with a token naming it', async () => {
    const h = new TeamHarness();
    const r = await h.call(OUTSIDER, 'PUT', '/v1/team/assignments', {
      pr: 'github:acme/app#1',
      assignee: null,
    });
    expect(r.status).toBe(403);
    expect(await errCode(r)).toBe('team.forbidden');
  });

  it('writes re-read the role from WorkOS; reads trust the token', async () => {
    const h = new TeamHarness();
    // The token still says admin, WorkOS already says member.
    h.workos.memberships_.find((m) => m.user_id === ADMIN)!.role = {
      slug: 'member',
    };
    const w = await h.call(
      ADMIN,
      'PUT',
      '/v1/team/repos',
      { repos: [] },
      {
        role: 'admin',
      },
    );
    expect(w.status).toBe(403);
    const r = await h.json<{ events: unknown[] }>(
      ADMIN,
      'GET',
      `/v1/team/audit?user=${OWNER}`,
      undefined,
      { role: 'admin' },
    );
    expect(r.status).toBe(200);
  });

  it('caches the WorkOS role for 60 s', async () => {
    const h = new TeamHarness();
    const put = () => h.call(ADMIN, 'PUT', '/v1/team/repos', { repos: [] });
    expect((await put()).status).toBe(200);
    h.workos.calls = [];
    expect((await put()).status).toBe(200);
    expect(h.workos.calls.filter((c) => c === 'listMemberships')).toEqual([]);
    h.workos.memberships_.find((m) => m.user_id === ADMIN)!.role = {
      slug: 'member',
    };
    expect((await put()).status).toBe(200);
    h.now += 60_000;
    expect((await put()).status).toBe(403);
  });

  it('answers 404 and 405 inside /v1/team/', async () => {
    const h = new TeamHarness();
    const nf = await h.call(OWNER, 'GET', '/v1/team/nope');
    expect([nf.status, await errCode(nf)]).toEqual([404, 'cloud.not_found']);
    const m = await h.call(OWNER, 'POST', '/v1/team/state', {});
    expect([m.status, await errCode(m)]).toEqual([405, 'cloud.method']);
    const orgs = await h.call(OWNER, 'GET', '/v1/team/orgs');
    expect(orgs.status).toBe(405);
  });

  it('refuses a body that is not a JSON object, or over 64 KiB', async () => {
    const h = new TeamHarness();
    const deps = await h.deps();
    const { handle } = await import('../src/index');
    const send = (body: string) =>
      h.token(OWNER).then((t) =>
        handle(
          new Request('https://cloud.test/v1/team/repos', {
            method: 'PUT',
            headers: { authorization: `Bearer ${t}` },
            body,
          }),
          () => deps,
        ),
      );
    expect(await errCode(await send('[1]'))).toBe('cloud.bad_request');
    const big = await send(JSON.stringify({ repos: 'x'.repeat(70_000) }));
    expect([big.status, await errCode(big)]).toEqual([413, 'cloud.too_large']);
  });

  it('answers 500 cloud.config without the binding', async () => {
    const h = new TeamHarness();
    const deps = { ...(await h.deps()), team: undefined };
    const { handle } = await import('../src/index');
    const r = await handle(
      new Request('https://cloud.test/v1/team/state', {
        headers: { authorization: `Bearer ${await h.token(OWNER)}` },
      }),
      () => deps,
    );
    expect([r.status, await errCode(r)]).toEqual([500, 'cloud.config']);
  });
});

describe('POST /v1/team/orgs', () => {
  it('creates a team org (no external id) with the caller as owner, no org_id needed', async () => {
    const h = new TeamHarness();
    const r = await h.json<{ organization_id: string }>(
      OUTSIDER,
      'POST',
      '/v1/team/orgs',
      { name: '  Globex  ' },
      { org: null },
    );
    expect(r.status).toBe(200);
    const org = h.workos.orgs.find((o) => o.id === r.body.organization_id)!;
    expect(org).toEqual({ id: r.body.organization_id, name: 'Globex' });
    expect(
      h.workos.memberships_
        .filter((m) => m.organization_id === org.id)
        .map((m) => [m.user_id, m.role?.slug, m.status]),
    ).toEqual([[OUTSIDER, 'owner', 'active']]);
    // One seat, reported.
    expect(h.seatsReported).toEqual([[org.id, 1]]);
  });

  it('validates the name', async () => {
    const h = new TeamHarness();
    for (const name of ['', '   ', 'x'.repeat(129), 3]) {
      const r = await h.call(OWNER, 'POST', '/v1/team/orgs', { name });
      expect([name, r.status]).toEqual([name, 400]);
    }
  });
});

describe('GET /v1/team/state', () => {
  it('answers the state with an ETag, then 304 on If-None-Match', async () => {
    const h = new TeamHarness();
    const r = await h.call(MEMBER, 'GET', '/v1/team/state');
    expect(r.status).toBe(200);
    expect(r.headers.get('etag')).toBe('"0"');
    const s = (await r.json()) as TeamState;
    expect(s).toEqual({
      team: true,
      org_id: ORG,
      rev: 0,
      role: 'member',
      repos: [],
      assignments: [],
      skills: [],
      config_yaml: null,
      policy: {
        agents: null,
        models: null,
        modes: null,
        max_effort: null,
        cloud_hours_per_member: null,
        member_overrides: {},
      },
    });
    const same = await h.call(MEMBER, 'GET', '/v1/team/state', undefined, {
      headers: { 'if-none-match': '"0"' },
    });
    expect(same.status).toBe(304);
    expect(same.headers.get('etag')).toBe('"0"');
    expect(await same.text()).toBe('');

    await h.call(ADMIN, 'PUT', '/v1/team/repos', {
      repos: ['github:acme/app'],
    });
    const changed = await h.call(MEMBER, 'GET', '/v1/team/state', undefined, {
      headers: { 'if-none-match': '"0"' },
    });
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).toBe('"1"');
    expect(((await changed.json()) as TeamState).repos).toEqual([
      'github:acme/app',
    ]);
  });

  it('names the role from the token; a token without one asks WorkOS', async () => {
    const h = new TeamHarness();
    const a = await h.json<TeamState>(OWNER, 'GET', '/v1/team/state');
    expect(a.body.role).toBe('owner');
    const b = await h.json<TeamState>(
      ADMIN,
      'GET',
      '/v1/team/state',
      undefined,
      {
        role: null,
      },
    );
    expect(b.body.role).toBe('admin');
  });
});

describe('CORS', () => {
  it('preflights the team routes for the web app: PUT, PATCH, If-None-Match', async () => {
    const h = new TeamHarness();
    const r = await h.call(
      null,
      'OPTIONS',
      '/v1/team/members/user_1',
      undefined,
      {
        headers: { origin: WEB },
      },
    );
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(r.headers.get('access-control-allow-methods')).toBe(
      'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    );
    expect(r.headers.get('access-control-allow-headers')).toContain(
      'If-None-Match',
    );
    const other = await h.call(null, 'OPTIONS', '/v1/team/state', undefined, {
      headers: { origin: 'https://evil.test' },
    });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers with the origin and exposes ETag', async () => {
    const h = new TeamHarness();
    const r = await h.call(MEMBER, 'GET', '/v1/team/state', undefined, {
      headers: { origin: WEB },
    });
    expect(r.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(r.headers.get('access-control-expose-headers')).toContain('ETag');
  });
});

describe('rev', () => {
  it('is per org and bumped by every write', async () => {
    const h = new TeamHarness();
    const revs: number[] = [];
    const put = async (p: string, b: unknown) => {
      const r = await h.json<{ rev: number }>(ADMIN, 'PUT', p, b);
      expect(r.status).toBe(200);
      revs.push(r.body.rev);
    };
    await put('/v1/team/repos', { repos: [] });
    await put('/v1/team/config', { yaml: 'a: 1' });
    await put('/v1/team/skills/review', { description: 'd', body: 'b' });
    await put('/v1/team/policy', {});
    await put('/v1/team/assignments', {
      pr: 'github:acme/app#1',
      assignee: { kind: 'user', user_id: MEMBER },
    });
    expect(revs).toEqual([1, 2, 3, 4, 5]);
    expect(h.team(ORG).rev()).toBe(5);
  });
});
