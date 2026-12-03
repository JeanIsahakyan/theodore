//! The Team plan's cloud API (docs/team.md, `/v1/team/*`): one call per
//! route, made with the active account's access token at the cloud URL
//! (docs/cloud.md "App side"). The app decides when (no cloud, no account
//! or a personal org: nothing is called); an adapter owns HTTP.
//!
//! Errors map like the account calls: no connection, a 5xx, a 429 or a
//! 4xx without the cloud's JSON error ─▶ `Network`; the cloud's own error
//! ─▶ `Cloud { status, code, message }`, a plan refusal with its
//! `upgrade_url`. No token ever lands in an error.

use async_trait::async_trait;
use theodore_domain::team::{
    AuditEvent, AuditFormat, AuditPage, AuditQuery, AuditWhere, TeamAssignee, TeamAssignment,
    TeamBlocked, TeamInvite, TeamMember, TeamMembers, TeamPolicy, TeamRole, TeamState,
};

pub type TeamResult<T> = Result<T, TeamError>;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TeamError {
    /// This build has no team client (tests, the CLI) or no cloud URL.
    #[error("teams are not available here")]
    Unavailable,
    #[error("network: {0}")]
    Network(String),
    /// `402 plan.limit_reached`: the org has no Team plan.
    #[error("{message}")]
    PlanRequired {
        message: String,
        upgrade_url: Option<String>,
    },
    /// Any other answer the cloud gave as `{ error: { code, message } }`.
    #[error("{code}: {message}")]
    Cloud {
        status: u16,
        code: String,
        message: String,
    },
    #[error("protocol: {0}")]
    Protocol(String),
}

impl TeamError {
    /// The stable code logged as `error.code` (docs/telemetry.md).
    pub fn code(&self) -> &'static str {
        match self {
            TeamError::Unavailable => "team.unavailable",
            TeamError::Network(_) => "team.network",
            TeamError::PlanRequired { .. } => "team.plan_required",
            TeamError::Cloud { code, .. } => match code.as_str() {
                "team.no_org" => "team.no_org",
                "team.personal_org" => "team.personal_org",
                "team.forbidden" => "team.forbidden",
                "team.last_owner" => "team.last_owner",
                "team.already_member" => "team.already_member",
                "team.not_found" => "team.not_found",
                _ => "team.refused",
            },
            TeamError::Protocol(_) => "team.protocol",
        }
    }

    /// What a person reads: the cloud's own message when it gave one.
    pub fn user_message(&self) -> String {
        match self {
            TeamError::Cloud { message, code, .. } if message.is_empty() => code.clone(),
            TeamError::Cloud { message, .. } => message.clone(),
            other => other.to_string(),
        }
    }
}

/// Where to call and as whom. The token is a secret: `Debug` redacts it.
#[derive(Clone, PartialEq, Eq)]
pub struct TeamAuth {
    /// Without a trailing `/`.
    pub cloud_url: String,
    pub access_token: String,
}

impl std::fmt::Debug for TeamAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TeamAuth")
            .field("cloud_url", &self.cloud_url)
            .field("access_token", &"<redacted>")
            .finish()
    }
}

/// `GET /v1/team/state`.
#[derive(Debug, Clone, PartialEq)]
pub enum TeamFetched {
    /// `304`: the `If-None-Match` etag still holds.
    NotModified,
    /// `{ team: false }`: a personal org, or no Team plan.
    NoTeam,
    State {
        state: Box<TeamState>,
        etag: Option<String>,
    },
}

/// `GET /v1/team/policy/check`.
#[derive(Debug, Clone, PartialEq)]
pub struct PolicyCheck<'a> {
    pub agent: &'a str,
    pub model: Option<&'a str>,
    pub mode: &'a str,
    pub effort: Option<&'a str>,
    pub where_: AuditWhere,
}

#[async_trait]
pub trait TeamPort: Send + Sync {
    /// `false`: no client in this mode; the app keeps teams off.
    fn enabled(&self) -> bool {
        true
    }

