// The audit log: idempotent writes stamped with the token's user, who reads
// what, pagination, CSV / JSON export, and 30-day retention by alarm.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditCsv, csvField } from '../src/team/csv';
import { OrgTeam } from '../src/team/org-team';
import { TEAM_CALLER_HEADER } from '../src/team/route';
import { AUDIT_RETENTION_MS, DAY_MS } from '../src/team/team';
import type { AuditEvent, AuditRow } from '../src/team/types';
import {
  ADMIN,
  errCode,
  MEMBER,
  ORG,
  OWNER,
  TeamHarness,
} from './team-harness';

const event = (
  id: string,
  at: number,
  over: Partial<AuditEvent> = {},
): AuditEvent => ({
  id,
  at,
  kind: 'turn',
  space_id: 'sp_1',
  space_title: 'Fix login',
  project: 'app',
  where: 'computer',
  device_name: 'mac',
  agent: 'claude',
  model: 'opus',
  mode: 'edit',
  effort: 'high',
  pr_url: null,
  tools: { Read: 3, Edit: 1 },
  ...over,
});

interface Page {
  events: AuditRow[];
  cursor: string | null;
}

describe('POST /v1/team/audit', () => {
  it('stores events with user_id and email from the token, idempotent on id', async () => {
    const h = new TeamHarness();
    const forged = { ...event('ev_1', h.now), user_id: 'user_x', email: 'x@x' };
    const r = await h.json(MEMBER, 'POST', '/v1/team/audit', {
      events: [forged, event('ev_2', h.now + 1)],
    });
    expect(r).toEqual({ status: 200, body: { accepted: 2 } });
    const again = await h.json(MEMBER, 'POST', '/v1/team/audit', {
      events: [event('ev_1', h.now, { space_title: 'changed' })],
    });
    expect(again.body).toEqual({ accepted: 1 });
    const rows = h.rows(
      ORG,
      'SELECT id, user_id, email, space_title FROM team_audit ORDER BY seq',
    );
    expect(rows).toEqual([
      {
        id: 'ev_1',
        user_id: MEMBER,
        email: `${MEMBER}@example.test`,
        space_title: 'Fix login',
      },
      {
        id: 'ev_2',
        user_id: MEMBER,
        email: `${MEMBER}@example.test`,
        space_title: 'Fix login',
      },
    ]);
    // A write doesn't move the state's rev.
    expect(h.team(ORG).rev()).toBe(0);
    expect(h.alarm).toBe(h.now + DAY_MS);
  });

  it('drops events past retention or far ahead', async () => {
    const h = new TeamHarness();
    const r = await h.json(MEMBER, 'POST', '/v1/team/audit', {
      events: [
        event('old', h.now - AUDIT_RETENTION_MS - 1),
        event('ahead', h.now + 2 * DAY_MS),
        event('ok', h.now),
      ],
    });
    expect(r.body).toEqual({ accepted: 1 });
  });

  it('validates every field and the batch size', async () => {
    const h = new TeamHarness();
    const now = h.now;
    for (const e of [
      { ...event('a', now), kind: 'prompt' },
      { ...event('a', now), where: 'mars' },
      { ...event('a', now), at: -1 },
      { ...event('a', now), at: '1' },
      { ...event('a', now), id: '' },
      { ...event('a', now), space_title: 'x'.repeat(513) },
      { ...event('a', now), tools: { 'Bash:rm': 1 } },
      { ...event('a', now), tools: { Bash: 1.5 } },
      { ...event('a', now), tools: [] },
      { ...event('a', now), pr_url: 'javascript:alert(1)' },
    ]) {
      const r = await h.call(MEMBER, 'POST', '/v1/team/audit', { events: [e] });
      expect([r.status, await errCode(r)]).toEqual([400, 'cloud.bad_request']);
    }
    const many = Array.from({ length: 101 }, (_, i) => event(`e${i}`, now));
    expect(
      (await h.call(MEMBER, 'POST', '/v1/team/audit', { events: many })).status,
    ).toBe(400);
  });
});

