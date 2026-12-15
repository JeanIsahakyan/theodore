//! The Team plan on this computer (docs/team.md, plan §6.12 "Teams"): the
//! active account's team org, synced from the Theodore cloud and cached so
//! it applies offline and right after a start.
//!
//! ```text
//! no team client · no cloud URL · nobody signed in · no org ─▶ Off (no-op)
//! personal org (the account's org list says so) ─────────────▶ Personal
//! GET /v1/team/state  If-None-Match "<rev>"   every 60 s, on focus,
//!   │                                        on an account/org switch
//!   ├─ 304 ─────────────▶ cached state confirmed
//!   ├─ {team:false} ────▶ Personal; that org's cache dropped
//!   ├─ TeamState ───────▶ store kv team.state.<org>  (state, etag, name)
//!   │                     <data>/team/<org>/config.yaml, skills/<name>/SKILL.md
//!   └─ error ───────────▶ cached state kept, `stale`; never a sign-out
//! every change ─▶ `team_state` event (TeamView)
//! ```
//!
//! What the state feeds: the org config layer (`config::read_layers`),
//! org skills (`usecases::skills`), the policy (`team_policy`), the audit
//! reporter (`team_audit`) and agent-review assignments (`team_review`).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use theodore_contract::{
    AuditFormat, AuditPage, AuditQuery, Ephemeral, TeamAssignRequest, TeamConfigCheck, TeamInvite,
    TeamInviteRequest, TeamMember, TeamMembers, TeamPolicy, TeamRepoAccess, TeamRepoPrs,
    TeamSetRoleRequest, TeamSkillRequest, TeamState, TeamStatus, TeamView,
};
use theodore_domain::team::AuditWhere;
use theodore_domain::{HostKind, RepoRef};
use theodore_ports::{HostError, InboxSection, TeamAuth, TeamError, TeamFetched};

use crate::config;
use crate::core::Core;
use crate::error::{AppError, AppResult};

/// How often the state is asked for while the app runs.
pub(crate) const POLL: Duration = Duration::from_secs(60);
/// The kv key of an org's cached state.
fn cache_key(org: &str) -> String {
    format!("team.state.{org}")
}
/// `<data>/team/active`: the id of the org whose config layer and skills
/// apply now (the active account's team org); absent when none does.
/// A file, so `config::read_layers` (and a headless host) reads it with no
/// core at hand.
pub(crate) const ACTIVE_FILE: &str = config::ORG_ACTIVE_FILE;
const MAX_SKILL_BYTES: usize = 32 * 1024;

/// One org's state as cached in the store.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Cached {
    pub state: TeamState,
    pub etag: Option<String>,
    pub org_name: Option<String>,
    pub synced_at: i64,
}

/// In memory: the view last told to the UI, and what pacing needs.
pub(crate) struct TeamRuntime {
    pub view: Mutex<TeamView>,
    /// One sync at a time.
    pub sync_lock: tokio::sync::Mutex<()>,
    /// Wakes the poll loop (focus, an account or org switch).
    pub wake: tokio::sync::Notify,
    /// `computer`, or `cloud` when this core is the headless host.
    pub where_: Mutex<AuditWhere>,
    /// The audit queue's read-modify-write.
    pub audit_lock: tokio::sync::Mutex<()>,
    /// Agent-review assignments being run here, by PR.
    pub reviews: Mutex<std::collections::HashSet<String>>,
    /// `402 plan.limit_reached`'s link, once seen.
    pub upgrade_url: Mutex<Option<String>>,
}

impl Default for TeamRuntime {
    fn default() -> Self {
        Self {
            view: Mutex::new(TeamView::off()),
            sync_lock: tokio::sync::Mutex::new(()),
            wake: tokio::sync::Notify::new(),
            where_: Mutex::new(AuditWhere::Computer),
            audit_lock: tokio::sync::Mutex::new(()),
            reviews: Mutex::new(Default::default()),
            upgrade_url: Mutex::new(None),
        }
    }
}

