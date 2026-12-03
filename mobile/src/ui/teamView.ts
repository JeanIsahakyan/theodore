/**
 * Settings → Organization's team part as plain text (docs/mobile.md
 * "Team"): read-only, everything managed on the desktop.
 *
 * ```text
 * team org        Acme · 7 of 10 seats
 *                 Members (name / email, role) · 2 pending invites
 *                 Policy  Agents: Claude, Codex · Max effort: high · …
 *                 Assigned to me   owner/name#123  ─▶ github.com PR
 *                 My activity      own audit rows, last 30 days
 * personal / {team:false}   "Teams: create one in Theodore on your computer."
 * 402 plan.limit_reached    "Acme has no Team plan." (+ upgrade link, not on iOS)
 * ```
 */
import type {
  Assignment,
  AuditEvent,
  Invite,
  Member,
  MembersAnswer,
  Role,
  TeamStateAnswer,
} from '../team/types';
import { agentName } from './teamPolicy';

export const MANAGE_ON_DESKTOP = 'Manage on desktop.';
export const CREATE_TEAM_NOTE =
  'Teams: create one in Theodore on your computer.';
/** "My activity" goes back this far (the cloud keeps 30 days). */
export const ACTIVITY_DAYS = 30;
export const ACTIVITY_LIMIT = 100;

const ROLE: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
};

export const teamRoleLabel = (r: Role): string => ROLE[r];

/** What the screen shows for the org's team part. */
export type TeamMode =
  | { kind: 'loading' }
  | { kind: 'none' }
  | { kind: 'no_plan'; upgradeUrl: string | null }
  | { kind: 'team' };

/**
 * `state`: the cached / fetched answer; `noPlan`: a 402 from the members
 * read (an org that isn't personal answering `{team:false}`).
 */
export function teamMode(
  state: TeamStateAnswer | null,
  noPlan: { upgradeUrl: string | null } | null,
): TeamMode {
  if (noPlan) return { kind: 'no_plan', upgradeUrl: noPlan.upgradeUrl };
  if (!state) return { kind: 'loading' };
  return state.team ? { kind: 'team' } : { kind: 'none' };
}

export function noPlanText(org: string | null): string {
  return `${org || 'This organization'} has no Team plan.`;
}

/** "Acme · 7 of 10 seats". */
export function seatsLine(
  org: string | null,
  seats: MembersAnswer['seats'] | null,
): string {
  const name = org || 'Team';
  if (!seats) return name;
  return `${name} · ${seats.used} of ${seats.purchased} seat${seats.purchased === 1 ? '' : 's'}`;
}

export interface MemberRow {
  key: string;
  /** The name, else the email. */
  label: string;
  /** The email under a name; "You" marks your own row. */
  subtitle: string | null;
  role: string;
}

const ROLE_RANK: Record<Role, number> = { owner: 0, admin: 1, member: 2 };

/** Owners, admins, then members; by name within a role. */
export function memberRows(
  members: readonly Member[],
  me: string | null,
): MemberRow[] {
  return [...members]
    .sort(
      (a, b) =>
        ROLE_RANK[a.role] - ROLE_RANK[b.role] ||
        (a.name || a.email).localeCompare(b.name || b.email),
    )
    .map((m) => {
      const you = m.user_id === me;
      const sub = [m.name ? m.email : null, you ? 'You' : null].filter(
        (x): x is string => !!x,
      );
      return {
        key: m.user_id,
        label: m.name || m.email,
        subtitle: sub.length ? sub.join(' · ') : null,
        role: teamRoleLabel(m.role),
      };
    });
}

/** "2 pending invites"; null with none. */
export function invitesLine(invites: readonly Invite[]): string | null {
  if (invites.length === 0) return null;
  return `${invites.length} pending invite${invites.length === 1 ? '' : 's'}`;
}

export interface PrParts {
  host: string;
  repo: string;
  number: number;
}

/** "github:owner/name#123" → its parts; null when it isn't one. */
export function parsePrRef(ref: string): PrParts | null {
  const m =
    /^([a-z]+):([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)#(\d+)$/.exec(
      ref,
    );
  if (!m) return null;
  return { host: m[1], repo: m[2], number: Number(m[3]) };
}

/** The PR on github.com; null for another host or a malformed ref. */
export function prUrl(ref: string): string | null {
  const p = parsePrRef(ref);
  if (!p || p.host !== 'github') return null;
  return `https://github.com/${p.repo}/pull/${p.number}`;
}

/** "owner/name#123" (the ref as is when it doesn't parse). */
export function prLabel(ref: string): string {
  const p = parsePrRef(ref);
  return p ? `${p.repo}#${p.number}` : ref;
}

export interface AssignmentRow {
  key: string;
  label: string;
  /** "Your review" · "Agent review on your computer". */
  detail: string;
  url: string | null;
}

/** Open assignments for me: mine, or an agent review my computer runs.
 *  Newest first. */
export function assignedToMe(
  assignments: readonly Assignment[],
  me: string | null,
): AssignmentRow[] {
  if (!me) return [];
  return assignments
    .filter(
      (a) =>
        a.state === 'open' &&
        (a.assignee.kind === 'user'
          ? a.assignee.user_id === me
          : a.assignee.runner_user_id === me),
    )
    .sort((a, b) => b.assigned_at - a.assigned_at)
    .map((a) => ({
      key: `${a.pr}|${a.assignee.kind}`,
      label: prLabel(a.pr),
      detail:
        a.assignee.kind === 'user'
          ? 'Your review'
          : 'Agent review on your computer',
      url: prUrl(a.pr),
    }));
}

const KIND: Record<AuditEvent['kind'], string> = {
  space_started: 'Started',
  turn: 'Turn',
  shipped: 'Shipped',
  space_archived: 'Archived',
  policy_blocked: 'Blocked by policy',
};

/** "5 min ago", "3 h ago", "2 d ago"; "Just now" under a minute. */
export function agoText(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return 'Just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export interface ActivityRow {
  key: string;
  /** "Shipped · Fix login". */
  label: string;
  /** "on mac-A · Claude · 3 h ago". */
  detail: string;
  url: string | null;
}

/** Own audit rows of the last 30 days, newest first. */
export function activityRows(
  events: readonly AuditEvent[],
  me: string | null,
  now: number,
): ActivityRow[] {
  const since = now - ACTIVITY_DAYS * 24 * 3600_000;
  return events
    .filter((e) => (!me || e.user_id === me) && e.at >= since)
    .sort((a, b) => b.at - a.at)
    .map((e) => {
      const where =
        e.where === 'cloud'
          ? 'in the cloud'
          : e.device_name
            ? `on ${e.device_name}`
            : null;
      return {
        key: e.id,
        label: [KIND[e.kind], e.space_title || e.project]
          .filter(Boolean)
          .join(' · '),
        detail: [where, e.agent ? agentName(e.agent) : null, agoText(e.at, now)]
          .filter(Boolean)
          .join(' · '),
        url: e.pr_url && /^https:\/\//.test(e.pr_url) ? e.pr_url : null,
      };
    });
}
