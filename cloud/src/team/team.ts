/**
 * `Team`: one org's team state and the `/v1/team/*` routes, inside the
 * org's `OrgTeam` Durable Object (src/team/org-team.ts), over its SQLite.
 * Runtime-free (an injected clock, WorkOS, plans and alarm), so tests run
 * it over node:sqlite.
 *
 * ```text
 * Worker (verified JWT, org_id) ─▶ OrgTeam ─▶ Team.serve(caller, request)
 *   ─▶ gate: personal org? 403 team.personal_org ─▶ team on? 402 plan.limit_reached
 *      ─▶ role: reads the token's, writes WorkOS's (cached 60 s) ─▶ below? 403 team.forbidden
 *   ─▶ route ─▶ SQLite (rev bumped on every write) │ WorkOS (members, invites)
 * GET /v1/team/state: personal or no plan ─▶ { team: false }; If-None-Match "<rev>" ─▶ 304
 * alarm (daily, set explicitly, only while rows wait) ─▶ audit > 30 days, done > 7 days pruned
 * ```
 */
import { CloudError, json } from '../errors';
import type { Sql, SqlValue } from '../fleet/store';
import { upstream, WorkosError, type Workos } from '../workos';
import { auditCsv } from './csv';
import { checkCloudHours, checkPolicy } from './policy';
import type { CapResult, TeamPlans } from './plans';
import { CAP_PATH, PURGE_PATH, SEATS_PATH, TEAM_PATH } from './route';
import {
  DEFAULT_POLICY,
  EFFORTS,
  MODES,
  roleOf,
  roleRank,
  WHERES,
  type Assignee,
  type Assignment,
  type AuditRow,
  type Invite,
  type Member,
  type Policy,
  type Role,
  type Skill,
  type TeamState,
} from './types';
import * as v from './validate';

/** Who is calling, as the Worker verified it. */
export interface TeamCaller {
  userId: string;
  orgId: string;
  /** The token's `role` claim; null when it had none. */
  role: string | null;
}

export interface TeamDeps {
  sql: Sql;
  now: () => number;
  workos: Workos;
  plans: TeamPlans;
  /** Wake the object at `at` (an alarm), unless one is already set. */
  schedule: (at: number) => Promise<void>;
  /** Drop the alarm (an emptied org). */
  cancelAlarm: () => Promise<void>;
}

export const DAY_MS = 86_400_000;
export const AUDIT_RETENTION_MS = 30 * DAY_MS;
/** Done assignments stay in the state this long. */
export const DONE_VISIBLE_MS = 7 * DAY_MS;
/** A write's re-read of the caller's WorkOS membership, reused this long. */
export const ROLE_CACHE_MS = 60_000;
/** The org's name and personal flag, reused this long. */
export const ORG_CACHE_MS = 3_600_000;
const EMAIL_CACHE_MS = 3_600_000;
/** An audit event dated further ahead than this is dropped. */
const AUDIT_FUTURE_MS = DAY_MS;