/// Who calls, and in which org.
#[derive(Debug, Clone)]
pub(crate) struct TeamCtx {
    pub auth: TeamAuth,
    pub org_id: String,
    pub me: String,
    pub org_name: Option<String>,
    pub personal: bool,
}

/// `<data>/team/<org>`: the org's config and skills on disk. Ids that
/// could leave the directory are refused.
pub(crate) fn org_dir(data_dir: &Path, org: &str) -> Option<PathBuf> {
    let ok = !org.is_empty()
        && org
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'));
    ok.then(|| data_dir.join("team").join(org))
}

/// `[a-z0-9-]{1,64}` (docs/team.md): a skill's name on the wire.
pub(crate) fn is_valid_skill_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A skill's `SKILL.md` as agents read it: front matter from the wire's
/// name and description, then the body (unless it has its own).
pub(crate) fn skill_markdown(name: &str, description: &str, body: &str) -> String {
    if body.trim_start().starts_with("---") {
        return body.to_string();
    }
    let desc = description.replace('\n', " ");
    format!(
        "---\nname: org:{name}\ndescription: {}\n---\n\n{}",
        serde_json::to_string(&desc).unwrap_or_default(),
        body
    )
}

/// `github:owner/name` ─▶ the repo; other hosts aren't read here.
pub(crate) fn parse_repo(s: &str) -> Option<RepoRef> {
    let (host, rest) = s.trim().split_once(':')?;
    let host = match host {
        "github" => HostKind::Github,
        "gitlab" => HostKind::Gitlab,
        "bitbucket" => HostKind::Bitbucket,
        _ => return None,
    };
    let (owner, name) = rest.rsplit_once('/')?;
    if owner.is_empty() || name.is_empty() || name.contains('#') {
        return None;
    }
    Some(RepoRef {
        host,
        owner: owner.to_string(),
        name: name.to_string(),
    })
}

/// The view the UI gets for `ctx` and a cached state.
fn view_of(
    ctx: &TeamCtx,
    cached: Option<&Cached>,
    stale: bool,
    upgrade_url: Option<String>,
) -> TeamView {
    TeamView {
        status: if ctx.personal || cached.is_none() {
            TeamStatus::Personal
        } else {
            TeamStatus::Team
        },
        org_id: Some(ctx.org_id.clone()),
        org_name: ctx
            .org_name
            .clone()
            .or_else(|| cached.and_then(|c| c.org_name.clone())),
        me: Some(ctx.me.clone()),
        state: cached.map(|c| c.state.clone()),
        synced_at: cached.map(|c| c.synced_at),
        stale,
        upgrade_url,
    }
}

fn team_err(e: TeamError) -> AppError {
    AppError::Team(e)
}

impl Core {
    // ── the view ─────────────────────────────────────────────────────────

    /// The team as known now (cached), without a network call.
    pub async fn team_view(&self) -> AppResult<TeamView> {
        if self.team_view_now().status == TeamStatus::Off
            && let Some(ctx) = self.team_ctx(false).await
        {
            let cached = self.team_cached(&ctx.org_id).await;
            self.team_set_view(view_of(&ctx, cached.as_ref(), false, None));
        }
        Ok(self.team_view_now())
    }

