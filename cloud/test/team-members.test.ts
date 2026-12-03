// Members, invites, roles and seats: WorkOS is the authority, the DO keeps
// the invite cache and reports seats (active members + pending invites).
import { describe, expect, it } from 'vitest';
import type { Invite, Member } from '../src/team/types';
import {
  ADMIN,
  errCode,
  MEMBER,
  ORG,
  OWNER,
  TeamHarness,
} from './team-harness';

interface Roster {
  members: Member[];
  invites: Invite[];
  seats: { used: number; purchased: number };
}

describe('GET /v1/team/members', () => {
  it('lists active members (owner first), pending invites and seats', async () => {
    const h = new TeamHarness();
    h.workos.addMembership('user_gone', ORG, 'member', 'inactive');
    h.workos.invitations_.push(
      {
        id: 'invitation_old',
        email: 'late@x.test',
        state: 'expired',
        organization_id: ORG,
        expires_at: new Date(h.now - 1000).toISOString(),
      },
      {
        id: 'invitation_other',
        email: 'x@other.test',
        state: 'pending',
        organization_id: 'org_other',
        expires_at: new Date(h.now + 1e9).toISOString(),
      },
    );
    await h.call(ADMIN, 'POST', '/v1/team/invites', {
      email: 'new@acme.test',
      role: 'admin',
    });
    const r = await h.json<Roster>(MEMBER, 'GET', '/v1/team/members');
    expect(r.status).toBe(200);
    expect(r.body.members.map((m) => [m.user_id, m.role])).toEqual([
      [OWNER, 'owner'],
      [ADMIN, 'admin'],
      [MEMBER, 'member'],
    ]);
    expect(r.body.members[0]).toEqual({
      user_id: OWNER,
      email: 'owner@acme.test',
      name: 'Olga Owner',
      role: 'owner',
      joined_at: Date.UTC(2026, 0, 1),
    });
    expect(r.body.members[1]!.name).toBeNull();
    expect(r.body.invites).toEqual([
      {
        id: expect.stringMatching(/^invitation_/),
        email: 'new@acme.test',
        role: 'admin',
        invited_by: ADMIN,
        expires_at: Date.UTC(2100, 0, 1),
      },
    ]);
    expect(r.body.seats).toEqual({ used: 4, purchased: 5 });
  });
});

describe('POST /v1/team/invites', () => {
  it('invites through WorkOS, past the purchased seats too, and reports seats', async () => {
    const h = new TeamHarness();
    const invites: Invite[] = [];
    for (const n of [1, 2, 3]) {
      const r = await h.json<{ invite: Invite }>(
        ADMIN,
        'POST',
        '/v1/team/invites',
        {
          email: `p${n}@acme.test`,
          role: 'member',
        },
      );
      expect(r.status).toBe(200);
      invites.push(r.body.invite);
    }
    expect(invites[0]).toEqual({
      id: expect.any(String),
      email: 'p1@acme.test',
      role: 'member',
      invited_by: ADMIN,
      expires_at: Date.UTC(2100, 0, 1),
    });
    // 3 members + 1, 2, 3 invites; 6 is over the 5 purchased: allowed.
    expect(h.seatsReported).toEqual([
      [ORG, 4],
      [ORG, 5],
      [ORG, 6],
    ]);
    expect(h.workos.calls).toContain('createInvitation member');
  });

  it('refuses someone already in the team: 409 team.already_member', async () => {
    const h = new TeamHarness();
    const r = await h.call(ADMIN, 'POST', '/v1/team/invites', {
      email: 'OWNER@acme.test',
      role: 'member',
    });
    expect(r.status).toBe(409);
    expect(await errCode(r)).toBe('team.already_member');
  });

  it('only an owner invites an owner', async () => {
    const h = new TeamHarness();
    const a = await h.call(ADMIN, 'POST', '/v1/team/invites', {
      email: 'boss@acme.test',
      role: 'owner',
    });
    expect([a.status, await errCode(a)]).toEqual([403, 'team.forbidden']);
    const o = await h.call(OWNER, 'POST', '/v1/team/invites', {
      email: 'boss@acme.test',
      role: 'owner',
    });
    expect(o.status).toBe(200);
  });

  it('validates email and role', async () => {
    const h = new TeamHarness();
    for (const b of [
      { email: 'nope', role: 'member' },
      { email: 'a@b.test', role: 'god' },
      { email: 'a@b.test' },
      { email: `${'a'.repeat(250)}@b.test`, role: 'member' },
    ]) {
      const r = await h.call(ADMIN, 'POST', '/v1/team/invites', b);
      expect([b, r.status, await errCode(r)]).toEqual([
        b,
        400,
        'cloud.bad_request',
      ]);
    }
  });
});

describe('DELETE /v1/team/invites/{id}', () => {
  it('revokes a pending invite of this org', async () => {
    const h = new TeamHarness();
    const { body } = await h.json<{ invite: Invite }>(
      ADMIN,
      'POST',
      '/v1/team/invites',
      {
        email: 'p@acme.test',
        role: 'member',
      },
    );
    const r = await h.call(
      ADMIN,
      'DELETE',
      `/v1/team/invites/${body.invite.id}`,
    );
    expect(r.status).toBe(204);
    expect(h.workos.invitations_[0]!.state).toBe('revoked');
    expect(h.rows(ORG, 'SELECT * FROM team_invites')).toEqual([]);
    expect(h.seatsReported.at(-1)).toEqual([ORG, 3]);
    // Again: no longer pending.
    const again = await h.call(
      ADMIN,
      'DELETE',
      `/v1/team/invites/${body.invite.id}`,
    );
    expect([again.status, await errCode(again)]).toEqual([
      404,
      'team.not_found',
    ]);
  });

  it('never revokes another org’s invite', async () => {
    const h = new TeamHarness();
    h.workos.invitations_.push({
      id: 'invitation_x',
      email: 'x@other.test',
      state: 'pending',
      organization_id: 'org_other',
      expires_at: new Date(h.now + 1e9).toISOString(),
    });
    const r = await h.call(ADMIN, 'DELETE', '/v1/team/invites/invitation_x');
    expect(r.status).toBe(404);
    expect(h.workos.invitations_[0]!.state).toBe('pending');
  });
});

