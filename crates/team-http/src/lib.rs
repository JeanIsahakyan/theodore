//! `TeamPort` over HTTP: the Theodore cloud's `/v1/team/*` routes
//! (docs/team.md), each with `Authorization: Bearer <access token>`.
//!
//! ```text
//! state    GET  /v1/team/state  If-None-Match ─▶ 304 | {team:false} | TeamState + ETag
//! orgs     POST /v1/team/orgs   {name} ─▶ {organization_id}
//! members  GET  /v1/team/members, POST /v1/team/invites, DELETE /v1/team/invites/{id},
//!          PATCH|DELETE /v1/team/members/{user_id}
//! shared   PUT /v1/team/repos | assignments | skills/{name} | config | policy,
//!          POST /v1/team/assignments/done, DELETE /v1/team/skills/{name}
//! audit    POST /v1/team/audit, GET /v1/team/audit[?format=csv|json]
//! policy   GET  /v1/team/policy/check
//! ```
//!
//! Errors as the account calls map them (docs/cloud.md "App side"): no
//! connection, a 5xx, a 429 or a 4xx without `{ error: { code } }` ─▶
//! `Network`; `402 plan.limit_reached` ─▶ `PlanRequired` with its
//! `upgrade_url`; any other cloud error ─▶ `Cloud`. The token never lands in
//! an error.

use async_trait::async_trait;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use theodore_domain::team::{
    AuditEvent, AuditFormat, AuditPage, AuditQuery, TeamAssignee, TeamAssignment, TeamBlocked,
    TeamInvite, TeamMember, TeamMembers, TeamPolicy, TeamRole, TeamState,
};
use theodore_ports::{PolicyCheck, TeamAuth, TeamError, TeamFetched, TeamPort, TeamResult};
use url::Url;

const PLAN_LIMIT: &str = "plan.limit_reached";

pub struct HttpTeam {
    http: reqwest::Client,
}

impl Default for HttpTeam {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpTeam {
    pub fn new() -> Self {
        Self {
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .unwrap_or_default(),
        }
    }

    fn url(&self, auth: &TeamAuth, path: &str) -> TeamResult<Url> {
        let base = auth.cloud_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return Err(TeamError::Unavailable);
        }
        Url::parse(&format!("{base}/{path}"))
            .map_err(|e| TeamError::Protocol(format!("bad Theodore cloud URL: {e}")))
    }

