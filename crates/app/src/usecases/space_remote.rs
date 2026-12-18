//! Sub-spaces on other devices (docs/spaces.md "Sub-spaces on other
//! devices", docs/fleet.md "Sub-spaces on another device"): `space_start`
//! with a `device` starts a real sub-space on another of the user's
//! computers, forked from this space's state, listed under it, steered
//! with the `space_*` tools and merged back like a local one.
//!
//! ```text
//! origin (parent P)                                   host (device D)
//! space_start {device, goal}
//!   S = snapshot of P's worktree (HEAD + edits)
//!   bundle S ^<base> ─▶ blob ─▶ start_space{attachments:[bundle]} ─▶ import bundle into
//!   stub row rs_…: remote, parent P, base_sha = S                    refs/theodore/fork/rs_…
//!   kv space.fork:rs_… {parent, from: S, project}                    worktree on S, base_sha = S
//!   ◀── mirrored rows (status, chat, head_sha) ─────────────────────  its turns
//! space_wait / read / send / stop ─▶ the row, fleet send / stop
//! space_merge ─▶ read_file{@git-bundle/<from>} ─▶ bundle from..head ─▶ import,
//!   space_apply(from, to) into P's worktree ─▶ kv merged {head}
//! space_archive ─▶ stop if running, archive_space op, row forgotten
//! ```

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use theodore_contract::{
    FleetSendRequest, ShipKind, Space, SpaceMode, SpaceParent, SpaceRemote, SpaceShipped,
    SpaceStatus, models,
};
use theodore_domain::Sha;
use theodore_fleet_protocol::{
    BUNDLE_PATH_PREFIX, FORK_BUNDLE_NAME, FORK_MIN_APP_VERSION, ReadFileResult, RemoteOp,
    app_version_at_least, blob::MAX_ATTACHMENT_BYTES,
};
use theodore_ports::{LocalSpaceItem, LocalSpaceMerge, NewAction, SpaceToolError, SyncActionCode};

use crate::core::Core;
use crate::error::AppError;
use crate::usecases::fleet_host::Refusal;
use crate::usecases::fleet_origin::{
    FleetFail, REPLY_WAIT, RemotePick, agent_error, new_remote_space_id,
};
use crate::usecases::space_children::{lower, mode_word, parse_mode, rank, refuse};

/// How long a forked start waits for the host's yes: it fetches and
/// imports the bundle first.
const FORK_START_WAIT: Duration = Duration::from_secs(90);
/// How long a merge waits for the host to bundle the child's work.
const BUNDLE_WAIT: Duration = Duration::from_secs(90);

fn fork_key(rs: &str) -> String {
    format!("space.fork:{rs}")
}

/// What the origin keeps of a sub-space it started on another device, by
/// its fleet id (kv `space.fork:<rs_>`): the parent that started it, the
/// state it forked from, and what was merged back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RemoteChild {
    /// The local space whose agent started it.
    pub parent: String,
    pub depth: u32,
    /// The parent's snapshot it forked from: its `base_sha` there.
    pub from: String,
    /// The parent's project here (the child's is the host's id).
    pub project: String,
    pub device: String,
    /// The last merge back: the child's head then.
    #[serde(default)]
    pub merged: Option<RemoteMerged>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RemoteMerged {
    pub head: String,
    pub at: i64,
}

/// What `space_start {device}` asks for, checked by the caller.
pub(crate) struct RemoteStart {
    pub goal: String,
    pub project: Option<String>,
    pub mode: SpaceMode,
    pub agent: Option<theodore_domain::AgentId>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub depth: u32,
}

fn unavailable(e: impl std::fmt::Display) -> SpaceToolError {
    refuse("device", e)
}

impl Core {
    pub(crate) async fn remote_child(&self, rs: &str) -> Option<RemoteChild> {
        let store = self.0.deps.store.clone();
        let key = fork_key(rs);
        let v = tokio::task::spawn_blocking(move || store.kv_get(&key))
            .await
            .ok()?
            .ok()??;
        serde_json::from_value(v).ok()
    }

