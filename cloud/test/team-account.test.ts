// DELETE /v1/account and Team: in an org shared with others the user's
// assignments are unassigned, their policy override dropped, their audit
// rows kept (to age out) with the email blanked; an org that goes with the
// user loses its whole team store.
import { describe, expect, it } from 'vitest';
import { handle } from '../src/index';
import { TEAM_TABLES } from '../src/team/team';
import {
  ADMIN,
  errCode,
  MEMBER,
  ORG,
  ORIGIN,
  TeamHarness,
} from './team-harness';

const SOLO = 'org_solo';

async function setup() {
  const h = new TeamHarness();
  h.workos.orgs.push({ id: SOLO, name: 'Side project' });
  h.workos.addMembership(MEMBER, SOLO, 'owner');
  h.enabled.add(SOLO);

  const assign = (pr: string, assignee: unknown) =>
    h.call(ADMIN, 'PUT', '/v1/team/assignments', { pr, assignee });
  await assign('github:acme/app#1', { kind: 'user', user_id: MEMBER });
  await assign('github:acme/app#2', { kind: 'agent', runner_user_id: MEMBER });
  await assign('github:acme/app#3', { kind: 'user', user_id: ADMIN });
  await h.call(ADMIN, 'PUT', '/v1/team/policy', {
    cloud_hours_per_member: 5,
    member_overrides: {
      [MEMBER]: { cloud_hours: 1 },
      [ADMIN]: { cloud_hours: 9 },
    },
  });
  const ev = (id: string) => ({
    id,
    at: h.now,
    kind: 'turn',
    space_id: 's',
    space_title: null,
    project: null,
    where: 'computer',
    device_name: null,
    agent: null,
    model: null,
    mode: null,
    effort: null,
    pr_url: null,
    tools: null,
  });
  await h.call(MEMBER, 'POST', '/v1/team/audit', { events: [ev('m1')] });
  await h.call(ADMIN, 'POST', '/v1/team/audit', { events: [ev('a1')] });
  // The solo org's store, with a row in every table.
  await h.call(
    MEMBER,
    'PUT',
    '/v1/team/repos',
    { repos: ['github:me/x'] },
    { org: SOLO },
  );
  await h.call(
    MEMBER,
    'PUT',
    '/v1/team/skills/s',
    { description: '', body: 'b' },
    { org: SOLO },
  );
  await h.call(
    MEMBER,
    'POST',
    '/v1/team/invites',
    { email: 'f@x.test', role: 'member' },
    {
      org: SOLO,
    },
  );
  await h.call(
    MEMBER,
    'PUT',
    '/v1/team/assignments',
    { pr: 'github:me/x#1', assignee: { kind: 'user', user_id: MEMBER } },
    { org: SOLO },
  );
  await h.call(
    MEMBER,
    'POST',
    '/v1/team/audit',
    { events: [ev('s1')] },
    { org: SOLO },
  );
  for (const t of TEAM_TABLES) {
    expect([t, h.rows(SOLO, `SELECT * FROM ${t}`).length > 0]).toEqual([
      t,
      true,
    ]);
  }
  const deps = await h.deps();
  const call = async () =>
    handle(
      new Request(`${ORIGIN}/v1/account`, {
        method: 'DELETE',
        headers: {
          authorization: `Bearer ${await h.token(MEMBER, { org: null })}`,
        },
      }),
      () => deps,
    );
  return { h, call };
}

describe('account deletion and Team', () => {
  it('purges the user in a shared org and the whole store of an org that goes', async () => {
    const { h, call } = await setup();
    const r = await call();
    expect(r.status).toBe(204);

    expect(h.rows(ORG, 'SELECT pr FROM team_assignments')).toEqual([
      { pr: 'github:acme/app#3' },
    ]);
    expect(
      h.rows(ORG, 'SELECT id, user_id, email FROM team_audit ORDER BY id'),
    ).toEqual([
      { id: 'a1', user_id: ADMIN, email: `${ADMIN}@example.test` },
      { id: 'm1', user_id: MEMBER, email: '' },
    ]);
    const policy = JSON.parse(
      String(
        h.rows(ORG, "SELECT value FROM team_meta WHERE key = 'policy'")[0]!
          .value,
      ),
    ) as {
      member_overrides: Record<string, unknown>;
      cloud_hours_per_member: number;
    };
    expect(policy.member_overrides).toEqual({ [ADMIN]: { cloud_hours: 9 } });
    expect(policy.cloud_hours_per_member).toBe(5);

    for (const t of TEAM_TABLES) {
      expect([t, h.rows(SOLO, `SELECT * FROM ${t}`)]).toEqual([t, []]);
    }
    expect(h.alarm).toBeNull();
    expect(h.workos.orgs.some((o) => o.id === SOLO)).toBe(false);
    expect(h.workos.deletedUsers.has(MEMBER)).toBe(true);
  });

  it('is idempotent', async () => {
    const { h, call } = await setup();
    expect((await call()).status).toBe(204);
    expect((await call()).status).toBe(204);
    expect(h.rows(ORG, 'SELECT pr FROM team_assignments')).toHaveLength(1);
  });

  it('a team store that fails stops before anything is deleted in WorkOS', async () => {
    const { h, call } = await setup();
    h.failing = true;
    const r = await call();
    expect([r.status, await errCode(r)]).toEqual([500, 'cloud.internal']);
    expect(h.workos.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
  });
});
