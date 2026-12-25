/**
 * The Team plan's wire types (docs/team.md, owned by the cloud): what
 * `/v1/team/*` answers. Read-only on this device.
 */
import type { FleetMode } from '../gen/fleet';

export type Role = 'owner' | 'admin' | 'member';
/** "github:owner/name#123". */
export type PrRef = string;
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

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

export interface Policy {
  agents: string[] | null;
  models: string[] | null;
  modes: FleetMode[] | null;
  max_effort: EffortLevel | null;
  cloud_hours_per_member: number | null;
  member_overrides: Record<string, { cloud_hours?: number | null }>;
}

export interface TeamSkill {
  name: string;
  description: string;
  body: string;
  updated_at: number;
}

export interface TeamState {
  team: true;
  org_id: string;
  rev: number;
  role: Role;
  repos: string[];
  assignments: Assignment[];
  skills: TeamSkill[];
  config_yaml: string | null;
  policy: Policy;
}

/** `GET /v1/team/state`: the team, or `{team:false}` (personal org, no plan). */
export type TeamStateAnswer = TeamState | { team: false };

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

export interface MembersAnswer {
  members: Member[];
  invites: Invite[];
  seats: { used: number; purchased: number };
}

export interface Blocked {
  code: 'team.policy_blocked';
  rule: 'agent' | 'model' | 'mode' | 'effort' | 'cloud_hours';
  message: string;
  allowed?: string[];
}

export type AuditKind =
  'space_started' | 'turn' | 'shipped' | 'space_archived' | 'policy_blocked';

export interface AuditEvent {
  id: string;
  at: number;
  kind: AuditKind;
  space_id: string;
  space_title: string | null;
  project: string | null;
  where: 'computer' | 'cloud';
  device_name: string | null;
  agent: string | null;
  model: string | null;
  mode: string | null;
  effort: string | null;
  pr_url: string | null;
  tools: Record<string, number> | null;
  user_id: string;
  email: string;
}

export interface AuditAnswer {
  events: AuditEvent[];
  cursor: string | null;
}

export interface AuditQuery {
  from?: number;
  to?: number;
  user?: string;
  cursor?: string;
  /** ≤ 500. */
  limit?: number;
}
