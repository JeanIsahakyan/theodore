/**
 * Shape checks for `/v1/team/*` answers and the cached copy read back
 * from storage: anything off is dropped, never trusted as is. A field the
 * phone doesn't need may be missing; one it shows must have its type.
 */
import { isMode } from '../fleet/rules';
import type {
  Assignee,
  Assignment,
  AuditAnswer,
  AuditEvent,
  AuditKind,
  EffortLevel,
  Invite,
  Member,
  MembersAnswer,
  Policy,
  Role,
  TeamSkill,
  TeamStateAnswer,
} from './types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;
const strOrNull = (v: unknown): string | null =>
  typeof v === 'string' ? v : null;
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const ROLES: readonly Role[] = ['owner', 'admin', 'member'];
const role = (v: unknown): Role | null =>
  ROLES.includes(v as Role) ? (v as Role) : null;
const EFFORTS: readonly EffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
const KINDS: readonly AuditKind[] = [
  'space_started',
  'turn',
  'shipped',
  'space_archived',
  'policy_blocked',
];

function list<T>(v: unknown, each: (x: unknown) => T | null): T[] {
  return Array.isArray(v) ? v.map(each).filter((x): x is T => x !== null) : [];
}

const strings = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;

export function parsePolicy(v: unknown): Policy {
  const o = isObj(v) ? v : {};
  const overrides: Policy['member_overrides'] = {};
  if (isObj(o.member_overrides)) {
    for (const [k, x] of Object.entries(o.member_overrides)) {
      if (!isObj(x)) continue;
      overrides[k] =
        'cloud_hours' in x ? { cloud_hours: num(x.cloud_hours) } : {};
    }
  }
  return {
    agents: strings(o.agents),
    models: strings(o.models),
    modes: Array.isArray(o.modes) ? o.modes.filter(isMode) : null,
    max_effort: EFFORTS.includes(o.max_effort as EffortLevel)
      ? (o.max_effort as EffortLevel)
      : null,
    cloud_hours_per_member: num(o.cloud_hours_per_member),
    member_overrides: overrides,
  };
}

function parseAssignee(v: unknown): Assignee | null {
  if (!isObj(v)) return null;
  if (v.kind === 'user' && str(v.user_id))
    return { kind: 'user', user_id: v.user_id as string };
  if (v.kind === 'agent' && str(v.runner_user_id))
    return { kind: 'agent', runner_user_id: v.runner_user_id as string };
  return null;
}

function parseAssignment(v: unknown): Assignment | null {
  if (!isObj(v)) return null;
  const pr = str(v.pr);
  const assignee = parseAssignee(v.assignee);
  if (!pr || !assignee) return null;
  return {
    pr,
    assignee,
    assigned_by: strOrNull(v.assigned_by) ?? '',
    assigned_at: num(v.assigned_at) ?? 0,
    state: v.state === 'done' ? 'done' : 'open',
    done_at: num(v.done_at),
  };
}

function parseSkill(v: unknown): TeamSkill | null {
  if (!isObj(v) || !str(v.name)) return null;
  return {
    name: v.name as string,
    description: strOrNull(v.description) ?? '',
    body: strOrNull(v.body) ?? '',
    updated_at: num(v.updated_at) ?? 0,
  };
}

/** `GET /v1/team/state`'s body; `null` when it isn't one. */
export function parseTeamState(v: unknown): TeamStateAnswer | null {
  if (!isObj(v)) return null;
  if (v.team === false) return { team: false };
  if (v.team !== true) return null;
  const org = str(v.org_id);
  const rev = num(v.rev);
  const r = role(v.role);
  if (!org || rev === null || !r) return null;
  return {
    team: true,
    org_id: org,
    rev,
    role: r,
    repos: strings(v.repos) ?? [],
    assignments: list(v.assignments, parseAssignment),
    skills: list(v.skills, parseSkill),
    config_yaml: strOrNull(v.config_yaml),
    policy: parsePolicy(v.policy),
  };
}

function parseMember(v: unknown): Member | null {
  if (!isObj(v)) return null;
  const id = str(v.user_id);
  const r = role(v.role);
  if (!id || !r) return null;
  return {
    user_id: id,
    email: strOrNull(v.email) ?? '',
    name: str(v.name),
    role: r,
    joined_at: num(v.joined_at) ?? 0,
  };
}

function parseInvite(v: unknown): Invite | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const r = role(v.role);
  if (!id || !r) return null;
  return {
    id,
    email: strOrNull(v.email) ?? '',
    role: r,
    invited_by: strOrNull(v.invited_by) ?? '',
    expires_at: num(v.expires_at) ?? 0,
  };
}

export function parseMembers(v: unknown): MembersAnswer | null {
  if (!isObj(v) || !Array.isArray(v.members)) return null;
  const seats = isObj(v.seats) ? v.seats : {};
  return {
    members: list(v.members, parseMember),
    invites: list(v.invites, parseInvite),
    seats: { used: num(seats.used) ?? 0, purchased: num(seats.purchased) ?? 0 },
  };
}

function parseEvent(v: unknown): AuditEvent | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const at = num(v.at);
  if (!id || at === null || !KINDS.includes(v.kind as AuditKind)) return null;
  let tools: Record<string, number> | null = null;
  if (isObj(v.tools)) {
    tools = {};
    for (const [k, n] of Object.entries(v.tools)) {
      const c = num(n);
      if (c !== null) tools[k] = c;
    }
  }
  return {
    id,
    at,
    kind: v.kind as AuditKind,
    space_id: strOrNull(v.space_id) ?? '',
    space_title: str(v.space_title),
    project: str(v.project),
    where: v.where === 'cloud' ? 'cloud' : 'computer',
    device_name: str(v.device_name),
    agent: str(v.agent),
    model: str(v.model),
    mode: str(v.mode),
    effort: str(v.effort),
    pr_url: str(v.pr_url),
    tools,
    user_id: strOrNull(v.user_id) ?? '',
    email: strOrNull(v.email) ?? '',
  };
}

export function parseAudit(v: unknown): AuditAnswer | null {
  if (!isObj(v) || !Array.isArray(v.events)) return null;
  return { events: list(v.events, parseEvent), cursor: str(v.cursor) };
}