export const TEAM_TABLES = [
  'team_meta',
  'team_assignments',
  'team_skills',
  'team_invites',
  'team_audit',
] as const;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS team_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS team_assignments (
     pr TEXT PRIMARY KEY, kind TEXT NOT NULL, assignee TEXT NOT NULL,
     assigned_by TEXT NOT NULL, assigned_at INTEGER NOT NULL,
     state TEXT NOT NULL, done_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS team_skills (
     name TEXT PRIMARY KEY, description TEXT NOT NULL, body TEXT NOT NULL,
     updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS team_invites (
     id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL,
     invited_by TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS team_audit (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
     at INTEGER NOT NULL, user_id TEXT NOT NULL, email TEXT NOT NULL,
     kind TEXT NOT NULL, space_id TEXT NOT NULL, space_title TEXT,
     project TEXT, where_ TEXT NOT NULL, device_name TEXT, agent TEXT,
     model TEXT, mode TEXT, effort TEXT, pr_url TEXT, tools TEXT)`,
  'CREATE INDEX IF NOT EXISTS team_audit_at ON team_audit (at, seq)',
  'CREATE INDEX IF NOT EXISTS team_audit_user ON team_audit (user_id, at, seq)',
];

/** `402 plan.limit_reached` with the plan's limit and where to upgrade. */
export class PlanLimitError extends CloudError {
  constructor(
    message: string,
    readonly upgradeUrl: string,
  ) {
    super(402, 'plan.limit_reached', message);
  }
}

const forbidden = (message: string) =>
  new CloudError(403, 'team.forbidden', message);
const notFound = (message: string) =>
  new CloudError(404, 'team.not_found', message);
const lastOwner = () =>
  new CloudError(
    409,
    'team.last_owner',
    'the team needs an owner: make someone else owner first',
  );

const noContent = () =>
  new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });

/** An error as the DO answers it (the Worker passes it through). */
export function teamError(e: unknown): Response | null {
  const err =
    e instanceof CloudError ? e : e instanceof WorkosError ? upstream(e) : null;
  if (!err) return null;
  const body: Record<string, unknown> = {
    code: err.code,
    message: err.message,
  };
  if (err instanceof PlanLimitError) {
    body.limit = 'team';
    body.upgrade_url = err.upgradeUrl;
  }
  const res = json({ error: body }, err.status);
  res.headers.set('x-theodore-error', err.code);
  return res;
}

/** `If-None-Match` names `etag` (or `*`). */
function matches(ifNoneMatch: string | null, etag: string): boolean {
  if (ifNoneMatch === null) return false;
  return ifNoneMatch
    .split(',')
    .map((t) => t.trim().replace(/^W\//, ''))
    .some((t) => t === etag || t === '*');
}

const ms = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
};

interface Live {
  role: Role | null;
  membershipId: string | null;
  at: number;
}

interface Roster {
  members: Member[];
  invites: Invite[];
}

export class Team {
  private live = new Map<string, Live>();
  private emails = new Map<string, { email: string; at: number }>();

  constructor(private d: TeamDeps) {
    for (const q of SCHEMA) d.sql.exec(q);
  }

  // ── storage ──────────────────────────────────────────────────────────

  private q(query: string, ...binds: SqlValue[]) {
    return this.d.sql.exec(query, ...binds);
  }

  private meta(key: string): string | null {
    const row = this.q('SELECT value FROM team_meta WHERE key = ?', key)[0];
    return row ? String(row.value) : null;
  }

  private setMeta(key: string, value: string | null) {
    if (value === null) this.q('DELETE FROM team_meta WHERE key = ?', key);
    else {
      this.q(
        'INSERT INTO team_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        key,
        value,
      );
    }
  }

  rev(): number {
    return Number(this.meta('rev') ?? 0);
  }

  private bump(): number {
    const rev = this.rev() + 1;
    this.setMeta('rev', String(rev));
    return rev;
  }

  private policy(): Policy {
    const raw = this.meta('policy');
    return raw ? (JSON.parse(raw) as Policy) : DEFAULT_POLICY;
  }

  private repos(): string[] {
    const raw = this.meta('repos');
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  /** Seats used, as last reported to plans. */
  seatsUsed(): number | null {
    const raw = this.meta('seats_used');
    return raw === null ? null : Number(raw);
  }

  // ── who ──────────────────────────────────────────────────────────────

  private async org(
    orgId: string,
  ): Promise<{ name: string; personal: boolean }> {
    const personal = this.meta('org_personal');
    const name = this.meta('org_name') ?? 'Your team';
    const checked = Number(this.meta('org_checked_at') ?? 0);
    // A personal org stays personal: its external id never changes.
    if (personal === '1') return { name, personal: true };
    if (personal !== null && this.d.now() - checked < ORG_CACHE_MS) {
      return { name, personal: false };
    }
    const o = await this.d.workos.organization(orgId);
    const isPersonal = (o.external_id ?? '').startsWith('personal:');
    this.setMeta('org_name', o.name);
    this.setMeta('org_personal', isPersonal ? '1' : '0');
    this.setMeta('org_checked_at', String(this.d.now()));
    return { name: o.name, personal: isPersonal };
  }

  /** The caller's membership as WorkOS has it now (reused 60 s). */
  private async liveRole(c: TeamCaller): Promise<Live> {
    const now = this.d.now();
    const hit = this.live.get(c.userId);
    if (hit && now - hit.at < ROLE_CACHE_MS) return hit;
    const m = (
      await this.d.workos.memberships({
        userId: c.userId,
        organizationId: c.orgId,
      })
    ).find((x) => x.status === 'active');
    const entry: Live = {
      role: m ? roleOf(m.role?.slug) : null,
      membershipId: m?.id ?? null,
      at: now,
    };
    this.live.set(c.userId, entry);
    return entry;
  }

  private async email(userId: string): Promise<string> {
    const now = this.d.now();
    const hit = this.emails.get(userId);
    if (hit && now - hit.at < EMAIL_CACHE_MS) return hit.email;
    const { email } = await this.d.workos.user(userId);
    this.emails.set(userId, { email, at: now });
    return email;
  }

  /**
   * Personal org ─▶ 403, no team plan ─▶ 402, role below `need` ─▶ 403.
   * Writes (and a token without a role) ask WorkOS for the role.
   */
  private async gate(
    c: TeamCaller,
    need: Role,
    write: boolean,
  ): Promise<{ role: Role; org: string }> {
    const on = await this.teamOn(c);
    if (on.off === 'personal') {
      throw new CloudError(
        403,
        'team.personal_org',
        'a personal organization has no team: create a team first',
      );
    }
    if (on.off === 'plan') {
      throw new PlanLimitError(
        `${on.org}'s plan has no team features`,
        on.upgradeUrl,
      );
    }
    const role =
      write || c.role === null ? (await this.liveRole(c)).role : roleOf(c.role);
    if (role === null) throw forbidden('you are not a member of this team');
    if (roleRank(role) < roleRank(need)) {
      throw forbidden(`this needs the ${need} role`);
    }
    return { role, org: on.org };
  }

  private async teamOn(c: TeamCaller): Promise<{
    org: string;
    off: 'personal' | 'plan' | null;
    upgradeUrl: string;
  }> {
    const org = await this.org(c.orgId);
    if (org.personal) return { org: org.name, off: 'personal', upgradeUrl: '' };
    const plan = await this.d.plans.team(c.orgId);
    return {
      org: org.name,
      off: plan.enabled ? null : 'plan',
      upgradeUrl: plan.upgradeUrl,
    };
  }

  // ── the routes ───────────────────────────────────────────────────────

  async serve(c: TeamCaller, request: Request): Promise<Response> {
    try {
      return await this.route(c, request);
    } catch (e) {
      const res = teamError(e);
      if (res) return res;
      console.error('team.internal', e instanceof Error ? e.name : typeof e);
      return teamError(
        new CloudError(500, 'cloud.internal', 'internal error'),
      )!;
    }
  }

  private async route(c: TeamCaller, request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const m = request.method;
    const body = async () => {
      try {
        const b: unknown = await request.json();
        if (b === null || typeof b !== 'object' || Array.isArray(b)) throw 0;
        return b as Record<string, unknown>;
      } catch {
        throw v.bad('body is not a JSON object');
      }
    };

    if (path === PURGE_PATH && m === 'POST') return this.purge(c, await body());
    if (path === CAP_PATH && m === 'POST') return json(await this.cap(c));
    if (path === SEATS_PATH && m === 'POST') {
      await this.syncSeats(c.orgId);
      return noContent();
    }
    if (!path.startsWith(TEAM_PATH)) {
      throw new CloudError(404, 'cloud.not_found', 'no such route');
    }
    const rest = path.slice(TEAM_PATH.length);
    const [head, tail, ...more] = rest.split('/');
    let param: string | null = null;
    if (tail !== undefined && more.length === 0) {
      try {
        param = decodeURIComponent(tail);
      } catch {
        throw v.bad('bad path');
      }
    }
    const not = () => {
      throw new CloudError(405, 'cloud.method', `${m} not allowed`);
    };

    switch (head) {
      case 'state':
        if (tail !== undefined) break;
        if (m !== 'GET') not();
        return this.state(c, request.headers.get('if-none-match'));
      case 'members':
        if (tail === undefined) {
          if (m !== 'GET') not();
          await this.gate(c, 'member', false);
          return json(await this.membersAnswer(c.orgId));
        }
        if (param === null) break;
        if (m === 'PATCH')
          return this.setRole(c, v.id(param, 'user_id'), await body());
        if (m === 'DELETE') return this.removeMember(c, v.id(param, 'user_id'));
        return not();
      case 'invites':
        if (tail === undefined) {
          if (m !== 'POST') not();
          return this.invite(c, await body());
        }
        if (param === null) break;
        if (m !== 'DELETE') not();
        return this.revoke(c, v.id(param, 'id'));
      case 'repos':
        if (tail !== undefined) break;
        if (m !== 'PUT') not();
        return this.putRepos(c, await body());
      case 'assignments':
        if (tail === undefined) {
          if (m !== 'PUT') not();
          return this.assign(c, await body());
        }
        if (tail !== 'done' || more.length > 0) break;
        if (m !== 'POST') not();
        return this.done(c, await body());
      case 'skills':
        if (param === null) break;
        if (m === 'PUT')
          return this.putSkill(c, v.skillName(param), await body());
        if (m === 'DELETE') return this.deleteSkill(c, v.skillName(param));
        return not();
      case 'config':
        if (tail !== undefined) break;
        if (m !== 'PUT') not();
        return this.putConfig(c, await body());
      case 'policy':
        if (tail === undefined) {
          if (m !== 'PUT') not();
          return this.putPolicy(c, await body());
        }
        if (tail !== 'check' || more.length > 0) break;
        if (m !== 'GET') not();
        return this.check(c, url.searchParams);
      case 'audit':
        if (tail !== undefined) break;
        if (m === 'POST') return this.postAudit(c, await body());
        if (m === 'GET') return this.getAudit(c, url.searchParams);
        return not();
    }
    throw new CloudError(404, 'cloud.not_found', 'no such route');
  }

  // ── state ────────────────────────────────────────────────────────────

  private async state(c: TeamCaller, ifNoneMatch: string | null) {
    const on = await this.teamOn(c);
    if (on.off !== null) return json({ team: false });
    const role =
      c.role === null ? (await this.liveRole(c)).role : roleOf(c.role);
    if (role === null) throw forbidden('you are not a member of this team');
    const rev = this.rev();
    const etag = `"${rev}"`;
    if (matches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { etag, 'cache-control': 'no-store' },
      });
    }
    const state: TeamState = {
      team: true,
      org_id: c.orgId,
      rev,
      role,
      repos: this.repos(),
      assignments: this.assignments(),
      skills: this.q(
        'SELECT name, description, body, updated_at FROM team_skills ORDER BY name',
      ).map((r) => ({
        name: String(r.name),
        description: String(r.description),
        body: String(r.body),
        updated_at: Number(r.updated_at),
      })) satisfies Skill[],
      config_yaml: this.meta('config_yaml'),
      policy: this.policy(),
    };
    const res = json(state);
    res.headers.set('etag', etag);
    return res;
  }

  private assignments(): Assignment[] {
    return this.q(
      `SELECT * FROM team_assignments WHERE state = 'open' OR done_at >= ?
       ORDER BY assigned_at, pr`,
      this.d.now() - DONE_VISIBLE_MS,
    ).map(assignmentOf);
  }

  // ── members and invites ──────────────────────────────────────────────

  private async roster(orgId: string): Promise<Roster> {
    const w = this.d.workos;
    const [memberships, users, invitations] = await Promise.all([
      w.organizationMembers(orgId),
      w.organizationUsers(orgId),
      w.invitations(orgId),
    ]);
    const byId = new Map(users.map((u) => [u.id, u]));
    const members: Member[] = memberships
      .filter((m) => m.status === 'active')
      .map((m) => {
        const u = byId.get(m.user_id);
        const name = [u?.first_name, u?.last_name].filter(Boolean).join(' ');
        return {
          user_id: m.user_id,
          email: u?.email ?? '',
          name: name === '' ? null : name,
          role: roleOf(m.role?.slug),
          joined_at: ms(m.created_at),
        };
      })
      .sort(
        (a, b) =>
          roleRank(b.role) - roleRank(a.role) || a.email.localeCompare(b.email),
      );
    const now = this.d.now();
    const pending = invitations.filter(
      (i) => i.state === 'pending' && ms(i.expires_at) > now,
    );
    const keep = new Set(pending.map((i) => i.id));
    const cached = new Map(
      this.q('SELECT * FROM team_invites').map((r) => [String(r.id), r]),
    );
    for (const id of cached.keys()) {
      if (!keep.has(id)) this.q('DELETE FROM team_invites WHERE id = ?', id);
    }
    const invites: Invite[] = pending.map((i) => {
      const row = cached.get(i.id);
      return {
        id: i.id,
        email: i.email,
        role: roleOf(row ? String(row.role) : i.role_slug),
        invited_by: row ? String(row.invited_by) : (i.inviter_user_id ?? ''),
        expires_at: ms(i.expires_at),
      };
    });
    return { members, invites };
  }

  private async membersAnswer(orgId: string) {
    const r = await this.roster(orgId);
    const used = r.members.length + r.invites.length;
    if (this.seatsUsed() !== used) await this.reportSeats(orgId, used);
    const plan = await this.d.plans.team(orgId);
    return {
      members: r.members,
      invites: r.invites,
      seats: { used, purchased: plan.seats },
    };
  }

  private async reportSeats(orgId: string, used: number) {
    await this.d.plans.seatsChanged(orgId, used);
    this.setMeta('seats_used', String(used));
  }

  /** Seats used = active members + pending invites, told to plans. */
  async syncSeats(orgId: string): Promise<number> {
    const r = await this.roster(orgId);
    const used = r.members.length + r.invites.length;
    await this.reportSeats(orgId, used);
    return used;
  }

  private async invite(c: TeamCaller, b: Record<string, unknown>) {
    const g = await this.gate(c, 'admin', true);
    const email = v.email(b);
    const role = v.role(b);
    if (role === 'owner' && g.role !== 'owner') {
      throw forbidden('only an owner can invite an owner');
    }
    const w = this.d.workos;
    const [memberships, users] = await Promise.all([
      w.organizationMembers(c.orgId),
      w.organizationUsers(c.orgId),
    ]);
    const active = new Set(
      memberships.filter((m) => m.status === 'active').map((m) => m.user_id),
    );
    const lower = email.toLowerCase();
    if (
      users.some((u) => active.has(u.id) && u.email.toLowerCase() === lower)
    ) {
      throw new CloudError(
        409,
        'team.already_member',
        `${email} is already in the team`,
      );
    }
    const inv = await w.createInvitation({
      email,
      organizationId: c.orgId,
      inviterUserId: c.userId,
      roleSlug: role,
    });
    const invite: Invite = {
      id: inv.id,
      email: inv.email,
      role,
      invited_by: c.userId,
      expires_at: ms(inv.expires_at),
    };
    this.q(
      `INSERT INTO team_invites (id, email, role, invited_by, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET role = excluded.role`,
      invite.id,
      invite.email,
      role,
      c.userId,
      invite.expires_at,
    );
    this.bump();
    await this.syncSeats(c.orgId);
    return json({ invite });
  }

  private async revoke(c: TeamCaller, id: string) {
    await this.gate(c, 'admin', true);
    // Only an invitation of this org: WorkOS revokes any id it's given.
    const inv = (await this.d.workos.invitations(c.orgId)).find(
      (i) => i.id === id && i.state === 'pending',
    );
    if (!inv) throw notFound('no such pending invite');
    await this.d.workos.revokeInvitation(id);
    this.q('DELETE FROM team_invites WHERE id = ?', id);
    this.bump();
    await this.syncSeats(c.orgId);
    return noContent();
  }

  private async membershipOf(orgId: string, userId: string) {
    const m = (
      await this.d.workos.memberships({ userId, organizationId: orgId })
    ).find((x) => x.status === 'active');
    if (!m) throw notFound('no such member');
    return m;
  }

  private async owners(orgId: string): Promise<number> {
    return (await this.d.workos.organizationMembers(orgId)).filter(
      (m) => m.status === 'active' && roleOf(m.role?.slug) === 'owner',
    ).length;
  }

  private async setRole(
    c: TeamCaller,
    target: string,
    b: Record<string, unknown>,
  ) {
    const g = await this.gate(c, 'admin', true);
    const role = v.role(b);
    const m = await this.membershipOf(c.orgId, target);
    const was = roleOf(m.role?.slug);
    if ((role === 'owner' || was === 'owner') && g.role !== 'owner') {
      throw forbidden('only an owner can make or unmake an owner');
    }
    if (
      was === 'owner' &&
      role !== 'owner' &&
      (await this.owners(c.orgId)) <= 1
    ) {
      throw lastOwner();
    }
    if (was !== role) {
      await this.d.workos.updateMembership({
        membershipId: m.id,
        roleSlug: role,
      });
      this.live.delete(target);
      this.bump();
    }
    const u = await this.d.workos.user(target);
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ');
    const member: Member = {
      user_id: target,
      email: u.email,
      name: name === '' ? null : name,
      role,
      joined_at: ms(m.created_at),
    };
    return json({ member });
  }

  private async removeMember(c: TeamCaller, target: string) {
    const self = target === c.userId;
    const g = await this.gate(c, self ? 'member' : 'admin', true);
    const m = await this.membershipOf(c.orgId, target);
    const was = roleOf(m.role?.slug);
    if (was === 'owner' && !self && g.role !== 'owner') {
      throw forbidden('only an owner can remove an owner');
    }
    if (was === 'owner' && (await this.owners(c.orgId)) <= 1) throw lastOwner();
    await this.d.workos.deleteMembership(m.id);
    this.live.delete(target);
    this.unassign(target);
    this.bump();
    await this.syncSeats(c.orgId);
    return noContent();
  }

  private unassign(userId: string) {
    this.q('DELETE FROM team_assignments WHERE assignee = ?', userId);
  }

  // ── repos, assignments, skills, config, policy ───────────────────────

  private async putRepos(c: TeamCaller, b: Record<string, unknown>) {
    await this.gate(c, 'admin', true);
    const repos = v.repos(b);
    this.setMeta('repos', JSON.stringify(repos));
    return json({ rev: this.bump() });
  }

  private async assign(c: TeamCaller, b: Record<string, unknown>) {
    await this.gate(c, 'member', true);
    const pr = v.pr(b);
    const who = v.assignee(b);
    if (who === null) {
      this.q('DELETE FROM team_assignments WHERE pr = ?', pr);
      return json({ assignment: null, rev: this.bump() });
    }
    const [kind, id] =
      who.kind === 'user'
        ? ['user', who.user_id]
        : ['agent', who.runner_user_id];
    const now = this.d.now();
    this.q(
      `INSERT INTO team_assignments (pr, kind, assignee, assigned_by, assigned_at, state, done_at)
       VALUES (?, ?, ?, ?, ?, 'open', NULL)
       ON CONFLICT (pr) DO UPDATE SET kind = excluded.kind, assignee = excluded.assignee,
         assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at,
         state = 'open', done_at = NULL`,
      pr,
      kind,
      id,
      c.userId,
      now,
    );
    return json({ assignment: this.assignment(pr), rev: this.bump() });
  }

  private assignment(pr: string): Assignment | null {
    const row = this.q('SELECT * FROM team_assignments WHERE pr = ?', pr)[0];
    return row ? assignmentOf(row) : null;
  }

  private async done(c: TeamCaller, b: Record<string, unknown>) {
    await this.gate(c, 'member', true);
    const pr = v.pr(b);
    const a = this.assignment(pr);
    if (!a) throw notFound('that pull request is not assigned');
    if (a.state !== 'done') {
      this.q(
        "UPDATE team_assignments SET state = 'done', done_at = ? WHERE pr = ?",
        this.d.now(),
        pr,
      );
      await this.d.schedule(this.d.now() + DAY_MS);
    }
    return json({ assignment: this.assignment(pr), rev: this.bump() });
  }

  private async putSkill(
    c: TeamCaller,
    name: string,
    b: Record<string, unknown>,
  ) {
    await this.gate(c, 'admin', true);
    const s = v.skill(b);
    const exists = this.q(
      'SELECT 1 FROM team_skills WHERE name = ?',
      name,
    ).length;
    if (!exists) {
      const n = Number(
        this.q('SELECT COUNT(*) AS n FROM team_skills')[0]?.n ?? 0,
      );
      if (n >= v.MAX_SKILLS) throw v.bad(`at most ${v.MAX_SKILLS} skills`);
    }
    this.q(
      `INSERT INTO team_skills (name, description, body, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET description = excluded.description,
         body = excluded.body, updated_at = excluded.updated_at`,
      name,
      s.description,
      s.body,
      this.d.now(),
    );
    return json({ rev: this.bump() });
  }

  private async deleteSkill(c: TeamCaller, name: string) {
    await this.gate(c, 'admin', true);
    this.q('DELETE FROM team_skills WHERE name = ?', name);
    return json({ rev: this.bump() });
  }

  private async putConfig(c: TeamCaller, b: Record<string, unknown>) {
    await this.gate(c, 'admin', true);
    this.setMeta('config_yaml', v.configYaml(b));
    return json({ rev: this.bump() });
  }

  private async putPolicy(c: TeamCaller, b: Record<string, unknown>) {
    await this.gate(c, 'admin', true);
    this.setMeta('policy', JSON.stringify(v.policy(b)));
    return json({ rev: this.bump() });
  }

  private async check(c: TeamCaller, q: URLSearchParams) {
    const g = await this.gate(c, 'member', false);
    const where = v.queryOneOf(q, 'where', WHERES) ?? 'computer';
    const policy = this.policy();
    const blocked =
      checkPolicy(policy, g.org, {
        agent: v.queryStr(q, 'agent', 64),
        model: v.queryStr(q, 'model', 128),
        mode: v.queryOneOf(q, 'mode', MODES),
        effort: v.queryOneOf(q, 'effort', EFFORTS),
      }) ??
      (where === 'cloud'
        ? checkCloudHours(
            policy,
            g.org,
            c.userId,
            await this.d.plans.memberMinutes(c.orgId, c.userId),
          )
        : null);
    return json(blocked ? { ok: false, blocked } : { ok: true });
  }

  /** The member's cloud-hours cap (internal: plans' `canStart`). */
  async cap(c: TeamCaller): Promise<CapResult> {
    const on = await this.teamOn(c);
    if (on.off !== null) return { ok: true };
    const blocked = checkCloudHours(
      this.policy(),
      on.org,
      c.userId,
      await this.d.plans.memberMinutes(c.orgId, c.userId),
    );
    return blocked ? { ok: false, blocked } : { ok: true };
  }

  // ── audit ────────────────────────────────────────────────────────────

  private async postAudit(c: TeamCaller, b: Record<string, unknown>) {
    await this.gate(c, 'member', true);
    const events = v.auditEvents(b);
    const email = await this.email(c.userId);
    const now = this.d.now();
    let accepted = 0;
    for (const e of events) {
      // Past retention or far ahead: never stored.
      if (e.at < now - AUDIT_RETENTION_MS || e.at > now + AUDIT_FUTURE_MS)
        continue;
      this.q(
        `INSERT OR IGNORE INTO team_audit (id, at, user_id, email, kind, space_id,
           space_title, project, where_, device_name, agent, model, mode, effort, pr_url, tools)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        e.id,
        e.at,
        c.userId,
        email,
        e.kind,
        e.space_id,
        e.space_title,
        e.project,
        e.where,
        e.device_name,
        e.agent,
        e.model,
        e.mode,
        e.effort,
        e.pr_url,
        e.tools === null ? null : JSON.stringify(e.tools),
      );
      accepted++;
    }
    if (accepted > 0) await this.d.schedule(now + DAY_MS);
    return json({ accepted });
  }

  private async getAudit(c: TeamCaller, q: URLSearchParams) {
    const g = await this.gate(c, 'member', false);
    const admin = roleRank(g.role) >= roleRank('admin');
    const asked = v.queryStr(q, 'user');
    if (!admin && asked !== null && asked !== c.userId) {
      throw forbidden('a member sees only their own audit rows');
    }
    const user = admin ? asked : c.userId;
    const from = v.queryInt(q, 'from', 0);
    const to = v.queryInt(q, 'to', Number.MAX_SAFE_INTEGER);
    const format = v.queryOneOf(q, 'format', ['csv', 'json'] as const);
    const conds = ['at >= ?', 'at <= ?'];
    const binds: SqlValue[] = [from, to];
    if (user !== null) {
      conds.push('user_id = ?');
      binds.push(user);
    }

    if (format !== null) {
      const rows = this.q(
        `SELECT * FROM team_audit WHERE ${conds.join(' AND ')} ORDER BY at, seq`,
        ...binds,
      ).map(auditOf);
      const csv = format === 'csv';
      return new Response(
        csv ? auditCsv(rows) : JSON.stringify({ events: rows }),
        {
          headers: {
            'content-type': csv
              ? 'text/csv; charset=utf-8'
              : 'application/json',
            'content-disposition': `attachment; filename="team-audit.${format}"`,
            'cache-control': 'no-store',
          },
        },
      );
    }

    const limit = v.queryInt(q, 'limit', 100, 500);
    if (limit < 1) throw v.bad('limit must be from 1 to 500');
    const cursor = v.queryStr(q, 'cursor', 64);
    if (cursor !== null) {
      const m = /^([0-9]{1,16})\.([0-9]{1,16})$/.exec(cursor);
      if (!m) throw v.bad('bad cursor');
      conds.push('(at < ? OR (at = ? AND seq < ?))');
      binds.push(Number(m[1]), Number(m[1]), Number(m[2]));
    }
    const rows = this.q(
      `SELECT * FROM team_audit WHERE ${conds.join(' AND ')}
       ORDER BY at DESC, seq DESC LIMIT ?`,
      ...binds,
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return json({
      events: page.map(auditOf),
      cursor: rows.length > limit && last ? `${last.at}.${last.seq}` : null,
    });
  }

  // ── alarm and account deletion ───────────────────────────────────────

  /**
   * Drops audit rows past 30 days and done assignments past 7. Answers when
   * to wake next: a day on while rows wait, else null (the next write
   * schedules again).
   */
  prune(): number | null {
    const now = this.d.now();
    this.q('DELETE FROM team_audit WHERE at < ?', now - AUDIT_RETENTION_MS);
    this.q(
      "DELETE FROM team_assignments WHERE state = 'done' AND done_at < ?",
      now - DONE_VISIBLE_MS,
    );
    const waiting =
      this.q('SELECT 1 FROM team_audit LIMIT 1').length +
      this.q("SELECT 1 FROM team_assignments WHERE state = 'done' LIMIT 1")
        .length;
    return waiting > 0 ? now + DAY_MS : null;
  }

  /**
   * A deleted account. `user`: its assignments unassigned, its override
   * dropped, its audit rows kept (until they age out) with the email
   * blanked. `org`: every row.
   */
  private async purge(c: TeamCaller, b: Record<string, unknown>) {
    const scope = v.oneOf(b.scope, 'scope', ['user', 'org'] as const);
    if (scope === 'org') await this.purgeAll();
    else this.purgeUser(c.userId);
    return json({ ok: true });
  }

  purgeUser(userId: string) {
    this.unassign(userId);
    this.q("UPDATE team_audit SET email = '' WHERE user_id = ?", userId);
    const policy = this.policy();
    if (userId in policy.member_overrides) {
      const { [userId]: _gone, ...rest } = policy.member_overrides;
      this.setMeta(
        'policy',
        JSON.stringify({ ...policy, member_overrides: rest }),
      );
    }
    this.live.delete(userId);
    this.emails.delete(userId);
    this.bump();
  }

  async purgeAll() {
    for (const t of TEAM_TABLES) this.q(`DELETE FROM ${t}`);
    this.live.clear();
    this.emails.clear();
    await this.d.cancelAlarm();
  }
}

function assignmentOf(r: Record<string, unknown>): Assignment {
  const id = String(r.assignee);
  const assignee: Assignee =
    r.kind === 'agent'
      ? { kind: 'agent', runner_user_id: id }
      : { kind: 'user', user_id: id };
  return {
    pr: String(r.pr),
    assignee,
    assigned_by: String(r.assigned_by),
    assigned_at: Number(r.assigned_at),
    state: r.state === 'done' ? 'done' : 'open',
    done_at: r.done_at === null ? null : Number(r.done_at),
  };
}

const strOrNull = (v: unknown) =>
  v === null || v === undefined ? null : String(v);

function auditOf(r: Record<string, unknown>): AuditRow {
  return {
    id: String(r.id),
    at: Number(r.at),
    kind: String(r.kind) as AuditRow['kind'],
    space_id: String(r.space_id),
    space_title: strOrNull(r.space_title),
    project: strOrNull(r.project),
    where: String(r.where_) as AuditRow['where'],
    device_name: strOrNull(r.device_name),
    agent: strOrNull(r.agent),
    model: strOrNull(r.model),
    mode: strOrNull(r.mode),
    effort: strOrNull(r.effort),
    pr_url: strOrNull(r.pr_url),
    tools:
      r.tools === null
        ? null
        : (JSON.parse(String(r.tools)) as Record<string, number>),
    user_id: String(r.user_id),
    email: String(r.email),
  };
}
