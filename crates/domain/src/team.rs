//! The Team plan's wire types (docs/team.md, `/v1/team/*`): what the cloud
//! sends and takes. Shared by the port (`theodore-ports::team`), its HTTP
//! adapter and the UI contract, so the shape is written once.
//!
//! Decoding is lenient where the cloud may grow: unknown fields are
//! ignored, and modes and efforts stay strings, so a value this build
//! doesn't know never makes the whole state unreadable.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::Millis;

/// A member's role in a team organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum TeamRole {
    Owner,
    Admin,
    Member,
}

impl TeamRole {
    /// Owners and admins edit the org's repos, skills, config and policy.
    pub fn is_admin(self) -> bool {
        matches!(self, TeamRole::Owner | TeamRole::Admin)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            TeamRole::Owner => "owner",
            TeamRole::Admin => "admin",
            TeamRole::Member => "member",
        }
    }
}

/// A per-member exception to the policy.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamMemberOverride {
    #[serde(default)]
    pub cloud_hours: Option<f64>,
}

/// What the org allows. `None` on a list: no limit on it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(default)]
pub struct TeamPolicy {
    /// Agent ids (`claude`, `codex`, `gemini`).
    pub agents: Option<Vec<String>>,
    /// Exact model ids or family aliases (`opus` allows every Opus id).
    pub models: Option<Vec<String>>,
    /// `ask`, `plan`, `edit`, `run`.
    pub modes: Option<Vec<String>>,
    /// `low` < `medium` < `high` < `xhigh` < `max`.
    pub max_effort: Option<String>,
    pub cloud_hours_per_member: Option<f64>,
    pub member_overrides: BTreeMap<String, TeamMemberOverride>,
}

impl TeamPolicy {
    /// Nothing limited: the same as no policy at all.
    pub fn is_open(&self) -> bool {
        self.agents.is_none()
            && self.models.is_none()
            && self.modes.is_none()
            && self.max_effort.is_none()
            && self.cloud_hours_per_member.is_none()
            && self.member_overrides.is_empty()
    }
}

/// Which rule of the policy refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum TeamPolicyRule {
    Agent,
    Model,
    Mode,
    Effort,
    CloudHours,
}

/// The stable code of every policy refusal.
pub const POLICY_BLOCKED_CODE: &str = "team.policy_blocked";

/// A policy refusal. `message` names the org ("Acme allows only Claude
/// and Codex.").
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamBlocked {
    pub code: String,
    pub rule: TeamPolicyRule,
    pub message: String,
    #[serde(default)]
    pub allowed: Option<Vec<String>>,
}

/// An org skill (`org:<name>` to agents).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamSkill {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub updated_at: Millis,
}

/// Who reviews a PR: a member, or Theodore's AI review run on a member's
/// computer (`runner_user_id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TeamAssignee {
    User { user_id: String },
    Agent { runner_user_id: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum TeamAssignmentState {
    Open,
    Done,
}

/// `pr` is a `PrRef` string: `github:owner/name#123`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamAssignment {
    pub pr: String,
    pub assignee: TeamAssignee,
    #[serde(default)]
    pub assigned_by: String,
    #[serde(default)]
    pub assigned_at: Millis,
    pub state: TeamAssignmentState,
    #[serde(default)]
    pub done_at: Option<Millis>,
}

