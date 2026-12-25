//! The Team plan on this computer (docs/team.md, docs/plan.md §6.12
//! "Teams"): the org's synced state as the UI sees it (`team_view`, the
//! `team_state` event), the org's admin calls and the shared inbox.
//!
//! The wire types themselves live in `theodore_domain::team` and are
//! re-exported here.

use serde::{Deserialize, Serialize};
use specta::Type;
use theodore_domain::PrSummary;

pub use theodore_domain::team::{
    AuditEvent, AuditFormat, AuditKind, AuditPage, AuditQuery, AuditRow, AuditWhere, TeamAssignee,
    TeamAssignment, TeamAssignmentState, TeamBlocked, TeamInvite, TeamMember, TeamMemberOverride,
    TeamMembers, TeamPolicy, TeamPolicyRule, TeamRole, TeamSeats, TeamSkill, TeamState,
};

/// Whether teams apply to the active account right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum TeamStatus {
    /// No cloud URL, nobody signed in, or no team client in this mode:
    /// everything team-related is hidden and does nothing.
    Off,
    /// A personal org, or an org without the Team plan: "Create a team".
    Personal,
    /// A team org: `state` holds what it shares.
    Team,
}

/// The team as this computer knows it: pushed as the `team_state` event
/// whenever it changes, and answered by `team_view`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamView {
    pub status: TeamStatus,
    /// The active account's organization.
    pub org_id: Option<String>,
    /// Its name, as the account's organization list has it ("Acme").
    pub org_name: Option<String>,
    /// The active account's user id: whose assignments are "mine".
    pub me: Option<String>,
    /// The last state synced for this org (cached: also offline and right
    /// after a start). `None` until one arrived.
    pub state: Option<TeamState>,
    /// When `state` was last confirmed by the cloud (unix ms).
    pub synced_at: Option<i64>,
    /// The last sync failed: `state` is the cached one.
    pub stale: bool,
    /// Where the plan can be bought, once the cloud refused for it
    /// (`402 plan.limit_reached`).
    pub upgrade_url: Option<String>,
}

impl TeamView {
    pub fn off() -> Self {
        Self {
            status: TeamStatus::Off,
            org_id: None,
            org_name: None,
            me: None,
            state: None,
            synced_at: None,
            stale: false,
            upgrade_url: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamCreateRequest {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamInviteRequest {
    pub email: String,
    pub role: TeamRole,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamSetRoleRequest {
    pub user_id: String,
    pub role: TeamRole,
}

/// `pr` is the wire's `PrRef` string (`github:owner/name#123`).
/// `assignee: None` unassigns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamAssignRequest {
    pub pr: String,
    pub assignee: Option<TeamAssignee>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamSkillRequest {
    /// `[a-z0-9-]{1,64}`.
    pub name: String,
    pub description: String,
    /// Markdown, at most 32 KiB.
    pub body: String,
}

/// The org config checked with the app's own parser, before saving.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamConfigCheck {
    /// Invalid YAML, unknown keys, badly typed sections, keys an org may
    /// not set: one line each. Empty: fine.
    pub warnings: Vec<String>,
    /// Gated keys (commands, `env`): each member is asked before they run.
    pub commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamAuditExportRequest {
    pub query: AuditQuery,
    pub format: AuditFormat,
}

/// Whether this account can read a repo of the team inbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum TeamRepoAccess {
    Ok,
    /// The host token can't read it (or it doesn't exist).
    NoAccess,
    /// Not a host this build reads, or the host failed: `error` says.
    Error,
}

/// One repo of the team inbox: its open PRs, read with this member's own
/// host token.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TeamRepoPrs {
    /// `github:owner/name`.
    pub repo: String,
    pub access: TeamRepoAccess,
    pub prs: Vec<PrSummary>,
    pub error: Option<String>,
}