    pub(crate) async fn put_remote_child(&self, rs: &str, rec: &RemoteChild) {
        let store = self.0.deps.store.clone();
        let key = fork_key(rs);
        let Ok(value) = serde_json::to_value(rec) else {
            return;
        };
        match tokio::task::spawn_blocking(move || store.kv_set(&key, &value)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                tracing::warn!(error.code = e.code(), error = %e, "couldn't keep a remote sub-space's fork record")
            }
            Err(e) => {
                tracing::warn!(error.code = "app.internal", error = %e, "couldn't keep a remote sub-space's fork record")
            }
        }
    }

    pub(crate) async fn forget_remote_child(&self, rs: &str) {
        let store = self.0.deps.store.clone();
        let key = fork_key(rs);
        let _ =
            tokio::task::spawn_blocking(move || store.kv_set(&key, &serde_json::Value::Null)).await;
    }

    /// What a followed space's row gets here on top of its host's: its
    /// parent (the local space that started it, so it is listed under it)
    /// and the merge back, if any. Called as the host's row lands.
    pub(crate) async fn remote_child_overlay(&self, row: &mut Space) {
        let started_by = self
            .fleet()
            .outbound
            .get(&row.id)
            .map(|o| (o.started_by.clone(), o.view.depth));
        match self.remote_child(&row.id).await {
            Some(rec) => {
                row.parent = Some(SpaceParent {
                    space: rec.parent.clone(),
                    depth: rec.depth,
                });
                // The fork point stays the diff base whatever the host says.
                row.base_sha = Sha::new(rec.from.clone());
                if let Some(m) = &rec.merged {
                    row.shipped = Some(SpaceShipped {
                        how: ShipKind::MergedIntoParent,
                        branch: String::new(),
                        sha: Sha::new(m.head.clone()),
                        head: Sha::new(m.head.clone()),
                        pushes: 1,
                        at: m.at,
                    });
                    row.done_at = Some(m.at);
                }
            }
            None => {
                // A fleet space an agent started (`fleet_start_space`): its
                // parent is the space whose agent did.
                if let Some((Some(by), depth)) = started_by {
                    row.parent = Some(SpaceParent {
                        space: by,
                        depth: depth.max(1),
                    });
                }
            }
        }
    }

    /// `rs` as an agent lists it: its row if it has one, else (before the
    /// host's first row) what the start knows.
    pub(crate) async fn remote_item(
        &self,
        rs: &str,
        caller: &Space,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let row = self
            .space_row_any(rs)
            .await
            .map_err(|_| refuse("unknown", format!("no space {rs} here")))?;
        Ok(crate::usecases::space_children::item(&row, Some(caller)))
    }

    /// `space_start {device}`: the new sub-space's fleet id, its stub row
    /// kept here until the host's own rows replace it.
    pub(crate) async fn sub_space_start_remote(
        &self,
        me: &Space,
        device: &str,
        req: RemoteStart,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        if !self.fleet_tools_available() {
            return Err(unavailable("the fleet isn't connected"));
        }
        // The host's project: the one named, else this space's own (by id,
        // else by name).
        let local_name = self
            .project_row(&me.project)
            .await
            .ok()
            .flatten()
            .map(|p| p.repo.slug());
        let by_name = local_name.as_deref().and_then(|s| s.rsplit('/').next());
        let wanted = req.project.clone().unwrap_or_else(|| me.project.clone());
        let target = match self.fleet_tool_target(&me.id, device, &wanted, None).await {
            Ok(t) => t,
            Err(e) if req.project.is_none() => {
                // This space's project id isn't the host's: by name.
                self.fleet_tool_target(&me.id, device, "", by_name)
                    .await
                    .map_err(|_| e)?
            }
            Err(e) => return Err(e),
        };
        if target.children >= theodore_fleet_protocol::MAX_CHILDREN as usize {
            return Err(unavailable(format!(
                "a space starts at most {} others on other devices",
                theodore_fleet_protocol::MAX_CHILDREN
            )));
        }
        if !app_version_at_least(&target.app_version, FORK_MIN_APP_VERSION) {
            return Err(unavailable(format!(
                "{} runs Theodore {}: forking from this space's state needs {FORK_MIN_APP_VERSION} \
                 or newer there",
                target.name, target.app_version
            )));
        }
        let project = self
            .project_row(&me.project)
            .await
            .map_err(|e| unavailable(e.user_message()))?
            .ok_or_else(|| unavailable("this space's project is gone"))?;
        let git = &self.0.deps.git;
        let repo = self
            .ensure_project_cache(&project)
            .await
            .map_err(|e| unavailable(e.user_message()))?;
        // The parent's state, HEAD and uncommitted edits: one commit.
        let fork = git
            .space_snapshot(Path::new(&me.worktree))
            .await
            .map_err(|e| unavailable(format!("couldn't snapshot this space: {e}")))?;
        // What the host surely has: the project's base as this computer
        // last saw it (its own fetch brings the rest).
        let base = git
            .resolve_ref(&repo, &me.base)
            .await
            .unwrap_or_else(|_| me.base_sha.clone());
        let rs = new_remote_space_id();
        let bundle = git
            .bundle_create(&repo, &format!("refs/theodore/fork/{rs}"), &fork, &[base])
            .await
            .map_err(|e| unavailable(format!("couldn't bundle this space's state: {e}")))?;
        let blob = self
            .fleet_upload(&target.public_key, FORK_BUNDLE_NAME, bundle)
            .await
            .map_err(|(_, why)| unavailable(why))?;
        let blob_id = blob.blob_id.clone();
        let (agent, model, effort) = match req.agent {
            Some(a) => (Some(a), req.model.clone(), req.effort.clone()),
            None => {
                let (a, m, e) = crate::usecases::fleet_agents::inherited_pick(
                    &target.offered,
                    me.agent,
                    me.model.as_deref(),
                    me.effort.as_deref(),
                );
                (a, req.model.clone().or(m), req.effort.clone().or(e))
            }
        };
        let parent_id = self.fleet_parent_id(&me.id).await;
        let started = self
            .fleet_start_remote(
                &target.device_id,
                &target.project_id,
                &req.goal,
                req.mode,
                RemotePick {
                    agent,
                    model,
                    effort,
                    machine: None,
                    files: vec![blob],
                    id: Some(rs.clone()),
                },
                Some(parent_id),
                req.depth,
                Some(me.id.clone()),
            )
            .await;
        let (view, rx) = match started {
            Ok(v) => v,
            Err(e) => {
                self.drop_fork_blob(&blob_id).await;
                return Err(unavailable(e.user_message()));
            }
        };
        let answer = Self::fleet_await(rx, FORK_START_WAIT).await;
        if let Err(FleetFail::Refused(a)) = &answer {
            self.drop_fork_blob(&blob_id).await;
            return Err(unavailable(agent_error(a).unwrap_or_default()));
        }
        let rec = RemoteChild {
            parent: me.id.clone(),
            depth: req.depth,
            from: fork.as_str().to_string(),
            project: me.project.clone(),
            device: target.device_id.clone(),
            merged: None,
        };
        self.put_remote_child(&rs, &rec).await;
        self.write_remote_stub(&view, me, &rec, &req.goal, &project.id)
            .await
            .map_err(|e| unavailable(e.user_message()))?;
        tracing::info!(space = %rs, parent = %me.id, device = %target.device_id, "started a sub-space on another device");
        self.remote_item(&rs, me).await
    }

    /// The fork's blob once the start failed: nobody will read it.
    async fn drop_fork_blob(&self, blob_id: &str) {
        self.fleet_drop_blobs(&[blob_id.to_string()]).await;
    }

    /// The row of a remote sub-space before its host's first one: where it
    /// runs, who started it, what it is for.
    async fn write_remote_stub(
        &self,
        view: &theodore_contract::FleetRemoteSpace,
        me: &Space,
        rec: &RemoteChild,
        goal: &str,
        _project: &str,
    ) -> Result<(), AppError> {
        // A mirror row that already landed (its host was quick) stays.
        if self.space_row_any(&view.space).await.is_ok() {
            return Ok(());
        }
        let now = self.0.deps.clock.now();
        let mut row = Space {
            id: view.space.clone(),
            project: view.space.clone(),
            name: if view.name.is_empty() {
                view.space.clone()
            } else {
                view.name.clone()
            },
            goal: goal.trim().to_string(),
            branch: view.branch.clone(),
            base: me.base.clone(),
            base_sha: Sha::new(rec.from.clone()),
            head_sha: Sha::new(rec.from.clone()),
            worktree: String::new(),
            status: SpaceStatus::Running,
            agent: me.agent,
            model: me.model.clone(),
            effort: me.effort.clone(),
            mode: view.mode,
            review_pr: None,
            pr: None,
            turns: 0,
            run: None,
            error: None,
            shipped: None,
            done_at: None,
            turn_log: Vec::new(),
            background_tasks: Vec::new(),
            ports: Vec::new(),
            setup: None,
            process: None,
            commands_denied: false,
            agent_session: None,
            sent_feedback: Vec::new(),
            git: None,
            context: None,
            parent: None,
            account: me.account.clone(),
            created_at: now,
            updated_at: now,
            attention_at: None,
            title: None,
            blank: false,
            paused: None,
            restart_pause: None,
            handoff_summary: None,
            progress: None,
            updating: None,
            rounds: Vec::new(),
            continue_note: None,
            fork_sha: None,
            issue: None,
            pinned: false,
            build_mode: None,
            question: None,
            mirror: None,
            worktree_head: None,
            remote: Some(SpaceRemote {
                space: view.space.clone(),
                host_device: view.host_device.clone(),
                host_name: view.host_name.clone(),
                project_name: view.project_name.clone(),
                started_here: true,
            }),
            pr_url: None,
            source: None,
        };
        self.remote_child_overlay(&mut row).await;
        let data = serde_json::to_value(&row).map_err(|e| AppError::Invalid(e.to_string()))?;
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: row.id.clone(),
            action: SyncActionCode::I,
            data: Some(data),
        }])
        .await?;
        Ok(())
    }

    /// The child's work since `from`, from its host: `read_file` of the
    /// bundle pseudo-path, opened, imported here. The child's tip.
    pub(crate) async fn remote_child_bundle(
        &self,
        child: &Space,
        rec: &RemoteChild,
        from: &str,
        repo: &Path,
    ) -> Result<Sha, SpaceToolError> {
        let remote = child
            .remote
            .as_ref()
            .ok_or_else(|| refuse("remote", "not a space on another device"))?;
        let rx = self
            .fleet_request(
                &rec.device,
                RemoteOp::ReadFile {
                    space: remote.space.clone(),
                    path: format!("{BUNDLE_PATH_PREFIX}{from}"),
                    max_bytes: MAX_ATTACHMENT_BYTES,
                },
                false,
            )
            .await
            .map_err(|e| unavailable(e.user_message()))?;
        let value = Self::fleet_await(rx, BUNDLE_WAIT)
            .await
            .map_err(|e| unavailable(e.for_agent().user_message()))?;
        let blob = serde_json::from_value::<ReadFileResult>(value)
            .map_err(|_| unavailable("the host's answer isn't a bundle"))?
            .blob;
        let bytes = self
            .fleet_fetch_blob(&blob)
            .await
            .map_err(|(_, why)| unavailable(why))?;
        self.drop_fork_blob(&blob.blob_id).await;
        self.0
            .deps
            .git
            .bundle_import(
                repo,
                &bytes,
                &format!("refs/theodore/fleet/{}", remote.space),
            )
            .await
            .map_err(|e| unavailable(format!("couldn't take the sub-space's work in: {e}")))
    }

    /// The host side of `read_file {@git-bundle/<from>}`: `space`'s work
    /// since `from` as a bundle, sealed for the origin's key.
    pub(crate) async fn fleet_read_bundle(
        &self,
        space: &Space,
        origin_key: &str,
        from: &str,
    ) -> Result<serde_json::Value, Refusal> {
        use theodore_fleet_protocol::codes;
        let from_ok = (7..=64).contains(&from.len()) && from.bytes().all(|b| b.is_ascii_hexdigit());
        if !from_ok {
            return Err((codes::INVALID, "not a commit id".into()));
        }
        let project = self
            .project_row(&space.project)
            .await
            .ok()
            .flatten()
            .ok_or((
                codes::UNKNOWN_PROJECT,
                "no such project on this device".into(),
            ))?;
        let repo = self
            .ensure_project_cache(&project)
            .await
            .map_err(|e| (codes::INTERNAL, e.user_message()))?;
        let bytes = self
            .0
            .deps
            .git
            .bundle_create(
                &repo,
                &format!("refs/theodore/bundle/{}", space.id),
                &space.head_sha,
                &[Sha::new(from.to_ascii_lowercase())],
            )
            .await
            .map_err(|e| {
                (
                    codes::INVALID,
                    format!("couldn't bundle this space's work: {e}"),
                )
            })?;
        let blob = self
            .fleet_upload(origin_key, "theodore-work.bundle", bytes)
            .await?;
        serde_json::to_value(ReadFileResult { blob }).map_err(|e| (codes::INTERNAL, e.to_string()))
    }

    /// The host side of a forked start: the bundle taken in, the ref it
    /// carries under `refs/theodore/fork/<rs_>`. The state's commit.
    pub(crate) async fn fleet_import_fork(
        &self,
        project_id: &str,
        remote: &str,
        bytes: &[u8],
    ) -> Result<Sha, Refusal> {
        use theodore_fleet_protocol::codes;
        let project = self.project_row(project_id).await.ok().flatten().ok_or((
            codes::UNKNOWN_PROJECT,
            "no such project on this device".into(),
        ))?;
        let repo = self
            .ensure_project_cache(&project)
            .await
            .map_err(|e| (codes::INTERNAL, e.user_message()))?;
        self.0
            .deps
            .git
            .bundle_import(&repo, bytes, &format!("refs/theodore/fork/{remote}"))
            .await
            .map_err(|e| {
                (
                    codes::INVALID,
                    format!("couldn't take the parent's state in: {e}"),
                )
            })
    }

    /// `space_archive` of a remote sub-space: the host archives it (its
    /// edits checkpointed, its worktree removed), this device forgets its
    /// copy. The host must have it settled (`fleet.busy`).
    pub(crate) async fn remote_child_archive(&self, rs: &str) -> Result<(), SpaceToolError> {
        let host = self
            .fleet_host_of(rs)
            .map_err(|e| unavailable(e.user_message()))?;
        let rx = self
            .fleet_request(
                &host,
                RemoteOp::ArchiveSpace {
                    space: rs.to_string(),
                },
                false,
            )
            .await
            .map_err(|e| unavailable(e.user_message()))?;
        Self::fleet_await(rx, REPLY_WAIT)
            .await
            .map_err(|e| unavailable(e.for_agent().user_message()))?;
        self.fleet_forget_followed(rs)
            .await
            .map_err(|e| unavailable(e.user_message()))?;
        self.forget_remote_child(rs).await;
        Ok(())
    }

    /// `target`, when it is a sub-space of `me` running on another device
    /// (its mirror row here).
    pub(crate) async fn own_remote_child(&self, me: &Space, target: &str) -> Option<Space> {
        let row = self.space_row_any(target).await.ok()?;
        (row.remote.is_some() && row.parent.as_ref().is_some_and(|p| p.space == me.id))
            .then_some(row)
    }

    /// `space_send` to a remote sub-space: its next turn, on its host, in
    /// at most this turn's mode and its own.
    pub(crate) async fn remote_child_send(
        &self,
        me: &Space,
        turn: SpaceMode,
        child: Space,
        message: &str,
        mode: Option<&str>,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        if message.trim().is_empty() {
            return Err(refuse("invalid", "the message is empty"));
        }
        let cap = lower(turn, child.mode);
        let asked = mode.map(parse_mode).transpose()?;
        if let Some(m) = asked
            && rank(m) > rank(cap)
        {
            return Err(refuse(
                "mode",
                format!(
                    "{} is above {} for this space (this turn's mode and its own)",
                    mode_word(m),
                    mode_word(cap)
                ),
            ));
        }
        self.fleet_send_req(FleetSendRequest {
            space: child.id.clone(),
            text: message.trim().to_string(),
            mode: Some(asked.unwrap_or(cap)),
            agent: None,
            model: None,
            effort: None,
            client_id: None,
        })
        .await
        .map_err(|e| unavailable(e.for_agent().user_message()))?;
        self.remote_item(&child.id, me).await
    }

    /// `space_archive` of a remote sub-space: settled, its work merged
    /// here (or `force`), then its host archives it and this device
    /// forgets its copy.
    pub(crate) async fn remote_child_archive_checked(
        &self,
        me: &Space,
        child: &Space,
        force: bool,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let target = child.id.as_str();
        if child.status == SpaceStatus::Running || child.run.is_some() {
            return Err(refuse(
                "running",
                format!("{target} is still running; space_stop it first, then archive it"),
            ));
        }
        let rec = self.remote_child(target).await;
        let since = rec.as_ref().and_then(|r| r.merged.as_ref());
        let from = since.map_or_else(|| child.base_sha.as_str().to_string(), |m| m.head.clone());
        if !force && from != child.head_sha.as_str() && child.pr.is_none() {
            return Err(refuse(
                "unmerged",
                format!(
                    "{target} has checkpoints {}, neither merged into this space nor shipped: \
                     space_merge it first, or pass force: true to archive it anyway (its branch \
                     keeps them on {})",
                    if since.is_some() {
                        "since the last merge"
                    } else {
                        "since it started"
                    },
                    child
                        .remote
                        .as_ref()
                        .map_or("its device", |r| r.host_name.as_str())
                ),
            ));
        }
        self.remote_child_archive(target).await?;
        tracing::info!(space = %target, parent = %me.id, force, "a space archived a sub-space on another device");
        let mut gone = child.clone();
        gone.status = SpaceStatus::Archived;
        Ok(crate::usecases::space_children::item(&gone, Some(me)))
    }

    /// `space_merge` of a remote sub-space: its work since the fork (or
    /// the last merge) comes as a bundle from its host and is applied to
    /// this worktree, three-way, like a local one's.
    pub(crate) async fn merge_remote_child_into(
        &self,
        me: &Space,
        child: &Space,
        viewer: Option<&Space>,
    ) -> Result<LocalSpaceMerge, SpaceToolError> {
        let target = child.id.as_str();
        let rec = self
            .remote_child(target)
            .await
            .filter(|r| r.parent == me.id)
            .ok_or_else(|| {
                refuse(
                    "not_child",
                    format!("{target} wasn't started by this space"),
                )
            })?;
        if child.status == SpaceStatus::Running || child.run.is_some() {
            return Err(refuse(
                "running",
                format!("{target} is still running; space_wait for it, then merge"),
            ));
        }
        if rec.project != me.project {
            return Err(refuse(
                "project",
                format!("{target} works on another repository: it can't merge here"),
            ));
        }
        if child.pr.is_some() {
            return Err(refuse(
                "shipped",
                format!("{target} was already shipped on its own (a PR)"),
            ));
        }
        let from = rec
            .merged
            .as_ref()
            .map_or_else(|| rec.from.clone(), |m| m.head.clone());
        if child.head_sha.as_str() == from {
            return Err(refuse(
                "nothing_new",
                match rec.merged {
                    Some(_) => format!("nothing new in {target} since the last merge"),
                    None => format!("{target} has no changes to merge"),
                },
            ));
        }
        let project = self
            .project_row(&me.project)
            .await
            .map_err(|e| unavailable(e.user_message()))?
            .ok_or_else(|| unavailable("this space's project is gone"))?;
        let repo = self
            .ensure_project_cache(&project)
            .await
            .map_err(|e| unavailable(e.user_message()))?;
        let to = self.remote_child_bundle(child, &rec, &from, &repo).await?;
        let from = Sha::new(from);
        if to == from {
            return Err(refuse(
                "nothing_new",
                format!("{target} has no changes to merge"),
            ));
        }
        let theirs = format!("sub-space {}", child.name);
        let applied = self
            .0
            .deps
            .git
            .space_apply(Path::new(&me.worktree), &from, &to, "this space", &theirs)
            .await
            .map_err(|e| match e {
                theodore_ports::GitError::Busy(busy) => refuse(
                    "busy",
                    format!("{busy} in this space's worktree; finish or abort it first"),
                ),
                e => refuse("failed", AppError::from(e).user_message()),
            })?;
        let now = self.0.deps.clock.now();
        let mut rec = rec;
        rec.merged = Some(RemoteMerged {
            head: to.as_str().to_string(),
            at: now,
        });
        self.put_remote_child(target, &rec).await;
        let shipped = SpaceShipped {
            how: ShipKind::MergedIntoParent,
            branch: me.branch.clone(),
            sha: to.clone(),
            head: to.clone(),
            pushes: 1,
            at: now,
        };
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: child.id.clone(),
            action: SyncActionCode::C,
            data: Some(serde_json::json!({ "shipped": shipped, "done_at": now })),
        }])
        .await
        .map_err(|e| refuse("failed", AppError::from(e).user_message()))?;
        tracing::info!(
            space = %child.id,
            parent = %me.id,
            files = applied.files.len(),
            conflicts = applied.conflicts.len(),
            "merged a sub-space from another device into its parent"
        );
        let row = self
            .space_row_any(target)
            .await
            .map_err(|e| refuse("failed", e.user_message()))?;
        Ok(crate::usecases::space_children::merge_report(
            &row, viewer, target, &theirs, from, to, applied,
        ))
    }
}