describe('GET /v1/team/audit', () => {
  async function seeded() {
    const h = new TeamHarness();
    const t = h.now;
    await h.call(MEMBER, 'POST', '/v1/team/audit', {
      events: [event('m1', t - 3000), event('m2', t - 2000)],
    });
    await h.call(ADMIN, 'POST', '/v1/team/audit', {
      events: [
        event('a1', t - 2500),
        event('a2', t - 1000, { kind: 'shipped' }),
      ],
    });
    return h;
  }

  it('an admin reads everyone, newest first, filtered by user and range', async () => {
    const h = await seeded();
    const all = await h.json<Page>(ADMIN, 'GET', '/v1/team/audit');
    expect(all.body.events.map((e) => e.id)).toEqual(['a2', 'm2', 'a1', 'm1']);
    expect(all.body.cursor).toBeNull();
    expect(all.body.events[0]).toEqual({
      ...event('a2', h.now - 1000, { kind: 'shipped' }),
      user_id: ADMIN,
      email: `${ADMIN}@example.test`,
    });
    const mine = await h.json<Page>(
      ADMIN,
      'GET',
      `/v1/team/audit?user=${MEMBER}`,
    );
    expect(mine.body.events.map((e) => e.id)).toEqual(['m2', 'm1']);
    const range = await h.json<Page>(
      ADMIN,
      'GET',
      `/v1/team/audit?from=${h.now - 2500}&to=${h.now - 2000}`,
    );
    expect(range.body.events.map((e) => e.id)).toEqual(['m2', 'a1']);
  });

  it('a member reads only their own rows', async () => {
    const h = await seeded();
    const own = await h.json<Page>(MEMBER, 'GET', '/v1/team/audit');
    expect(own.body.events.map((e) => e.id)).toEqual(['m2', 'm1']);
    const other = await h.call(MEMBER, 'GET', `/v1/team/audit?user=${ADMIN}`);
    expect([other.status, await errCode(other)]).toEqual([
      403,
      'team.forbidden',
    ]);
    const csv = await h.call(MEMBER, 'GET', '/v1/team/audit?format=csv');
    expect((await csv.text()).split('\r\n').filter(Boolean)).toHaveLength(3);
  });

  it('pages with a cursor, limit ≤ 500', async () => {
    const h = await seeded();
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor ? `&cursor=${cursor}` : '';
      const p = await h.json<Page>(ADMIN, 'GET', `/v1/team/audit?limit=3${q}`);
      ids.push(...p.body.events.map((e) => e.id));
      cursor = p.body.cursor;
    } while (cursor);
    expect(ids).toEqual(['a2', 'm2', 'a1', 'm1']);
    for (const q of [
      'limit=501',
      'limit=0',
      'cursor=x',
      'from=abc',
      'format=xml',
    ]) {
      expect((await h.call(ADMIN, 'GET', `/v1/team/audit?${q}`)).status).toBe(
        400,
      );
    }
  });

  it('exports every row in range as a CSV or JSON download', async () => {
    const h = await seeded();
    const r = await h.call(ADMIN, 'GET', '/v1/team/audit?format=csv&limit=1');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(r.headers.get('content-disposition')).toBe(
      'attachment; filename="team-audit.csv"',
    );
    const lines = (await r.text()).split('\r\n');
    expect(lines[0]).toBe(
      'id,at,user_id,email,kind,space_id,space_title,project,where,device_name,agent,model,mode,effort,pr_url,tools',
    );
    expect(lines.slice(1, -1).map((l) => l.split(',')[0])).toEqual([
      'm1',
      'a1',
      'm2',
      'a2',
    ]);
    expect(lines[1]).toBe(
      `m1,${h.now - 3000},${MEMBER},${MEMBER}@example.test,turn,sp_1,Fix login,app,computer,mac,claude,opus,edit,high,,Read:3;Edit:1`,
    );
    const j = await h.call(ADMIN, 'GET', '/v1/team/audit?format=json');
    expect(j.headers.get('content-disposition')).toContain('attachment');
    const body = (await j.json()) as { events: AuditRow[] };
    expect(body.events.map((e) => e.id)).toEqual(['m1', 'a1', 'm2', 'a2']);
  });
});

describe('CSV', () => {
  it('quotes per RFC 4180 and defuses formulas', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('two\nlines')).toBe('"two\nlines"');
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvField('-1')).toBe("'-1");
    expect(csvField(null)).toBe('');
    expect(csvField(12)).toBe('12');
    const row: AuditRow = {
      ...event('e', 1, { tools: null, space_title: null }),
      user_id: 'u',
      email: '',
    };
    expect(auditCsv([row]).split('\r\n')[1]).toBe(
      'e,1,u,,turn,sp_1,,app,computer,mac,claude,opus,edit,high,,',
    );
  });
});

