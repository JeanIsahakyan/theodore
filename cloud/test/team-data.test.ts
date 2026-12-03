// Repos, assignments, skills, config defaults and policy: validation,
// storage, what the state shows, and the policy check.
import { describe, expect, it } from 'vitest';
import { defaultTeamPlans, memberCapCheck } from '../src/team/plans';
import { checkPolicy, listed } from '../src/team/policy';
import { DAY_MS } from '../src/team/team';
import {
  DEFAULT_POLICY,
  type Assignment,
  type Policy,
  type TeamState,
} from '../src/team/types';
import {
  ADMIN,
  errCode,
  MEMBER,
  ORG,
  OWNER,
  PERSONAL,
  TeamHarness,
} from './team-harness';

const state = async (h: TeamHarness) =>
  (await h.json<TeamState>(MEMBER, 'GET', '/v1/team/state')).body;

describe('PUT /v1/team/repos', () => {
  it('stores github:owner/name, deduplicated, at most 200', async () => {
    const h = new TeamHarness();
    const r = await h.json(ADMIN, 'PUT', '/v1/team/repos', {
      repos: ['github:acme/app', 'github:acme/api', 'github:acme/app'],
    });
    expect(r).toEqual({ status: 200, body: { rev: 1 } });
    expect((await state(h)).repos).toEqual([
      'github:acme/app',
      'github:acme/api',
    ]);
    for (const repos of [
      ['acme/app'],
      ['github:acme'],
      ['gitlab:acme/app'],
      ['github:acme/app#1'],
      'github:acme/app',
      Array.from({ length: 201 }, (_, i) => `github:acme/r${i}`),
    ]) {
      const bad = await h.call(ADMIN, 'PUT', '/v1/team/repos', { repos });
      expect(bad.status).toBe(400);
    }
  });
});

describe('assignments', () => {
  it('assigns, reassigns, unassigns; any member', async () => {
    const h = new TeamHarness();
    const pr = 'github:acme/app#12';
    const a = await h.json<{ assignment: Assignment; rev: number }>(
      MEMBER,
      'PUT',
      '/v1/team/assignments',
      { pr, assignee: { kind: 'user', user_id: ADMIN } },
    );
    expect(a.body).toEqual({
      assignment: {
        pr,
        assignee: { kind: 'user', user_id: ADMIN },
        assigned_by: MEMBER,
        assigned_at: h.now,
        state: 'open',
        done_at: null,
      },
      rev: 1,
    });
    h.now += 1000;
    const b = await h.json<{ assignment: Assignment }>(
      ADMIN,
      'PUT',
      '/v1/team/assignments',
      {
        pr,
        assignee: { kind: 'agent', runner_user_id: OWNER },
      },
    );
    expect(b.body.assignment.assignee).toEqual({
      kind: 'agent',
      runner_user_id: OWNER,
    });
    expect((await state(h)).assignments).toHaveLength(1);
    const c = await h.json(MEMBER, 'PUT', '/v1/team/assignments', {
      pr,
      assignee: null,
    });
    expect(c.body).toEqual({ assignment: null, rev: 3 });
    expect((await state(h)).assignments).toEqual([]);
  });

  it('marks done; done ones show for 7 days, then are pruned', async () => {
    const h = new TeamHarness();
    const pr = 'github:acme/app#1';
    await h.call(MEMBER, 'PUT', '/v1/team/assignments', {
      pr,
      assignee: { kind: 'user', user_id: MEMBER },
    });
    const d = await h.json<{ assignment: Assignment; rev: number }>(
      MEMBER,
      'POST',
      '/v1/team/assignments/done',
      { pr },
    );
    expect(d.body.assignment).toMatchObject({ state: 'done', done_at: h.now });
    expect(h.alarm).toBe(h.now + DAY_MS);
    h.now += 7 * DAY_MS - 1;
    expect((await state(h)).assignments).toHaveLength(1);
    h.now += 2;
    expect((await state(h)).assignments).toEqual([]);
    expect(h.team(ORG).prune()).toBeNull();
    expect(h.rows(ORG, 'SELECT * FROM team_assignments')).toEqual([]);
  });

  it('done on an unassigned PR is 404 team.not_found', async () => {
    const h = new TeamHarness();
    const r = await h.call(MEMBER, 'POST', '/v1/team/assignments/done', {
      pr: 'github:acme/app#9',
    });
    expect([r.status, await errCode(r)]).toEqual([404, 'team.not_found']);
  });

  it('validates pr and assignee', async () => {
    const h = new TeamHarness();
    for (const b of [
      { pr: 'github:acme/app', assignee: null },
      { pr: 'github:acme/app#0', assignee: null },
      { pr: 'https://github.com/acme/app/pull/1', assignee: null },
      { pr: 'github:acme/app#1' },
      { pr: 'github:acme/app#1', assignee: { kind: 'robot', user_id: 'x' } },
      { pr: 'github:acme/app#1', assignee: { kind: 'user' } },
      { pr: 'github:acme/app#1', assignee: { kind: 'user', user_id: 'a/b' } },
    ]) {
      const r = await h.call(MEMBER, 'PUT', '/v1/team/assignments', b);
      expect([b, r.status]).toEqual([b, 400]);
    }
  });
});