    async fn state(&self, auth: &TeamAuth, etag: Option<&str>) -> TeamResult<TeamFetched>;
    /// `POST /v1/team/orgs` ─▶ the new org's id.
    async fn create_org(&self, auth: &TeamAuth, name: &str) -> TeamResult<String>;
    async fn members(&self, auth: &TeamAuth) -> TeamResult<TeamMembers>;
    async fn invite(&self, auth: &TeamAuth, email: &str, role: TeamRole) -> TeamResult<TeamInvite>;
    async fn revoke_invite(&self, auth: &TeamAuth, id: &str) -> TeamResult<()>;
    async fn set_role(
        &self,
        auth: &TeamAuth,
        user_id: &str,
        role: TeamRole,
    ) -> TeamResult<TeamMember>;
    /// Removes a member; one's own id leaves the org.
    async fn remove_member(&self, auth: &TeamAuth, user_id: &str) -> TeamResult<()>;
    /// ─▶ the new `rev`.
    async fn set_repos(&self, auth: &TeamAuth, repos: &[String]) -> TeamResult<u64>;
    /// `assignee: None` unassigns.
    async fn assign(
        &self,
        auth: &TeamAuth,
        pr: &str,
        assignee: Option<&TeamAssignee>,
    ) -> TeamResult<(Option<TeamAssignment>, u64)>;
    async fn assignment_done(
        &self,
        auth: &TeamAuth,
        pr: &str,
    ) -> TeamResult<(Option<TeamAssignment>, u64)>;
    async fn put_skill(
        &self,
        auth: &TeamAuth,
        name: &str,
        description: &str,
        body: &str,
    ) -> TeamResult<u64>;
    async fn delete_skill(&self, auth: &TeamAuth, name: &str) -> TeamResult<u64>;
    /// `None` clears the org config.
    async fn put_config(&self, auth: &TeamAuth, yaml: Option<&str>) -> TeamResult<u64>;
    async fn put_policy(&self, auth: &TeamAuth, policy: &TeamPolicy) -> TeamResult<u64>;
    /// At most 100 events; idempotent on their ids. ─▶ how many were accepted.
    async fn post_audit(&self, auth: &TeamAuth, events: &[AuditEvent]) -> TeamResult<u32>;
    async fn audit(&self, auth: &TeamAuth, query: &AuditQuery) -> TeamResult<AuditPage>;
    /// Every row matching `query` as a file (`&format=`).
    async fn audit_export(
        &self,
        auth: &TeamAuth,
        query: &AuditQuery,
        format: AuditFormat,
    ) -> TeamResult<Vec<u8>>;
    /// The cloud's own check, which also knows the member's cloud hours.
    async fn policy_check(
        &self,
        auth: &TeamAuth,
        check: &PolicyCheck<'_>,
    ) -> TeamResult<Result<(), TeamBlocked>>;
}

/// No team client: every call is `Unavailable` (fixtures, sandbox, the
/// CLI, tests that don't care).
pub struct NoTeam;

#[async_trait]
impl TeamPort for NoTeam {
    fn enabled(&self) -> bool {
        false
    }
    async fn state(&self, _: &TeamAuth, _: Option<&str>) -> TeamResult<TeamFetched> {
        Err(TeamError::Unavailable)
    }
    async fn create_org(&self, _: &TeamAuth, _: &str) -> TeamResult<String> {
        Err(TeamError::Unavailable)
    }
    async fn members(&self, _: &TeamAuth) -> TeamResult<TeamMembers> {
        Err(TeamError::Unavailable)
    }
    async fn invite(&self, _: &TeamAuth, _: &str, _: TeamRole) -> TeamResult<TeamInvite> {
        Err(TeamError::Unavailable)
    }
    async fn revoke_invite(&self, _: &TeamAuth, _: &str) -> TeamResult<()> {
        Err(TeamError::Unavailable)
    }
    async fn set_role(&self, _: &TeamAuth, _: &str, _: TeamRole) -> TeamResult<TeamMember> {
        Err(TeamError::Unavailable)
    }
    async fn remove_member(&self, _: &TeamAuth, _: &str) -> TeamResult<()> {
        Err(TeamError::Unavailable)
    }
    async fn set_repos(&self, _: &TeamAuth, _: &[String]) -> TeamResult<u64> {
        Err(TeamError::Unavailable)
    }
    async fn assign(
        &self,
        _: &TeamAuth,
        _: &str,
        _: Option<&TeamAssignee>,
    ) -> TeamResult<(Option<TeamAssignment>, u64)> {
        Err(TeamError::Unavailable)
    }
    async fn assignment_done(
        &self,
        _: &TeamAuth,
        _: &str,
    ) -> TeamResult<(Option<TeamAssignment>, u64)> {
        Err(TeamError::Unavailable)
    }
    async fn put_skill(&self, _: &TeamAuth, _: &str, _: &str, _: &str) -> TeamResult<u64> {
        Err(TeamError::Unavailable)
    }
    async fn delete_skill(&self, _: &TeamAuth, _: &str) -> TeamResult<u64> {
        Err(TeamError::Unavailable)
    }
    async fn put_config(&self, _: &TeamAuth, _: Option<&str>) -> TeamResult<u64> {
        Err(TeamError::Unavailable)
    }
    async fn put_policy(&self, _: &TeamAuth, _: &TeamPolicy) -> TeamResult<u64> {
        Err(TeamError::Unavailable)
    }
    async fn post_audit(&self, _: &TeamAuth, _: &[AuditEvent]) -> TeamResult<u32> {
        Err(TeamError::Unavailable)
    }
    async fn audit(&self, _: &TeamAuth, _: &AuditQuery) -> TeamResult<AuditPage> {
        Err(TeamError::Unavailable)
    }
    async fn audit_export(
        &self,
        _: &TeamAuth,
        _: &AuditQuery,
        _: AuditFormat,
    ) -> TeamResult<Vec<u8>> {
        Err(TeamError::Unavailable)
    }
    async fn policy_check(
        &self,
        _: &TeamAuth,
        _: &PolicyCheck<'_>,
    ) -> TeamResult<Result<(), TeamBlocked>> {
        Err(TeamError::Unavailable)
    }
}