describe('retention', () => {
  it('prune drops rows past 30 days and says when to wake next', async () => {
    const h = new TeamHarness();
    await h.call(MEMBER, 'POST', '/v1/team/audit', {
      events: [event('e1', h.now - 10 * DAY_MS), event('e2', h.now)],
    });
    h.now += 20 * DAY_MS + 1;
    expect(h.team(ORG).prune()).toBe(h.now + DAY_MS);
    expect(h.rows(ORG, 'SELECT id FROM team_audit')).toEqual([{ id: 'e2' }]);
    h.now += 10 * DAY_MS;
    expect(h.team(ORG).prune()).toBeNull();
    expect(h.rows(ORG, 'SELECT id FROM team_audit')).toEqual([]);
  });
});

describe('the OrgTeam shell', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function shell() {
    const db = new DatabaseSync(':memory:');
    const alarms: Array<number | null> = [];
    let alarm: number | null = null;
    const state = {
      storage: {
        sql: {
          exec: (q: string, ...b: unknown[]) => ({
            toArray: () => db.prepare(q).all(...b),
          }),
        },
        getAlarm: async () => alarm,
        setAlarm: async (at: number) => {
          alarm = at;
          alarms.push(at);
        },
        deleteAlarm: async () => {
          alarm = null;
          alarms.push(null);
        },
      },
    } as unknown as DurableObjectState;
    const team = new OrgTeam(state, {
      WORKOS_API_KEY: 'sk_test',
      WORKOS_API_BASE: 'https://api.workos.test',
      TEAM_ORGS: '*',
    });
    return { db, team, alarms, alarm: () => alarm };
  }

  // WorkOS over fetch, as the DO's real client calls it.
  function fakeWorkosFetch() {
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      if (url.pathname === `/organizations/${ORG}`) {
        return Response.json({ id: ORG, name: 'Acme' });
      }
      if (url.pathname === '/user_management/organization_memberships') {
        return Response.json({
          data: [
            {
              id: 'om_1',
              user_id: url.searchParams.get('user_id'),
              organization_id: ORG,
              status: 'active',
              role: { slug: 'member' },
            },
          ],
        });
      }
      if (url.pathname.startsWith('/user_management/users/')) {
        return Response.json({ id: 'u', email: 'u@acme.test' });
      }
      return new Response('{}', { status: 404 });
    });
  }

  const post = (team: OrgTeam, path: string, body: unknown) =>
    team.fetch(
      new Request(`https://team.internal${path}`, {
        method: 'POST',
        headers: {
          [TEAM_CALLER_HEADER]: JSON.stringify({
            userId: OWNER,
            orgId: ORG,
            role: 'member',
          }),
        },
        body: JSON.stringify(body),
      }),
    );

  it('refuses a request without the caller header', async () => {
    const { team } = shell();
    const r = await team.fetch(
      new Request('https://team.internal/v1/team/state'),
    );
    expect(r.status).toBe(400);
  });

  it('sets the alarm a day out on the first write, never again while one is set', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
    fakeWorkosFetch();
    const s = shell();
    const now = Date.now();
    const r = await post(s.team, '/v1/team/audit', {
      events: [event('e1', now)],
    });
    expect(r.status).toBe(200);
    await post(s.team, '/v1/team/audit', { events: [event('e2', now)] });
    expect(s.alarms).toEqual([now + DAY_MS]);
  });

  it('the alarm prunes and sets the next one a day out, or none when nothing waits', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
    const s = shell();
    const now = Date.now();
    s.db
      .prepare(
        `INSERT INTO team_audit (id, at, user_id, email, kind, space_id, where_)
         VALUES ('old', ?, 'u', 'e', 'turn', 's', 'computer'), ('new', ?, 'u', 'e', 'turn', 's', 'computer')`,
      )
      .all(now - AUDIT_RETENTION_MS - 1, now);
    await s.team.alarm();
    expect(s.db.prepare('SELECT id FROM team_audit').all()).toEqual([
      { id: 'new' },
    ]);
    expect(s.alarms).toEqual([now + DAY_MS]);
    vi.setSystemTime(now + AUDIT_RETENTION_MS + 1);
    await s.team.alarm();
    expect(s.db.prepare('SELECT id FROM team_audit').all()).toEqual([]);
    expect(s.alarms).toEqual([now + DAY_MS]);
  });

  it('an org purge empties every table and drops the alarm', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
    fakeWorkosFetch();
    const s = shell();
    await post(s.team, '/v1/team/audit', { events: [event('e1', Date.now())] });
    const r = await post(s.team, '/internal/team/purge', { scope: 'org' });
    expect(r.status).toBe(200);
    expect(s.db.prepare('SELECT * FROM team_audit').all()).toEqual([]);
    expect(s.alarm()).toBeNull();
  });
});