describe('skills', () => {
  it('puts and deletes by name; the state lists them', async () => {
    const h = new TeamHarness();
    const r = await h.json(ADMIN, 'PUT', '/v1/team/skills/review-checklist', {
      description: 'How we review',
      body: '# Review\n- tests',
    });
    expect(r).toEqual({ status: 200, body: { rev: 1 } });
    expect((await state(h)).skills).toEqual([
      {
        name: 'review-checklist',
        description: 'How we review',
        body: '# Review\n- tests',
        updated_at: h.now,
      },
    ]);
    const d = await h.json(ADMIN, 'DELETE', '/v1/team/skills/review-checklist');
    expect(d).toEqual({ status: 200, body: { rev: 2 } });
    expect((await state(h)).skills).toEqual([]);
  });

  it('enforces the name, the 32 KiB body and 100 skills', async () => {
    const h = new TeamHarness();
    for (const name of ['Review', 'a_b', 'x'.repeat(65)]) {
      const r = await h.call(ADMIN, 'PUT', `/v1/team/skills/${name}`, {
        description: '',
        body: '',
      });
      expect([name, r.status]).toEqual([name, 400]);
    }
    const big = await h.call(ADMIN, 'PUT', '/v1/team/skills/big', {
      description: '',
      body: 'é'.repeat(16 * 1024 + 1),
    });
    expect(big.status).toBe(400);
    for (let i = 0; i < 100; i++) {
      const r = await h.call(ADMIN, 'PUT', `/v1/team/skills/s${i}`, {
        description: '',
        body: 'x',
      });
      expect(r.status).toBe(200);
    }
    const over = await h.call(ADMIN, 'PUT', '/v1/team/skills/s100', {
      description: '',
      body: 'x',
    });
    expect([over.status, await errCode(over)]).toEqual([
      400,
      'cloud.bad_request',
    ]);
    // An existing one still updates.
    const edit = await h.call(ADMIN, 'PUT', '/v1/team/skills/s5', {
      description: 'd',
      body: 'y',
    });
    expect(edit.status).toBe(200);
  });
});

describe('PUT /v1/team/config', () => {
  it('stores YAML text, null clears; at most 32 KiB, no NUL', async () => {
    const h = new TeamHarness();
    await h.call(ADMIN, 'PUT', '/v1/team/config', {
      yaml: 'review:\n  effort: high\n',
    });
    expect((await state(h)).config_yaml).toBe('review:\n  effort: high\n');
    await h.call(ADMIN, 'PUT', '/v1/team/config', { yaml: null });
    expect((await state(h)).config_yaml).toBeNull();
    for (const b of [
      {},
      { yaml: 3 },
      { yaml: 'a\0b' },
      { yaml: 'x'.repeat(32 * 1024 + 1) },
    ]) {
      const r = await h.call(ADMIN, 'PUT', '/v1/team/config', b);
      expect(r.status).toBe(400);
    }
  });
});