/// `GET /v1/team/state` of a team org.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamState {
    pub org_id: String,
    #[serde(default)]
    pub rev: u64,
    pub role: TeamRole,
    #[serde(default)]
    pub repos: Vec<String>,
    #[serde(default)]
    pub assignments: Vec<TeamAssignment>,
    #[serde(default)]
    pub skills: Vec<TeamSkill>,
    #[serde(default)]
    pub config_yaml: Option<String>,
    #[serde(default)]
    pub policy: TeamPolicy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamMember {
    pub user_id: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub name: Option<String>,
    pub role: TeamRole,
    #[serde(default)]
    pub joined_at: Millis,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamInvite {
    pub id: String,
    pub email: String,
    pub role: TeamRole,
    #[serde(default)]
    pub invited_by: String,
    #[serde(default)]
    pub expires_at: Millis,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamSeats {
    pub used: u32,
    pub purchased: u32,
}

/// `GET /v1/team/members`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TeamMembers {
    #[serde(default)]
    pub members: Vec<TeamMember>,
    #[serde(default)]
    pub invites: Vec<TeamInvite>,
    #[serde(default)]
    pub seats: TeamSeats,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum AuditKind {
    SpaceStarted,
    Turn,
    Shipped,
    SpaceArchived,
    PolicyBlocked,
}

/// Where the core that recorded an event runs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum AuditWhere {
    #[default]
    Computer,
    Cloud,
}

impl AuditWhere {
    pub fn as_str(self) -> &'static str {
        match self {
            AuditWhere::Computer => "computer",
            AuditWhere::Cloud => "cloud",
        }
    }
}

/// One audit event. Never a prompt, a reply, file contents, tool
/// arguments or a token: names, ids and counts only.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct AuditEvent {
    /// A client uuid: the cloud is idempotent on it.
    pub id: String,
    pub at: Millis,
    pub kind: AuditKind,
    pub space_id: String,
    #[serde(default)]
    pub space_title: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(rename = "where")]
    pub where_: AuditWhere,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub pr_url: Option<String>,
    /// Tool calls of a turn, by tool name.
    #[serde(default)]
    pub tools: Option<BTreeMap<String, u32>>,
}

/// One row of `GET /v1/team/audit`: an event and whose it is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct AuditRow {
    pub id: String,
    pub at: Millis,
    pub kind: AuditKind,
    pub space_id: String,
    #[serde(default)]
    pub space_title: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(rename = "where")]
    pub where_: AuditWhere,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub pr_url: Option<String>,
    #[serde(default)]
    pub tools: Option<BTreeMap<String, u32>>,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub email: String,
}

/// A page of `GET /v1/team/audit`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct AuditPage {
    #[serde(default)]
    pub events: Vec<AuditRow>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// The filters of `GET /v1/team/audit`. Times are unix ms.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct AuditQuery {
    #[serde(default)]
    pub from: Option<Millis>,
    #[serde(default)]
    pub to: Option<Millis>,
    /// A member's user id.
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    /// At most 500.
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum AuditFormat {
    Csv,
    Json,
}

impl AuditFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            AuditFormat::Csv => "csv",
            AuditFormat::Json => "json",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_state_decodes_with_unknown_fields_and_missing_optionals() {
        let s: TeamState = serde_json::from_value(serde_json::json!({
            "team": true, "org_id": "org_1", "rev": 4, "role": "admin",
            "repos": ["github:acme/web"], "future_field": 1,
            "policy": { "agents": ["claude"], "modes": ["ask", "warp"] }
        }))
        .unwrap();
        assert_eq!(s.role, TeamRole::Admin);
        assert_eq!(
            s.policy.agents.as_deref(),
            Some(&["claude".to_string()][..])
        );
        assert_eq!(s.policy.modes.as_ref().unwrap().len(), 2);
        assert!(s.policy.member_overrides.is_empty());
        assert!(s.config_yaml.is_none());
    }

    #[test]
    fn assignees_and_audit_events_use_the_wire_names() {
        let a = TeamAssignee::Agent {
            runner_user_id: "u1".into(),
        };
        assert_eq!(
            serde_json::to_value(&a).unwrap(),
            serde_json::json!({"kind": "agent", "runner_user_id": "u1"})
        );
        let e = AuditEvent {
            id: "x".into(),
            at: 1,
            kind: AuditKind::PolicyBlocked,
            space_id: "s".into(),
            space_title: None,
            project: None,
            where_: AuditWhere::Cloud,
            device_name: None,
            agent: None,
            model: None,
            mode: None,
            effort: None,
            pr_url: None,
            tools: None,
        };
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["where"], "cloud");
        assert_eq!(v["kind"], "policy_blocked");
    }
}
