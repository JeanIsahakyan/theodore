/**
 * The Team wire types (docs/team.md, owned there): what `/v1/team/*` takes
 * and answers. Field names are the contract; never rename one here alone.
 */

export type Role = 'owner' | 'admin' | 'member';

export const ROLES: readonly Role[] = ['member', 'admin', 'owner'];

/** member < admin < owner. */
export const roleRank = (r: Role) => ROLES.indexOf(r);

/** A WorkOS role slug as a team role; any other slug counts as `member`. */
export const roleOf = (slug: string | null | undefined): Role =>
  slug === 'owner' || slug === 'admin' ? slug : 'member';

/** `github:owner/name#123`. */
export type PrRef = string;

export type Assignee =
  { kind: 'user'; user_id: string } | { kind: 'agent'; runner_user_id: string };

export interface Assignment {
  pr: PrRef;
  assignee: Assignee;
  assigned_by: string;
  assigned_at: number;
  state: 'open' | 'done';
  done_at: number | null;
}

export interface Skill {
  name: string;
  description: string;
  body: string;
  updated_at: number;
}

export const MODES = ['ask', 'plan', 'edit', 'run'] as const;
export type Mode = (typeof MODES)[number];

/** In order: low < medium < high < xhigh < max. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export interface Policy {
  agents: string[] | null;
  models: string[] | null;
  modes: Mode[] | null;
  max_effort: Effort | null;
  cloud_hours_per_member: number | null;
  member_overrides: Record<string, { cloud_hours?: number | null }>;
}

export const DEFAULT_POLICY: Policy = {
  agents: null,
  models: null,
  modes: null,
  max_effort: null,
  cloud_hours_per_member: null,
  member_overrides: {},
};

export interface TeamState {
  team: true;
  org_id: string;
  rev: number;
  role: Role;
  repos: string[];
  assignments: Assignment[];
  skills: Skill[];
  config_yaml: string | null;
  policy: Policy;
}

export interface Member {
  user_id: string;
  email: string;
  name: string | null;
  role: Role;
  joined_at: number;
}

export interface Invite {
  id: string;
  email: string;
  role: Role;
  invited_by: string;
  expires_at: number;
}

export type BlockedRule = 'agent' | 'model' | 'mode' | 'effort' | 'cloud_hours';

export interface Blocked {
  code: 'team.policy_blocked';
  rule: BlockedRule;
  message: string;
  allowed?: string[];
}

export const AUDIT_KINDS = [
  'space_started',
  'turn',
  'shipped',
  'space_archived',
  'policy_blocked',
] as const;
export type AuditKind = (typeof AUDIT_KINDS)[number];

export const WHERES = ['computer', 'cloud'] as const;
export type Where = (typeof WHERES)[number];

/** What a client sends. Never prompts, replies, file contents, tool arguments, tokens. */
export interface AuditEvent {
  id: string;
  at: number;
  kind: AuditKind;
  space_id: string;
  space_title: string | null;
  project: string | null;
  where: Where;
  device_name: string | null;
  agent: string | null;
  model: string | null;
  mode: string | null;
  effort: string | null;
  pr_url: string | null;
  tools: Record<string, number> | null;
}

/** A stored row: the event plus who sent it, from the token. */
export interface AuditRow extends AuditEvent {
  user_id: string;
  email: string;
}
