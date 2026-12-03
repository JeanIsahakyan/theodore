// An in-memory WorkOS with scriptable failures.
import {
  WorkosError,
  type Authentication,
  type Invitation,
  type Membership,
  type Organization,
  type User,
  type Workos,
} from '../src/workos';

export class FakeWorkos implements Workos {
  orgs: Organization[] = [];
  memberships_: Membership[] = [];
  calls: string[] = [];
  /** Runs before a create: lets a test slip a concurrent create in. */
  beforeCreateOrg?: () => void;
  beforeCreateMembership?: () => void;
  failWith?: WorkosError;
  /** Users deleted (`user` answers 404 for them). */
  deletedUsers = new Set<string>();
  /** A delete fails with this once (then clears): a retry succeeds. */
  failDeleteOnce?: { user?: WorkosError; org?: WorkosError };

  private seq = 0;
  private id = (p: string) => `${p}_${++this.seq}`;
  private check() {
    if (this.failWith) throw this.failWith;
  }

  async organizationByExternalId(externalId: string) {
    this.calls.push(`getOrg ${externalId}`);
    this.check();
    return this.orgs.find((o) => o.external_id === externalId) ?? null;
  }

  async createOrganization(o: { name: string; externalId?: string }) {
    this.calls.push(`createOrg ${o.name}`);
    this.check();
    this.beforeCreateOrg?.();
    if (
      o.externalId !== undefined &&
      this.orgs.some((x) => x.external_id === o.externalId)
    ) {
      throw new WorkosError(422, 'external_id_taken', 'taken');
    }
    const org = {
      id: this.id('org'),
      name: o.name,
      ...(o.externalId === undefined ? {} : { external_id: o.externalId }),
    };
    this.orgs.push(org);
    return org;
  }

  /** Users' profiles by id; a user not here is `<id>@example.test`. */
  users = new Map<string, User>();
  invitations_: Invitation[] = [];

  private profile(userId: string): User {
    return (
      this.users.get(userId) ?? { id: userId, email: `${userId}@example.test` }
    );
  }

  async organizationUsers(organizationId: string) {
    this.calls.push(`listOrgUsers ${organizationId}`);
    this.check();
    const ids = new Set(
      this.memberships_
        .filter((m) => m.organization_id === organizationId)
        .map((m) => m.user_id),
    );
    return [...ids].map((id) => this.profile(id));
  }

  async updateMembership(o: { membershipId: string; roleSlug: string }) {
    this.calls.push(`updateMembership ${o.roleSlug}`);
    this.check();
    const m = this.memberships_.find((x) => x.id === o.membershipId);
    if (!m) throw new WorkosError(404, 'entity_not_found', 'no membership');
    m.role = { slug: o.roleSlug };
    return m;
  }

  async deleteMembership(membershipId: string) {
    this.calls.push(`deleteMembership ${membershipId}`);
    this.check();
    this.memberships_ = this.memberships_.filter((m) => m.id !== membershipId);
  }

  async createInvitation(o: {
    email: string;
    organizationId: string;
    inviterUserId: string;
    roleSlug: string;
  }) {
    this.calls.push(`createInvitation ${o.roleSlug}`);
    this.check();
    const inv: Invitation = {
      id: this.id('invitation'),
      email: o.email,
      state: 'pending',
      organization_id: o.organizationId,
      inviter_user_id: o.inviterUserId,
      expires_at: new Date(this.inviteExpiresAt).toISOString(),
    };
    this.invitations_.push(inv);
    return inv;
  }
  /** When a new invitation expires (epoch ms). */
  inviteExpiresAt = Date.UTC(2100, 0, 1);

  async invitations(organizationId: string) {
    this.calls.push(`listInvitations ${organizationId}`);
    this.check();
    return this.invitations_.filter(
      (i) => i.organization_id === organizationId,
    );
  }

  async revokeInvitation(invitationId: string) {
    this.calls.push(`revokeInvitation ${invitationId}`);
    this.check();
    const inv = this.invitations_.find((i) => i.id === invitationId);
    if (!inv) throw new WorkosError(404, 'entity_not_found', 'no invitation');
    inv.state = 'revoked';
    return inv;
  }

  async user(userId: string) {
    this.calls.push(`getUser ${userId}`);
    this.check();
    if (this.deletedUsers.has(userId)) {
      throw new WorkosError(404, 'entity_not_found', 'no user');
    }
    return this.profile(userId);
  }