    pub(crate) fn team_view_now(&self) -> TeamView {
        self.0
            .team
            .view
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// The active org's state, when it's a team: what the policy, the org
    /// config and skills, and the audit reporter read. Cached: works
    /// offline. `None`: nothing is enforced or recorded.
    pub(crate) fn team_active_state(&self) -> Option<(TeamState, Option<String>)> {
        let v = self.team_view_now();
        if v.status != TeamStatus::Team {
            return None;
        }
        v.state.map(|s| (s, v.org_name))
    }

    fn team_set_view(&self, view: TeamView) {
        self.team_point_active(&view);
        let changed = {
            let mut cur = self.0.team.view.lock().unwrap_or_else(|p| p.into_inner());
            let changed = *cur != view;
            *cur = view.clone();
            changed
        };
        if changed {
            self.emit(Ephemeral::TeamState { view });
        }
    }

    /// Keeps `<data>/team/active` naming the org whose files apply.
    fn team_point_active(&self, view: &TeamView) {
        let path = self.0.deps.data_dir.join(ACTIVE_FILE);
        let want = (view.status == TeamStatus::Team)
            .then_some(view.org_id.as_deref())
            .flatten();
        let have = std::fs::read_to_string(&path).ok();
        match want {
            Some(org) if have.as_deref().map(str::trim) != Some(org) => {
                if let Some(dir) = path.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                let _ = std::fs::write(&path, org);
            }
            None if have.is_some() => {
                let _ = std::fs::remove_file(&path);
            }
            _ => {}
        }
    }

    /// `computer`, or `cloud` for the headless host
    /// (`set_team_where`); also `THEODORE_AUDIT_WHERE=cloud`.
    pub(crate) fn team_where(&self) -> AuditWhere {
        if std::env::var("THEODORE_AUDIT_WHERE").is_ok_and(|v| v.trim() == "cloud") {
            return AuditWhere::Cloud;
        }
        *self.0.team.where_.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Set by a headless host: its audit events say `cloud`, and the policy
    /// is also asked of the cloud (which knows the member's cloud hours).
    pub fn set_team_where(&self, where_: AuditWhere) {
        *self.0.team.where_.lock().unwrap_or_else(|p| p.into_inner()) = where_;
    }

    // ── who and where ────────────────────────────────────────────────────

    /// The cloud URL, the active account's token and org. `None`: teams
    /// are off (no client, no cloud, signed out, no org). `fetch_name`:
    /// list the account's orgs from the cloud when their name isn't known.
    pub(crate) async fn team_ctx(&self, fetch_name: bool) -> Option<TeamCtx> {
        if !self.0.deps.team.enabled() {
            return None;
        }
        let cfg = self.account_config().await?;
        let cloud_url = cfg.cloud_url?;
        self.account_status().await.ok()?;
        let (me, org_id, mut org) = self.account_active_org()?;
        if org.is_none()
            && fetch_name
            && let Ok(orgs) = self.account_organizations().await
        {
            org = orgs.into_iter().find(|o| o.id == org_id);
        }
        let access_token = match self.account_access_token().await {
            Ok(Some(t)) => t,
            _ => return None,
        };
        Some(TeamCtx {
            auth: TeamAuth {
                cloud_url,
                access_token,
            },
            org_id,
            me,
            org_name: org.as_ref().map(|o| o.name.clone()),
            personal: org.is_some_and(|o| o.personal),
        })
    }

    /// `team_ctx` for an admin call: refused when teams are off.
    async fn team_ctx_required(&self) -> AppResult<TeamCtx> {
        self.team_ctx(true).await.ok_or_else(|| {
            AppError::Invalid("teams need a signed-in account and the Theodore cloud".into())
        })
    }

    // ── cache ────────────────────────────────────────────────────────────

    pub(crate) async fn team_cached(&self, org: &str) -> Option<Cached> {
        let store = self.0.deps.store.clone();
        let key = cache_key(org);
        let v = tokio::task::spawn_blocking(move || store.kv_get(&key))
            .await
            .ok()?
            .ok()??;
        serde_json::from_value(v).ok()
    }

    async fn team_write_cache(&self, org: &str, cached: Option<&Cached>) {
        let store = self.0.deps.store.clone();
        let key = cache_key(org);
        let value = cached
            .and_then(|c| serde_json::to_value(c).ok())
            .unwrap_or(serde_json::Value::Null);
        let _ = tokio::task::spawn_blocking(move || store.kv_set(&key, &value)).await;
    }

    /// Writes the org's config and skills under `<data>/team/<org>/`, so
    /// the config layer and agents read them from disk (offline too).
    /// `None` removes them.
    pub(crate) async fn team_materialize(&self, org: &str, state: Option<&TeamState>) {
        let Some(dir) = org_dir(&self.0.deps.data_dir, org) else {
            return;
        };
        let _ = tokio::fs::remove_dir_all(dir.join("skills")).await;
        let Some(state) = state else {
            let _ = tokio::fs::remove_dir_all(&dir).await;
            return;
        };
        if let Err(e) = tokio::fs::create_dir_all(&dir).await {
            tracing::warn!(
                error.code = "team.cache",
                "couldn't write the team's files: {e}"
            );
            return;
        }
        let config = dir.join("config.yaml");
        match state
            .config_yaml
            .as_deref()
            .filter(|y| !y.trim().is_empty())
        {
            Some(yaml) => {
                let _ = tokio::fs::write(&config, yaml).await;
            }
            None => {
                let _ = tokio::fs::remove_file(&config).await;
            }
        }
        for skill in &state.skills {
            if !is_valid_skill_name(&skill.name) {
                continue;
            }
            let sdir = dir.join("skills").join(&skill.name);
            if tokio::fs::create_dir_all(&sdir).await.is_ok() {
                let _ = tokio::fs::write(
                    sdir.join("SKILL.md"),
                    skill_markdown(&skill.name, &skill.description, &skill.body),
                )
                .await;
            }
        }
    }

    /// The org whose config and skills apply: the active team org.
    pub(crate) fn team_active_org(&self) -> Option<String> {
        let v = self.team_view_now();
        (v.status == TeamStatus::Team).then_some(v.org_id).flatten()
    }

    /// `<data>/team/<org>/skills` of the active team org: org skills
    /// (`org:<name>`). `None` without one.
    pub(crate) fn team_org_skills_dir(&self) -> Option<PathBuf> {
        let org = self.team_active_org()?;
        org_dir(&self.0.deps.data_dir, &org).map(|d| d.join("skills"))
    }

    // ── sync ─────────────────────────────────────────────────────────────

    /// The poll loop: a sync now, then every `POLL`, or sooner when woken
    /// (focus, an account or org switch). Ends with the core.
    pub(crate) async fn team_run(&self) {
        if !self.0.deps.team.enabled() {
            return;
        }
        // The cached state applies from the start, before the network.
        if let Some(ctx) = self.team_ctx(false).await {
            let cached = self.team_cached(&ctx.org_id).await;
            self.team_set_view(view_of(&ctx, cached.as_ref(), false, None));
        }
        loop {
            if !self.account_hold().await {
                return;
            }
            let _ = self.team_sync().await;
            self.team_after_sync().await;
            tokio::select! {
                _ = self.0.shutdown.cancelled() => return,
                _ = self.0.team.wake.notified() => {}
                _ = tokio::time::sleep(POLL) => {}
            }
        }
    }

    /// Wakes the poll loop: the account or its org changed, or the window
    /// got focus.
    pub(crate) fn team_wake(&self) {
        self.0.team.wake.notify_one();
    }

    /// Asks the cloud now (focus, after an admin edit). The view, as the
    /// event also says.
    pub async fn team_refresh(&self) -> AppResult<TeamView> {
        self.team_sync().await?;
        let core = self.clone();
        tokio::spawn(async move { core.team_after_sync().await });
        Ok(self.team_view_now())
    }

    /// What runs after a sync: agent reviews assigned to this computer, and
    /// queued audit events.
    pub(crate) async fn team_after_sync(&self) {
        self.team_run_assigned_reviews().await;
        self.team_audit_flush().await;
    }

    /// One `GET /v1/team/state` for the active org.
    pub(crate) async fn team_sync(&self) -> AppResult<()> {
        let _one = self.0.team.sync_lock.lock().await;
        let Some(ctx) = self.team_ctx(true).await else {
            self.team_set_view(TeamView::off());
            return Ok(());
        };
        // Read when the view is built, not before the awaits below: a plan
        // refusal landing meanwhile (`team_create`) must not be overwritten
        // by a sync that started before it.
        let upgrade = || {
            self.0
                .team
                .upgrade_url
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone()
        };
        if ctx.personal {
            self.team_set_view(view_of(&ctx, None, false, upgrade()));
            return Ok(());
        }
        let cached = self.team_cached(&ctx.org_id).await;
        let etag = cached.as_ref().and_then(|c| c.etag.clone());
        let now = self.0.deps.clock.now();
        match self.0.deps.team.state(&ctx.auth, etag.as_deref()).await {
            Ok(TeamFetched::NotModified) => {
                let mut c = cached;
                if let Some(c) = c.as_mut() {
                    c.synced_at = now;
                    if ctx.org_name.is_some() {
                        c.org_name = ctx.org_name.clone();
                    }
                    self.team_write_cache(&ctx.org_id, Some(c)).await;
                }
                self.team_set_view(view_of(&ctx, c.as_ref(), false, upgrade()));
                Ok(())
            }
            Ok(TeamFetched::NoTeam) => {
                if cached.is_some() {
                    self.team_write_cache(&ctx.org_id, None).await;
                    self.team_materialize(&ctx.org_id, None).await;
                }
                self.team_set_view(view_of(&ctx, None, false, upgrade()));
                Ok(())
            }
            Ok(TeamFetched::State { state, etag }) => {
                let c = Cached {
                    state: *state,
                    etag,
                    org_name: ctx
                        .org_name
                        .clone()
                        .or_else(|| cached.and_then(|c| c.org_name)),
                    synced_at: now,
                };
                self.team_write_cache(&ctx.org_id, Some(&c)).await;
                self.team_materialize(&ctx.org_id, Some(&c.state)).await;
                // The org config changed what a merged config says.
                self.0
                    .review_config
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clear();
                self.team_set_view(view_of(&ctx, Some(&c), false, None));
                Ok(())
            }
            Err(e) => {
                // Offline, the cloud in trouble or refusing: what's cached
                // keeps applying. Never a sign-out.
                if matches!(e, TeamError::Network(_)) {
                    tracing::info!(error.code = e.code(), "team state not synced: {e}");
                } else {
                    tracing::warn!(error.code = e.code(), "team state not synced: {e}");
                }
                self.team_set_view(view_of(&ctx, cached.as_ref(), true, upgrade()));
                Err(team_err(e))
            }
        }
    }

    /// After an admin write that returned a new `rev`: sync, quietly.
    async fn team_resync(&self) -> AppResult<TeamView> {
        let _ = self.team_sync().await;
        Ok(self.team_view_now())
    }

    // ── the org ──────────────────────────────────────────────────────────

    /// Creates a team org (the caller is its owner) and switches the
    /// active account to it, as `account_switch_organization` does. A plan
    /// refusal keeps its upgrade link on the view.
    pub async fn team_create(&self, name: &str) -> AppResult<TeamView> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 100 {
            return Err(AppError::Invalid(
                "name the team (at most 100 characters)".into(),
            ));
        }
        let ctx = self.team_ctx_required().await?;
        let org = match self.0.deps.team.create_org(&ctx.auth, name).await {
            Ok(org) => org,
            Err(e) => {
                if let TeamError::PlanRequired { upgrade_url, .. } = &e {
                    *self
                        .0
                        .team
                        .upgrade_url
                        .lock()
                        .unwrap_or_else(|p| p.into_inner()) = upgrade_url.clone();
                    let mut v = self.team_view_now();
                    v.upgrade_url = upgrade_url.clone();
                    self.team_set_view(v);
                }
                return Err(team_err(e));
            }
        };
        tracing::info!("created a team organization");
        self.account_switch_organization(&org).await?;
        // Its name, for the header and "Set by <org>".
        let _ = self.account_organizations().await;
        self.team_resync().await
    }

    /// Leaves the active team org, then goes back to the personal one.
    pub async fn team_leave(&self) -> AppResult<TeamView> {
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .remove_member(&ctx.auth, &ctx.me)
            .await
            .map_err(team_err)?;
        tracing::info!("left a team organization");
        self.team_write_cache(&ctx.org_id, None).await;
        self.team_materialize(&ctx.org_id, None).await;
        let personal = self
            .account_organizations()
            .await
            .ok()
            .and_then(|orgs| orgs.into_iter().find(|o| o.personal));
        if let Some(p) = personal {
            self.account_switch_organization(&p.id).await?;
        }
        self.team_resync().await
    }

    pub async fn team_members(&self) -> AppResult<TeamMembers> {
        let ctx = self.team_ctx_required().await?;
        self.0.deps.team.members(&ctx.auth).await.map_err(team_err)
    }

    pub async fn team_invite(&self, req: TeamInviteRequest) -> AppResult<TeamInvite> {
        let email = req.email.trim();
        if !email.contains('@') || email.len() > 320 {
            return Err(AppError::Invalid(format!(
                "{email:?} isn't an email address"
            )));
        }
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .invite(&ctx.auth, email, req.role)
            .await
            .map_err(team_err)
    }

    pub async fn team_revoke_invite(&self, id: &str) -> AppResult<()> {
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .revoke_invite(&ctx.auth, id)
            .await
            .map_err(team_err)
    }

    pub async fn team_set_role(&self, req: TeamSetRoleRequest) -> AppResult<TeamMember> {
        let ctx = self.team_ctx_required().await?;
        let m = self
            .0
            .deps
            .team
            .set_role(&ctx.auth, &req.user_id, req.role)
            .await
            .map_err(team_err)?;
        // One's own role is in the state.
        if req.user_id == ctx.me {
            let _ = self.team_sync().await;
        }
        Ok(m)
    }

    pub async fn team_remove_member(&self, user_id: &str) -> AppResult<()> {
        let ctx = self.team_ctx_required().await?;
        if user_id == ctx.me {
            return self.team_leave().await.map(|_| ());
        }
        self.0
            .deps
            .team
            .remove_member(&ctx.auth, user_id)
            .await
            .map_err(team_err)
    }

    // ── shared state (admin) ─────────────────────────────────────────────

    pub async fn team_set_repos(&self, repos: Vec<String>) -> AppResult<TeamView> {
        let mut clean: Vec<String> = Vec::new();
        for r in repos {
            let r = r.trim().to_string();
            if r.is_empty() {
                continue;
            }
            if parse_repo(&r).is_none() {
                return Err(AppError::Invalid(format!(
                    "{r:?} isn't a repo: write it as github:owner/name"
                )));
            }
            if !clean.contains(&r) {
                clean.push(r);
            }
        }
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .set_repos(&ctx.auth, &clean)
            .await
            .map_err(team_err)?;
        self.team_resync().await
    }

    pub async fn team_assign(&self, req: TeamAssignRequest) -> AppResult<TeamView> {
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .assign(&ctx.auth, req.pr.trim(), req.assignee.as_ref())
            .await
            .map_err(team_err)?;
        let view = self.team_resync().await?;
        // An agent review assigned to this computer starts now.
        let core = self.clone();
        tokio::spawn(async move { core.team_run_assigned_reviews().await });
        Ok(view)
    }

    pub async fn team_put_skill(&self, req: TeamSkillRequest) -> AppResult<TeamView> {
        let name = req.name.trim();
        if !is_valid_skill_name(name) {
            return Err(AppError::Invalid(
                "a skill's name is 1–64 of a–z, 0–9 and -".into(),
            ));
        }
        if req.body.len() > MAX_SKILL_BYTES {
            return Err(AppError::Invalid("a skill is at most 32 KiB".into()));
        }
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .put_skill(&ctx.auth, name, req.description.trim(), &req.body)
            .await
            .map_err(team_err)?;
        self.team_resync().await
    }

    pub async fn team_delete_skill(&self, name: &str) -> AppResult<TeamView> {
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .delete_skill(&ctx.auth, name.trim())
            .await
            .map_err(team_err)?;
        self.team_resync().await
    }

    /// The org config read with the app's own parser: what an admin sees
    /// before saving.
    pub async fn team_check_config(&self, yaml: &str) -> AppResult<TeamConfigCheck> {
        Ok(check_org_config(yaml))
    }

    /// Saves the org config (`None` or blank clears it). Refused while
    /// the YAML doesn't parse; warnings don't block.
    pub async fn team_set_config(&self, yaml: Option<String>) -> AppResult<TeamView> {
        let yaml = yaml.filter(|y| !y.trim().is_empty());
        if let Some(y) = &yaml {
            let parsed = config::merge(&[org_layer_text(y)]);
            if let Some(e) = parsed.files.first().and_then(|f| f.error.clone()) {
                return Err(AppError::Invalid(format!(
                    "the config isn't valid, nothing was saved: {e}"
                )));
            }
        }
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .put_config(&ctx.auth, yaml.as_deref())
            .await
            .map_err(team_err)?;
        self.team_resync().await
    }

    pub async fn team_set_policy(&self, policy: TeamPolicy) -> AppResult<TeamView> {
        crate::usecases::team_policy::validate(&policy).map_err(AppError::Invalid)?;
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .put_policy(&ctx.auth, &policy)
            .await
            .map_err(team_err)?;
        self.team_resync().await
    }

    // ── audit (read) ─────────────────────────────────────────────────────

    pub async fn team_audit(&self, query: AuditQuery) -> AppResult<AuditPage> {
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .audit(&ctx.auth, &query)
            .await
            .map_err(team_err)
    }

    /// Every matching row as a CSV or JSON file's bytes.
    pub async fn team_audit_export(
        &self,
        query: AuditQuery,
        format: AuditFormat,
    ) -> AppResult<Vec<u8>> {
        let ctx = self.team_ctx_required().await?;
        self.0
            .deps
            .team
            .audit_export(&ctx.auth, &query, format)
            .await
            .map_err(team_err)
    }

    // ── the shared inbox ─────────────────────────────────────────────────

    /// The open PRs of the team's repos, read with this member's own host
    /// token, as the inbox reads; a repo it can't read says "no access".
    pub async fn team_inbox(&self) -> AppResult<Vec<TeamRepoPrs>> {
        let Some((state, _)) = self.team_active_state() else {
            return Ok(Vec::new());
        };
        let mut out = Vec::with_capacity(state.repos.len());
        for repo in &state.repos {
            let Some(r) = parse_repo(repo) else {
                out.push(TeamRepoPrs {
                    repo: repo.clone(),
                    access: TeamRepoAccess::Error,
                    prs: Vec::new(),
                    error: Some("not a repo Theodore can read".into()),
                });
                continue;
            };
            let query = format!("is:pr is:open repo:{} sort:updated-desc", r.slug());
            let found = self
                .0
                .deps
                .host
                .search_checked(Some(&r), &InboxSection::Query(query))
                .await;
            out.push(match found {
                Ok(s) => TeamRepoPrs {
                    repo: repo.clone(),
                    access: TeamRepoAccess::Ok,
                    prs: s.prs,
                    error: None,
                },
                Err(HostError::NotFound(_)) | Err(HostError::Auth) => TeamRepoPrs {
                    repo: repo.clone(),
                    access: TeamRepoAccess::NoAccess,
                    prs: Vec::new(),
                    error: None,
                },
                Err(e) => TeamRepoPrs {
                    repo: repo.clone(),
                    access: TeamRepoAccess::Error,
                    prs: Vec::new(),
                    error: Some(e.to_string()),
                },
            });
        }
        Ok(out)
    }
}

/// The org's config text as a layer, for checking it alone.
pub(crate) fn org_layer_text(yaml: &str) -> config::LayerText {
    config::LayerText {
        layer: theodore_contract::ConfigLayer::Org,
        path: PathBuf::from("org config"),
        legacy: false,
        text: Some(yaml.to_string()),
    }
}

/// Pure: `team_check_config`.
pub(crate) fn check_org_config(yaml: &str) -> TeamConfigCheck {
    if yaml.trim().is_empty() {
        return TeamConfigCheck {
            warnings: Vec::new(),
            commands: Vec::new(),
        };
    }
    let merged = config::merge(&[org_layer_text(yaml)]);
    let mut warnings = Vec::new();
    for f in &merged.files {
        if let Some(e) = &f.error {
            warnings.push(format!("not valid YAML: {e}"));
        }
    }
    for (_, key) in &merged.unknown {
        warnings.push(format!("unknown key {key}"));
    }
    for (_, key) in &merged.ignored {
        warnings.push(format!("{key} can't be set by an org: ignored"));
    }
    for (section, e) in &merged.errors {
        warnings.push(format!("{section}: {e} (the section is skipped)"));
    }
    let commands = merged
        .entries()
        .into_iter()
        .filter(|e| config::trust::is_gated(&e.key))
        .map(|e| e.key)
        .collect();
    TeamConfigCheck { warnings, commands }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repos_parse_from_the_wire_form() {
        let r = parse_repo("github:acme/web").unwrap();
        assert_eq!(
            (r.host, r.owner.as_str(), r.name.as_str()),
            (HostKind::Github, "acme", "web")
        );
        let g = parse_repo("gitlab:group/sub/proj").unwrap();
        assert_eq!(g.owner, "group/sub");
        for bad in [
            "acme/web",
            "github:web",
            "svn:a/b",
            "github:a/b#1",
            "github:/b",
        ] {
            assert!(parse_repo(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn skill_names_follow_the_contract() {
        assert!(is_valid_skill_name("lint-rules-2"));
        for bad in ["", "Lint", "a_b", "a/b", "..", &"x".repeat(65)] {
            assert!(!is_valid_skill_name(bad), "{bad}");
        }
    }

    #[test]
    fn a_skill_gets_front_matter_unless_it_has_its_own() {
        let md = skill_markdown("lint", "Our \"rules\"", "Do X.");
        assert!(md.starts_with("---\nname: org:lint\ndescription: \"Our \\\"rules\\\"\"\n---\n"));
        assert!(md.ends_with("Do X."));
        let own = "---\nname: x\n---\nbody";
        assert_eq!(skill_markdown("lint", "d", own), own);
    }

    #[test]
    fn org_dirs_never_leave_the_data_dir() {
        let d = Path::new("/data");
        assert_eq!(
            org_dir(d, "org_01ABC").unwrap(),
            Path::new("/data/team/org_01ABC")
        );
        for bad in ["", "..", "a/b", "org 1"] {
            assert!(org_dir(d, bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn the_org_config_check_lists_warnings_and_gated_commands() {
        let c = check_org_config(
            "spaces: {setup: make, ports: 1}\nfoo: 1\ncode_intel: {lsp: {review: true}}",
        );
        assert_eq!(c.commands, ["spaces.setup"]);
        assert!(
            c.warnings.iter().any(|w| w == "unknown key foo"),
            "{:?}",
            c.warnings
        );
        assert!(
            c.warnings
                .iter()
                .any(|w| w.contains("code_intel.lsp.review")),
            "{:?}",
            c.warnings
        );
        let bad = check_org_config("spaces: [");
        assert!(
            bad.warnings[0].starts_with("not valid YAML"),
            "{:?}",
            bad.warnings
        );
        assert_eq!(check_org_config("  ").warnings.len(), 0);
    }
}
