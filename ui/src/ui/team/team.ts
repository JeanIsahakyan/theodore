/** Pure view logic of the Team plan's UI (docs/team.md): the header,
 *  who may edit, assignment chips, audit filters and the team inbox. */
import type {
  AuditQuery,
  PrSummary,
  TeamAssignee,
  TeamAssignment,
  TeamMember,
  TeamRepoPrs,
  TeamRole,
  TeamSeats,
  TeamState,
  TeamView,
} from '../../gen/contract';
import { CommandFailure } from '../../core/api';

export const PLAN_REQUIRED = 'team.plan_required';
export const ROLES: TeamRole[] = ['owner', 'admin', 'member'];
export const ROLE_LABEL: Record<TeamRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
};

/** "Acme · Team · 7 of 10 seats"; the seats wait for `team_members`. */
export function headerText(
  orgName: string | null,
  seats: TeamSeats | null | undefined,
): string {
  const parts = [orgName ?? 'Your organization', 'Team'];
  if (seats) parts.push(`${seats.used} of ${seats.purchased} seats`);
  return parts.join(' · ');
}

/** Owners and admins change the org; a member sees it read-only. */
export function canEdit(role: TeamRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

/** A failure as the Organization page says it. */
export function teamErrorText(e: unknown): string {
  if (!(e instanceof CommandFailure)) return String(e);
  switch (e.code) {
    case 'team.network':
      return "Can't reach Theodore cloud. Check your connection and try again.";
    case 'team.forbidden':
      return 'Only an owner or admin can do that.';
    case 'team.last_owner':
      return 'The organization needs another owner first.';
    case 'team.already_member':
      return 'They are already a member.';
    default:
      return e.message;
  }
}

export const isPlanRequired = (e: unknown): boolean =>
  e instanceof CommandFailure && e.code === PLAN_REQUIRED;

/** The repo part (`github:owner/name`) of a PrId (`github:owner/name#12`). */
export function repoOfPr(pr: string): string {
  const i = pr.lastIndexOf('#');
  return i < 0 ? pr : pr.slice(0, i);
}

/** `github:owner/name` of a PR summary. */
export function repoKey(p: Pick<PrSummary, 'pr'>): string {
  const r = p.pr.repo;
  return `${r.host}:${r.owner}/${r.name}`;
}

export function prKey(p: Pick<PrSummary, 'pr'>): string {
  return `${repoKey(p)}#${p.pr.number}`;
}

/** A PR of a repo the team shares. */
export function isTeamRepo(state: TeamState | null, pr: string): boolean {
  return !!state?.repos?.includes(repoOfPr(pr));
}

export function assignmentOf(
  state: TeamState | null,
  pr: string,
): TeamAssignment | null {
  return state?.assignments?.find((a) => a.pr === pr) ?? null;
}

export function memberName(
  members: readonly TeamMember[] | null | undefined,
  userId: string,
): string {
  const m = members?.find((x) => x.user_id === userId);
  return m?.name || m?.email || userId;
}

/** The chip on a PR: "Done", "You", "Agent review", or the member. */
export function assignmentChip(
  a: TeamAssignment | null,
  me: string | null,
  members?: readonly TeamMember[] | null,
): string | null {
  if (!a) return null;
  if (a.state === 'done') return 'Done';
  return assigneeText(a.assignee, me, members);
}

export function assigneeText(
  who: TeamAssignee,
  me: string | null,
  members?: readonly TeamMember[] | null,
): string {
  if (who.kind === 'agent') return 'Agent review';
  if (who.user_id === me) return 'You';
  return memberName(members, who.user_id);
}

/** The audit filters as the page holds them: dates as `YYYY-MM-DD`. */
export type AuditFilter = {
  user: string | null;
  from: string;
  to: string;
};

export const AUDIT_PAGE = 100;

/** Local midnight of `YYYY-MM-DD`, in unix ms; null when not a date. */
function dayStart(d: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.trim());
  if (!m) return null;
  return new Date(+m[1]!, +m[2]! - 1, +m[3]!).getTime();
}

/** The filter as `team_audit` takes it: `to` covers its whole day. */
export function auditQuery(
  f: AuditFilter,
  cursor: string | null = null,
): AuditQuery {
  const from = dayStart(f.from);
  const toStart = dayStart(f.to);
  return {
    from,
    to: toStart == null ? null : toStart + 86_400_000 - 1,
    user: f.user || null,
    cursor,
    limit: AUDIT_PAGE,
  };
}

/** "Read 3 · Edit 2", most used first. */
export function toolCounts(
  tools: Record<string, number> | null | undefined,
): string {
  if (!tools) return '';
  return Object.entries(tools)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k} ${n}`)
    .join(' · ');
}

export type TeamInboxGroup = {
  repo: string;
  /** `owner/name`. */
  title: string;
  /** Why it lists nothing: "No access", the host's error. */
  note: string | null;
  prs: PrSummary[];
};

/** The team inbox by repo, in the team's repo order; open PRs only,
 *  newest first. */
export function groupTeamInbox(
  repos: readonly TeamRepoPrs[],
  order: readonly string[] = [],
): TeamInboxGroup[] {
  const rank = (r: string) => {
    const i = order.indexOf(r);
    return i < 0 ? order.length : i;
  };
  return [...repos]
    .sort((a, b) => rank(a.repo) - rank(b.repo))
    .map((r) => ({
      repo: r.repo,
      title: r.repo.replace(/^[a-z]+:/, ''),
      note:
        r.access === 'no_access'
          ? 'No access'
          : r.access === 'error'
            ? (r.error ?? "Couldn't load")
            : null,
      prs:
        r.access === 'ok'
          ? r.prs
              .filter((p) => p.state === 'open' || p.state === 'draft')
              .sort((a, b) => b.updated_at - a.updated_at)
          : [],
    }));
}

/** `github:owner/name`, as the repos list takes it; `owner/name` gets
 *  `github:`. Null when it isn't one. */
export function normalizeRepo(text: string): string | null {
  const t = text.trim().replace(/^https?:\/\/github\.com\//, 'github:');
  const withHost = t.includes(':') ? t : `github:${t}`;
  return /^[a-z]+:[\w.-]+\/[\w.-]+$/.test(withHost) ? withHost : null;
}

export const SKILL_NAME_RE = /^[a-z0-9-]{1,64}$/;
export const SKILL_MAX_BYTES = 32 * 1024;

export function skillBytes(body: string): number {
  return new TextEncoder().encode(body).length;
}

/** The status the team UI shows for: `off` hides it all. */
export const teamVisible = (v: TeamView | null): boolean =>
  !!v && v.status !== 'off';