describe('policy', () => {
  const full: Policy = {
    agents: ['claude', 'codex'],
    models: ['opus'],
    modes: ['ask', 'plan', 'edit'],
    max_effort: 'high',
    cloud_hours_per_member: 10,
    member_overrides: {
      [MEMBER]: { cloud_hours: 2 },
      [ADMIN]: { cloud_hours: null },
    },
  };

  it('stores a full policy; absent fields are null', async () => {
    const h = new TeamHarness();
    expect((await h.call(ADMIN, 'PUT', '/v1/team/policy', full)).status).toBe(
      200,
    );
    expect((await state(h)).policy).toEqual(full);
    await h.call(ADMIN, 'PUT', '/v1/team/policy', { agents: ['claude'] });
    expect((await state(h)).policy).toEqual({
      ...DEFAULT_POLICY,
      agents: ['claude'],
    });
  });

  it('validates every field', async () => {
    const h = new TeamHarness();
    for (const b of [
      { agents: 'claude' },
      { agents: [''] },
      { modes: ['yolo'] },
      { max_effort: 'extreme' },
      { cloud_hours_per_member: -1 },
      { cloud_hours_per_member: '3' },
      { member_overrides: [] },
      { member_overrides: { [MEMBER]: { cloud_hours: 'a' } } },
      { member_overrides: { 'a b': {} } },
    ]) {
      const r = await h.call(ADMIN, 'PUT', '/v1/team/policy', b);
      expect([b, r.status]).toEqual([b, 400]);
    }
  });

  it('checks agent, model, mode, effort with messages naming the org', async () => {
    const h = new TeamHarness();
    await h.call(ADMIN, 'PUT', '/v1/team/policy', full);
    const check = async (q: string) =>
      (await h.json(MEMBER, 'GET', `/v1/team/policy/check?${q}`)).body;
    expect(
      await check('agent=claude&model=opus&mode=edit&effort=high'),
    ).toEqual({
      ok: true,
    });
    expect(await check('agent=gemini')).toEqual({
      ok: false,
      blocked: {
        code: 'team.policy_blocked',
        rule: 'agent',
        message: 'Acme allows only Claude and Codex.',
        allowed: ['claude', 'codex'],
      },
    });
    expect(await check('agent=claude&model=sonnet')).toMatchObject({
      blocked: { rule: 'model', message: 'Acme allows only the model opus.' },
    });
    expect(await check('mode=run')).toMatchObject({
      blocked: {
        rule: 'mode',
        message: 'Acme allows only ask, plan and edit modes.',
      },
    });
    expect(await check('effort=max')).toEqual({
      ok: false,
      blocked: {
        code: 'team.policy_blocked',
        rule: 'effort',
        message: 'Acme allows effort up to high.',
        allowed: ['low', 'medium', 'high'],
      },
    });
    const bad = await h.call(
      MEMBER,
      'GET',
      '/v1/team/policy/check?effort=huge',
    );
    expect(bad.status).toBe(400);
  });

  it('where=cloud checks cloud hours: override first, then the org cap', async () => {
    const h = new TeamHarness();
    await h.call(ADMIN, 'PUT', '/v1/team/policy', full);
    const check = async (user: string) =>
      (await h.json(user, 'GET', '/v1/team/policy/check?where=cloud')).body;
    h.minutes.set(MEMBER, 119);
    expect(await check(MEMBER)).toEqual({ ok: true });
    h.minutes.set(MEMBER, 120);
    expect(await check(MEMBER)).toEqual({
      ok: false,
      blocked: {
        code: 'team.policy_blocked',
        rule: 'cloud_hours',
        message: "You've used the 2 cloud hours Acme allows you.",
      },
    });
    // Admin's override is null: no cap at all.
    h.minutes.set(ADMIN, 100_000);
    expect(await check(ADMIN)).toEqual({ ok: true });
    h.minutes.set(OWNER, 600);
    expect(await check(OWNER)).toMatchObject({
      blocked: { rule: 'cloud_hours' },
    });
    // On the computer, hours don't count.
    const local = await h.json(
      OWNER,
      'GET',
      '/v1/team/policy/check?where=computer',
    );
    expect(local.body).toEqual({ ok: true });
  });

  it('memberCapCheck reads the cap in the DO; no team never blocks', async () => {
    const h = new TeamHarness();
    await h.call(ADMIN, 'PUT', '/v1/team/policy', full);
    const cap = memberCapCheck(h.teamFor);
    h.minutes.set(MEMBER, 500);
    expect(await cap(ORG, MEMBER)).toMatchObject({
      ok: false,
      blocked: { rule: 'cloud_hours' },
    });
    expect(await cap(ORG, OWNER)).toEqual({ ok: true });
    expect(await cap(PERSONAL, MEMBER)).toEqual({ ok: true });
  });

  it('lists in plain English', () => {
    expect(listed(['a'])).toBe('a');
    expect(listed(['a', 'b'])).toBe('a and b');
    expect(listed(['a', 'b', 'c'])).toBe('a, b and c');
    expect(
      checkPolicy({ ...DEFAULT_POLICY, agents: [] }, 'Acme', {
        agent: 'claude',
        model: null,
        mode: null,
        effort: null,
      })?.message,
    ).toBe('Acme allows no agents.');
  });
});

describe('the default TeamPlans (TEAM_ORGS)', () => {
  it('turns team on for listed orgs, or every org with *', async () => {
    expect((await defaultTeamPlans('').team('org_a')).enabled).toBe(false);
    expect((await defaultTeamPlans(undefined).team('org_a')).enabled).toBe(
      false,
    );
    const some = defaultTeamPlans(' org_a , org_b');
    expect((await some.team('org_a')).enabled).toBe(true);
    expect((await some.team('org_c')).enabled).toBe(false);
    expect((await defaultTeamPlans('*').team('org_z')).enabled).toBe(true);
    expect(await defaultTeamPlans('*').memberMinutes('org_z', 'u')).toBe(0);
  });

  it('records seats in the DO', async () => {
    const h = new TeamHarness();
    await h.call(ADMIN, 'POST', '/v1/team/invites', {
      email: 'a@acme.test',
      role: 'member',
    });
    expect(h.team(ORG).seatsUsed()).toBe(4);
  });
});