    /// One call; `Ok((status, etag, body))` for a 2xx or a 304.
    async fn send(
        &self,
        auth: &TeamAuth,
        method: reqwest::Method,
        url: Url,
        body: Option<serde_json::Value>,
        etag: Option<&str>,
    ) -> TeamResult<(u16, Option<String>, Vec<u8>)> {
        let path = url.path().to_string();
        let mut req = self
            .http
            .request(method, url)
            .header("accept", "application/json")
            .header("user-agent", "theodore")
            .bearer_auth(&auth.access_token);
        if let Some(tag) = etag {
            req = req.header("if-none-match", tag);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| TeamError::Network(format!("cloud {path}: {}", strip_url(e))))?;
        let status = resp.status().as_u16();
        let tag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| TeamError::Network(format!("cloud {path}: {}", strip_url(e))))?
            .to_vec();
        if (200..300).contains(&status) || status == 304 {
            return Ok((status, tag, bytes));
        }
        Err(error_of(&path, status, &bytes))
    }

    async fn json<T: DeserializeOwned>(
        &self,
        auth: &TeamAuth,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> TeamResult<T> {
        let url = self.url(auth, path)?;
        let (_, _, bytes) = self.send(auth, method, url, body, None).await?;
        decode(path, &bytes)
    }

    async fn empty(
        &self,
        auth: &TeamAuth,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> TeamResult<()> {
        let url = self.url(auth, path)?;
        self.send(auth, method, url, body, None).await.map(|_| ())
    }

    async fn rev(
        &self,
        auth: &TeamAuth,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> TeamResult<u64> {
        let r: Rev = self.json(auth, method, path, body).await?;
        Ok(r.rev)
    }
}

/// reqwest's error text carries the URL; ours never carries a token, but
/// keep only what helps.
fn strip_url(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "timed out".into()
    } else if e.is_connect() {
        "couldn't connect".into()
    } else {
        e.without_url().to_string()
    }
}

fn decode<T: DeserializeOwned>(path: &str, bytes: &[u8]) -> TeamResult<T> {
    serde_json::from_slice(bytes).map_err(|e| TeamError::Protocol(format!("decode {path}: {e}")))
}

#[derive(Debug, Default, Deserialize)]
struct ErrorBody {
    error: Option<ErrorDetail>,
}

#[derive(Debug, Deserialize)]
struct ErrorDetail {
    code: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    upgrade_url: Option<String>,
}

/// A non-2xx answer as a `TeamError`.
pub fn error_of(path: &str, status: u16, body: &[u8]) -> TeamError {
    if status >= 500 || status == 429 {
        return TeamError::Network(format!("cloud {path} failed ({status})"));
    }
    let Some(ErrorDetail {
        code,
        message,
        upgrade_url,
    }) = serde_json::from_slice::<ErrorBody>(body)
        .unwrap_or_default()
        .error
    else {
        return TeamError::Network(format!(
            "cloud {path} failed ({status}) without a cloud error"
        ));
    };
    let message: String = message.chars().take(300).collect();
    if status == 402 || code == PLAN_LIMIT {
        return TeamError::PlanRequired {
            message: if message.is_empty() {
                "This needs the Team plan".into()
            } else {
                message
            },
            upgrade_url,
        };
    }
    TeamError::Cloud {
        status,
        code,
        message,
    }
}

/// `"12"` or `W/"12"` ─▶ the etag as sent back.
fn etag_value(tag: Option<String>) -> Option<String> {
    tag.filter(|t| !t.trim().is_empty())
}

#[derive(Deserialize)]
struct Rev {
    #[serde(default)]
    rev: u64,
}

#[derive(Deserialize)]
struct OrgCreated {
    organization_id: String,
}

#[derive(Deserialize)]
struct InviteAnswer {
    invite: TeamInvite,
}

#[derive(Deserialize)]
struct MemberAnswer {
    member: TeamMember,
}

#[derive(Deserialize)]
struct AssignmentAnswer {
    #[serde(default)]
    assignment: Option<TeamAssignment>,
    #[serde(default)]
    rev: u64,
}

#[derive(Deserialize)]
struct Accepted {
    #[serde(default)]
    accepted: u32,
}

#[derive(Deserialize)]
struct CheckAnswer {
    ok: bool,
    #[serde(default)]
    blocked: Option<TeamBlocked>,
}

/// `{ team: false }` or a `TeamState` with `team: true`.
fn state_of(bytes: &[u8]) -> TeamResult<Option<TeamState>> {
    let v: serde_json::Value = decode("v1/team/state", bytes)?;
    if v.get("team").and_then(|t| t.as_bool()) != Some(true) {
        return Ok(None);
    }
    serde_json::from_value(v)
        .map(Some)
        .map_err(|e| TeamError::Protocol(format!("decode v1/team/state: {e}")))
}

/// Path segments the cloud reads as one: no `/`, `?` or `#` sneaks through.
fn seg(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn audit_url(
    team: &HttpTeam,
    auth: &TeamAuth,
    query: &AuditQuery,
    format: Option<AuditFormat>,
) -> TeamResult<Url> {
    let mut url = team.url(auth, "v1/team/audit")?;
    {
        let mut q = url.query_pairs_mut();
        if let Some(from) = query.from {
            q.append_pair("from", &from.to_string());
        }
        if let Some(to) = query.to {
            q.append_pair("to", &to.to_string());
        }
        if let Some(user) = query.user.as_deref().filter(|u| !u.is_empty()) {
            q.append_pair("user", user);
        }
        if let Some(cursor) = query.cursor.as_deref().filter(|c| !c.is_empty()) {
            q.append_pair("cursor", cursor);
        }
        if let Some(limit) = query.limit {
            q.append_pair("limit", &limit.min(500).to_string());
        }
        if let Some(f) = format {
            q.append_pair("format", f.as_str());
        }
    }
    Ok(url)
}

#[async_trait]
impl TeamPort for HttpTeam {
    async fn state(&self, auth: &TeamAuth, etag: Option<&str>) -> TeamResult<TeamFetched> {
        let url = self.url(auth, "v1/team/state")?;
        let (status, tag, bytes) = self
            .send(auth, reqwest::Method::GET, url, None, etag)
            .await?;
        if status == 304 {
            return Ok(TeamFetched::NotModified);
        }
        Ok(match state_of(&bytes)? {
            None => TeamFetched::NoTeam,
            Some(state) => TeamFetched::State {
                state: Box::new(state),
                etag: etag_value(tag),
            },
        })
    }

    async fn create_org(&self, auth: &TeamAuth, name: &str) -> TeamResult<String> {
        let c: OrgCreated = self
            .json(
                auth,
                reqwest::Method::POST,
                "v1/team/orgs",
                Some(serde_json::json!({ "name": name })),
            )
            .await?;
        if c.organization_id.is_empty() {
            return Err(TeamError::Protocol(
                "the cloud returned an empty organization id".into(),
            ));
        }
        Ok(c.organization_id)
    }

    async fn members(&self, auth: &TeamAuth) -> TeamResult<TeamMembers> {
        self.json(auth, reqwest::Method::GET, "v1/team/members", None)
            .await
    }

    async fn invite(&self, auth: &TeamAuth, email: &str, role: TeamRole) -> TeamResult<TeamInvite> {
        let a: InviteAnswer = self
            .json(
                auth,
                reqwest::Method::POST,
                "v1/team/invites",
                Some(serde_json::json!({ "email": email, "role": role })),
            )
            .await?;
        Ok(a.invite)
    }

    async fn revoke_invite(&self, auth: &TeamAuth, id: &str) -> TeamResult<()> {
        self.empty(
            auth,
            reqwest::Method::DELETE,
            &format!("v1/team/invites/{}", seg(id)),
            None,
        )
        .await
    }

    async fn set_role(
        &self,
        auth: &TeamAuth,
        user_id: &str,
        role: TeamRole,
    ) -> TeamResult<TeamMember> {
        let a: MemberAnswer = self
            .json(
                auth,
                reqwest::Method::PATCH,
                &format!("v1/team/members/{}", seg(user_id)),
                Some(serde_json::json!({ "role": role })),
            )
            .await?;
        Ok(a.member)
    }

    async fn remove_member(&self, auth: &TeamAuth, user_id: &str) -> TeamResult<()> {
        self.empty(
            auth,
            reqwest::Method::DELETE,
            &format!("v1/team/members/{}", seg(user_id)),
            None,
        )
        .await
    }

    async fn set_repos(&self, auth: &TeamAuth, repos: &[String]) -> TeamResult<u64> {
        self.rev(
            auth,
            reqwest::Method::PUT,
            "v1/team/repos",
            Some(serde_json::json!({ "repos": repos })),
        )
        .await
    }

    async fn assign(
        &self,
        auth: &TeamAuth,
        pr: &str,
        assignee: Option<&TeamAssignee>,
    ) -> TeamResult<(Option<TeamAssignment>, u64)> {
        let a: AssignmentAnswer = self
            .json(
                auth,
                reqwest::Method::PUT,
                "v1/team/assignments",
                Some(serde_json::json!({ "pr": pr, "assignee": assignee })),
            )
            .await?;
        Ok((a.assignment, a.rev))
    }

    async fn assignment_done(
        &self,
        auth: &TeamAuth,
        pr: &str,
    ) -> TeamResult<(Option<TeamAssignment>, u64)> {
        let a: AssignmentAnswer = self
            .json(
                auth,
                reqwest::Method::POST,
                "v1/team/assignments/done",
                Some(serde_json::json!({ "pr": pr })),
            )
            .await?;
        Ok((a.assignment, a.rev))
    }

    async fn put_skill(
        &self,
        auth: &TeamAuth,
        name: &str,
        description: &str,
        body: &str,
    ) -> TeamResult<u64> {
        self.rev(
            auth,
            reqwest::Method::PUT,
            &format!("v1/team/skills/{}", seg(name)),
            Some(serde_json::json!({ "description": description, "body": body })),
        )
        .await
    }

    async fn delete_skill(&self, auth: &TeamAuth, name: &str) -> TeamResult<u64> {
        self.rev(
            auth,
            reqwest::Method::DELETE,
            &format!("v1/team/skills/{}", seg(name)),
            None,
        )
        .await
    }

    async fn put_config(&self, auth: &TeamAuth, yaml: Option<&str>) -> TeamResult<u64> {
        self.rev(
            auth,
            reqwest::Method::PUT,
            "v1/team/config",
            Some(serde_json::json!({ "yaml": yaml })),
        )
        .await
    }

    async fn put_policy(&self, auth: &TeamAuth, policy: &TeamPolicy) -> TeamResult<u64> {
        let body = serde_json::to_value(policy)
            .map_err(|e| TeamError::Protocol(format!("encode policy: {e}")))?;
        self.rev(auth, reqwest::Method::PUT, "v1/team/policy", Some(body))
            .await
    }

    async fn post_audit(&self, auth: &TeamAuth, events: &[AuditEvent]) -> TeamResult<u32> {
        let a: Accepted = self
            .json(
                auth,
                reqwest::Method::POST,
                "v1/team/audit",
                Some(serde_json::json!({ "events": events })),
            )
            .await?;
        Ok(a.accepted)
    }

    async fn audit(&self, auth: &TeamAuth, query: &AuditQuery) -> TeamResult<AuditPage> {
        let url = audit_url(self, auth, query, None)?;
        let (_, _, bytes) = self
            .send(auth, reqwest::Method::GET, url, None, None)
            .await?;
        decode("v1/team/audit", &bytes)
    }

    async fn audit_export(
        &self,
        auth: &TeamAuth,
        query: &AuditQuery,
        format: AuditFormat,
    ) -> TeamResult<Vec<u8>> {
        let mut all = query.clone();
        all.cursor = None;
        all.limit = None;
        let url = audit_url(self, auth, &all, Some(format))?;
        let (_, _, bytes) = self
            .send(auth, reqwest::Method::GET, url, None, None)
            .await?;
        Ok(bytes)
    }

    async fn policy_check(
        &self,
        auth: &TeamAuth,
        check: &PolicyCheck<'_>,
    ) -> TeamResult<Result<(), TeamBlocked>> {
        let mut url = self.url(auth, "v1/team/policy/check")?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("agent", check.agent);
            if let Some(m) = check.model {
                q.append_pair("model", m);
            }
            q.append_pair("mode", check.mode);
            if let Some(e) = check.effort {
                q.append_pair("effort", e);
            }
            q.append_pair("where", check.where_.as_str());
        }
        let (_, _, bytes) = self
            .send(auth, reqwest::Method::GET, url, None, None)
            .await?;
        let a: CheckAnswer = decode("v1/team/policy/check", &bytes)?;
        match (a.ok, a.blocked) {
            (true, _) => Ok(Ok(())),
            (false, Some(b)) => Ok(Err(b)),
            (false, None) => Err(TeamError::Protocol(
                "policy check refused without saying why".into(),
            )),
        }
    }
}

#[cfg(test)]
mod tests;