  async memberships(o: { userId: string; organizationId?: string }) {
    this.calls.push('listMemberships');
    this.check();
    return this.memberships_.filter(
      (m) =>
        m.user_id === o.userId &&
        (o.organizationId === undefined ||
          m.organization_id === o.organizationId),
    );
  }

  async organizationMembers(organizationId: string) {
    this.calls.push(`listOrgMembers ${organizationId}`);
    this.check();
    return this.memberships_.filter(
      (m) => m.organization_id === organizationId,
    );
  }

  async organization(id: string) {
    this.calls.push(`getOrgById ${id}`);
    this.check();
    const org = this.orgs.find((o) => o.id === id);
    if (!org) throw new WorkosError(404, 'entity_not_found', 'no org');
    return org;
  }

  async createMembership(o: {
    userId: string;
    organizationId: string;
    roleSlug: string;
  }) {
    this.calls.push(`createMembership ${o.roleSlug}`);
    this.check();
    this.beforeCreateMembership?.();
    if (
      this.memberships_.some(
        (m) => m.user_id === o.userId && m.organization_id === o.organizationId,
      )
    ) {
      throw new WorkosError(422, 'already_member', 'exists');
    }
    return this.addMembership(o.userId, o.organizationId, o.roleSlug);
  }

  selections: Array<{ clientId: string; pending: string; org: string }> = [];
  async selectOrganization(o: {
    clientId: string;
    pendingAuthenticationToken: string;
    organizationId: string;
  }): Promise<Authentication> {
    this.calls.push('selectOrganization');
    this.check();
    this.selections.push({
      clientId: o.clientId,
      pending: o.pendingAuthenticationToken,
      org: o.organizationId,
    });
    if (o.pendingAuthenticationToken === 'used') {
      throw new WorkosError(400, 'invalid_grant', 'pending token used');
    }
    return {
      user: { id: 'user_1', email: 'u@example.test' },
      organization_id: o.organizationId,
      access_token: 'at',
      refresh_token: 'rt',
      authentication_method: 'Password',
    };
  }

  /** AuthKit codes: code ─▶ what authenticate answers (or throws). */
  codes = new Map<string, Authentication | WorkosError>();
  /** Refresh tokens: token ─▶ what a refresh into `org` answers. */
  refreshes = new Map<
    string,
    (org: string | undefined) => Authentication | WorkosError
  >();

  async authenticateWithCode(o: { clientId: string; code: string }) {
    this.calls.push('authenticateWithCode');
    this.check();
    const a = this.codes.get(o.code);
    this.codes.delete(o.code);
    if (!a) throw new WorkosError(400, 'invalid_grant', 'bad code');
    if (a instanceof WorkosError) throw a;
    return a;
  }

  async refreshSession(o: {
    clientId: string;
    refreshToken: string;
    organizationId?: string;
  }) {
    this.calls.push(`refreshSession ${o.organizationId ?? ''}`);
    this.check();
    const f = this.refreshes.get(o.refreshToken);
    if (!f) throw new WorkosError(400, 'invalid_grant', 'bad refresh token');
    const a = f(o.organizationId);
    if (a instanceof WorkosError) throw a;
    return a;
  }

  async deleteOrganization(id: string) {
    this.calls.push(`deleteOrg ${id}`);
    this.check();
    const fail = this.failDeleteOnce?.org;
    if (fail) {
      this.failDeleteOnce!.org = undefined;
      throw fail;
    }
    this.orgs = this.orgs.filter((o) => o.id !== id);
    this.memberships_ = this.memberships_.filter(
      (m) => m.organization_id !== id,
    );
  }

  async deleteUser(userId: string) {
    this.calls.push(`deleteUser ${userId}`);
    this.check();
    const fail = this.failDeleteOnce?.user;
    if (fail) {
      this.failDeleteOnce!.user = undefined;
      throw fail;
    }
    this.deletedUsers.add(userId);
    this.memberships_ = this.memberships_.filter((m) => m.user_id !== userId);
  }

  addMembership(
    userId: string,
    organizationId: string,
    role = 'admin',
    status = 'active',
  ) {
    const m: Membership = {
      id: this.id('om'),
      user_id: userId,
      organization_id: organizationId,
      status,
      role: { slug: role },
      created_at: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    };
    this.memberships_.push(m);
    return m;
  }
}