describe('PATCH /v1/team/members/{user_id}', () => {
  it('an admin sets member and admin roles', async () => {
    const h = new TeamHarness();
    const r = await h.json<{ member: Member }>(
      ADMIN,
      'PATCH',
      `/v1/team/members/${MEMBER}`,
      { role: 'admin' },
    );
    expect(r.status).toBe(200);
    expect(r.body.member).toEqual({
      user_id: MEMBER,
      email: `${MEMBER}@example.test`,
      name: null,
      role: 'admin',
      joined_at: Date.UTC(2026, 0, 1),
    });
    expect(
      h.workos.memberships_.find((m) => m.user_id === MEMBER)!.role?.slug,
    ).toBe('admin');
    // The changed member's next write sees the new role at once.
    const w = await h.call(MEMBER, 'PUT', '/v1/team/repos', { repos: [] });
    expect(w.status).toBe(200);
  });

  it('only an owner makes or unmakes an owner', async () => {
    const h = new TeamHarness();
    const make = await h.call(ADMIN, 'PATCH', `/v1/team/members/${MEMBER}`, {
      role: 'owner',
    });
    expect([make.status, await errCode(make)]).toEqual([403, 'team.forbidden']);
    const unmake = await h.call(ADMIN, 'PATCH', `/v1/team/members/${OWNER}`, {
      role: 'member',
    });
    expect(unmake.status).toBe(403);
    const ok = await h.call(OWNER, 'PATCH', `/v1/team/members/${ADMIN}`, {
      role: 'owner',
    });
    expect(ok.status).toBe(200);
  });

  it('keeps the last owner: 409 team.last_owner', async () => {
    const h = new TeamHarness();
    const r = await h.call(OWNER, 'PATCH', `/v1/team/members/${OWNER}`, {
      role: 'admin',
    });
    expect([r.status, await errCode(r)]).toEqual([409, 'team.last_owner']);
    await h.call(OWNER, 'PATCH', `/v1/team/members/${ADMIN}`, {
      role: 'owner',
    });
    const now = await h.call(OWNER, 'PATCH', `/v1/team/members/${OWNER}`, {
      role: 'admin',
    });
    expect(now.status).toBe(200);
  });

  it('answers 404 for someone not in the org', async () => {
    const h = new TeamHarness();
    const r = await h.call(ADMIN, 'PATCH', '/v1/team/members/user_nobody', {
      role: 'member',
    });
    expect([r.status, await errCode(r)]).toEqual([404, 'team.not_found']);
  });
});

describe('DELETE /v1/team/members/{user_id}', () => {
  it('an admin removes a member: membership gone, their assignments unassigned', async () => {
    const h = new TeamHarness();
    const assign = (pr: string, assignee: unknown) =>
      h.call(ADMIN, 'PUT', '/v1/team/assignments', { pr, assignee });
    await assign('github:acme/app#1', { kind: 'user', user_id: MEMBER });
    await assign('github:acme/app#2', {
      kind: 'agent',
      runner_user_id: MEMBER,
    });
    await assign('github:acme/app#3', { kind: 'user', user_id: ADMIN });
    const r = await h.call(ADMIN, 'DELETE', `/v1/team/members/${MEMBER}`);
    expect(r.status).toBe(204);
    expect(h.workos.memberships_.some((m) => m.user_id === MEMBER)).toBe(false);
    expect(h.rows(ORG, 'SELECT pr FROM team_assignments')).toEqual([
      { pr: 'github:acme/app#3' },
    ]);
    expect(h.seatsReported.at(-1)).toEqual([ORG, 2]);
  });

  it('anyone leaves (themself), a member removes nobody else', async () => {
    const h = new TeamHarness();
    const other = await h.call(MEMBER, 'DELETE', `/v1/team/members/${ADMIN}`);
    expect(other.status).toBe(403);
    const self = await h.call(MEMBER, 'DELETE', `/v1/team/members/${MEMBER}`);
    expect(self.status).toBe(204);
  });

  it('the last owner can’t leave; an admin can’t remove an owner', async () => {
    const h = new TeamHarness();
    const leave = await h.call(OWNER, 'DELETE', `/v1/team/members/${OWNER}`);
    expect([leave.status, await errCode(leave)]).toEqual([
      409,
      'team.last_owner',
    ]);
    const kick = await h.call(ADMIN, 'DELETE', `/v1/team/members/${OWNER}`);
    expect([kick.status, await errCode(kick)]).toEqual([403, 'team.forbidden']);
    await h.call(OWNER, 'PATCH', `/v1/team/members/${ADMIN}`, {
      role: 'owner',
    });
    const now = await h.call(OWNER, 'DELETE', `/v1/team/members/${OWNER}`);
    expect(now.status).toBe(204);
  });
});
