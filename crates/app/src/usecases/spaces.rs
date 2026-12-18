//! Spaces (docs/spaces.md): the stage before a pull request. A space is a
//! detached worktree of a project's cache with its checkpoints on
//! `refs/theodore/spaces/<id>`; each chat message runs one agent turn in
//! it, the turn ends in a checkpoint (a snapshot of the worktree,
//! `space_checkpoints`), and the branch review of
//! `base...checkpoint` (the `open_branch` plumbing) is the live diff and the
//! grouped Review.

use std::path::{Path, PathBuf};

use theodore_contract::{
    ChatMessage, CreateSpaceRequest, Ephemeral, FromSpace, OpenPrResponse, Project,
    SetSpaceSettingsRequest, Space, SpaceMode, SpaceReviewRequest, SpaceSendRequest, SpaceStatus,
    SpaceTurn, ToastLevel, models,
};
use theodore_domain::{AgentId, Author, PrId, PrRef, Sha};
use theodore_ports::{
    AgentAttachment, AgentEvent, AgentMode, AgentRequest, DEFAULT_ACCOUNT, NewAction,
    SPACE_REF_PREFIX, SyncActionCode, space_ref,
};
use tokio_util::sync::CancellationToken;

use crate::core::{Core, RunHandle};
use crate::deps::CodeTools;
use crate::error::{AppError, AppResult};
use crate::usecases::attachments::{agent_attachments, with_attachments};
use crate::usecases::live::LiveRun;
use crate::usecases::projects::stable_hash_u32;
use crate::usecases::skills::{expand_skill, space_skill_content};
use crate::usecases::space_hosted_turn::{HostedTurn, lower_mode};
use crate::usecases::space_queue::TurnEnd;
use crate::usecases::space_tasks::{CliKey, KillOnDrop, LiveCli, NOTE_ARCHIVE};
use crate::usecases::tool_payloads::ToolPayloads;
use crate::usecases::turn_steps::TurnSteps;

/// The `chat_message.pr` key a space's transcript is stored under.
pub fn space_chat_key(space: &str) -> PrId {
    PrId(format!("space:{space}"))
}

/// Messages of history replayed into a turn that starts a new agent session
/// (docs/spaces.md §5 "One session per space").
pub(crate) const HISTORY_MESSAGES: usize = 12;
/// Per replayed message.
const HISTORY_CHARS: usize = 2_000;

/// Told about a new space once its row exists, before its goal is sent.
pub(crate) type OnSpaceCreated = Box<dyn FnOnce(&Space) + Send>;

/// What only Theodore sets on a new space, never the New space dialog:
/// on its row before its first turn starts.
#[derive(Debug, Default)]
pub(crate) struct NewSpaceExtras {
    /// Another space's agent started it (docs/spaces.md "Sub-spaces").
    pub parent: Option<theodore_contract::SpaceParent>,
    /// Automation started it (docs/spaces.md "Started by automation").
    pub source: Option<theodore_contract::SpaceSource>,
    /// The host issue its PR closes, when nothing in `start_from` says.
    pub issue: Option<u64>,
    /// The parent's state the worktree starts from instead of the base: a
    /// snapshot commit (docs/spaces.md "Sub-spaces fork from the parent's
    /// state"). It is also the space's `base_sha`, so its diff, and what a
    /// merge brings back, are its own work only.
    pub fork: Option<Sha>,
}

/// A sender's message id (`SpaceSendRequest::client_id`) as kept: at most
/// 64 of `[A-Za-z0-9_.:-]`, else none (it comes from another device).
pub(crate) fn clean_client_id(id: Option<&str>) -> Option<String> {
    id.filter(|s| {
        !s.is_empty()
            && s.len() <= 64
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
    })
    .map(str::to_string)
}

impl Core {
    pub async fn create_space(&self, req: CreateSpaceRequest) -> AppResult<Space> {
        self.create_space_then(req, None).await
    }

    /// `create_space`; `created` hears of the space before its first turn
    /// starts (a fleet start marks it hosted, so that turn's tools know).
    pub(crate) async fn create_space_then(
        &self,
        req: CreateSpaceRequest,
        created: Option<OnSpaceCreated>,
    ) -> AppResult<Space> {
        self.create_space_with(req, created, NewSpaceExtras::default())
            .await
    }

    /// `create_space_then`, with what only Theodore sets (`extras`: the
    /// space that started it, automation's source), set before its first
    /// turn.
    pub(crate) async fn create_space_with(
        &self,
        mut req: CreateSpaceRequest,
        created: Option<OnSpaceCreated>,
        extras: NewSpaceExtras,
    ) -> AppResult<Space> {
        let NewSpaceExtras {
            parent,
            source,
            issue,
            fork,
        } = extras;
        let project = self
            .project_row(&req.project)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("project {}", req.project)))?;
        // From a host issue (rewrites `req.goal`), an existing branch, or an
        // existing PR (docs/spaces.md §3 "New space") — `None` for the
        // common case, a fresh branch off the project's default.
        let from = crate::usecases::telemetry::start_label(req.start_from.as_ref());
        let start = self.resolve_space_start(&project, &mut req).await?;
        // The goal is stored on the space and sent as its first message.
        req.goal = self.redact_keys(&project.id, None, req.goal).await?;
        let base = req
            .base
            .clone()
            .or_else(|| project.default_branch.clone())
            .ok_or_else(|| {
                AppError::Invalid(format!("project {} has no default branch yet", project.id))
            })?;
        let id = new_space_id();
        // Whether the dialog's own name/branch wins over the agent's later
        // proposal (`space_naming::apply`, docs/spaces.md §3 "New space").
        let user_named = req
            .name
            .as_deref()
            .map(str::trim)
            .is_some_and(|n| !n.is_empty());
        // An adopted branch/PR is never renamed by the later proposal
        // either — it's not this space's to rename, and `fork_sha` tracks
        // it by this exact name.
        let user_branched = req.branch.is_some() || start.adopt.is_some();
        // Nothing to start from at all: `space_blank`.
        let blank = req.goal.trim().is_empty()
            && start.adopt.is_none()
            && start.title.is_none()
            && start.issue.is_none()
            && !user_named
            && !user_branched;
        let name = match req.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
            Some(n) => n.to_string(),
            // No siblings to dedupe against: the id can't collide, not even
            // with a blank space created at the same moment.
            None if blank => crate::usecases::space_blank::blank_name(&id),
            // Named after the goal; a second "fix login" in the project
            // becomes `fix-login-2`, and so does its branch.
            None => {
                let siblings = self.local_spaces(Some(project.id.clone())).await?;
                let taken: Vec<&str> = siblings.iter().map(|s| s.name.as_str()).collect();
                unique_name(&slug(name_seed(&req.goal, start.title.as_deref())), &taken)
            }
        };
        let branch = match (&start.adopt, req.branch.clone()) {
            // An adopted branch/PR keeps its own name — never renamed into
            // `<login>/<slug>`, since shipping pushes to it directly.
            (Some(a), _) => a.branch.clone(),
            (None, Some(b)) => b,
            // Named after you on the host (docs/spaces.md §12); a local
            // folder, or a host we can't reach, gets `space/<slug>`.
            (None, None) => crate::usecases::space_naming::branch_for(self, &project, &name).await,
        };
        if !is_valid_branch(&branch) {
            return Err(AppError::Invalid(format!("bad branch name {branch:?}")));
        }
        let repo_path = self.ensure_project_cache(&project).await?;
        let base_sha = self.0.deps.git.resolve_ref(&repo_path, &base).await?;
        // A sub-space starts on its parent's state: that commit is its
        // diff base too (docs/spaces.md "Sub-spaces fork from the parent's
        // state"); `base` stays the branch it ships against.
        let diff_base = fork.clone().unwrap_or_else(|| base_sha.clone());
        // The worktree starts on the adopted branch's tip when there is
        // one; `base_sha` stays the diff base (docs/spaces.md §3 "the diff
        // is the whole branch vs its base").
        let fork_sha = start.adopt.as_ref().map_or(&diff_base, |a| &a.fork_sha);
        // The project's config (docs/config.md), as of the space's base.
        let layers = self.project_layers(&project, Some(&base_sha)).await;
        let cfg = self.config_with_trust(&layers, &project, false).await;
        self.apply_review_agents(&cfg.merged, &project.repo).await;

        let agent = match req.agent {
            Some(a) => a,
            None => {
                let configured = self
                    .setting_agent_scoped(
                        "agents.chat",
                        Some(&project.repo.slug()),
                        AgentId::Claude,
                    )
                    .await;
                self.effective_agent(configured).await
            }
        };

        // The org's policy, before anything is made (docs/spaces.md "Org
        // policy"): a refusal leaves no worktree and no row behind.
        {
            let store = &self.0.deps.store;
            let model = crate::agent_defaults::run_model(store, agent, req.model.clone()).await;
            let effort = crate::agent_defaults::run_effort(store, agent, req.effort.clone()).await;
            self.team_enforce(crate::usecases::team_policy::PolicyRun {
                space_id: &id,
                space_title: None,
                project: Some(project.repo.slug()),
                agent,
                model: model.as_deref(),
                mode: req.mode.unwrap_or(SpaceMode::Edit),
                effort: effort.as_deref(),
            })
            .await?;
        }
        let wt = self
            .0
            .deps
            .git
            .space_worktree(&repo_path, &id, fork_sha)
            .await?;

        // Files from the checkout, then ports for the space's life.
        let mut notes = Vec::new();
        let copy = cfg.merged.config.spaces.effective_copy();
        match (&project.path, copy.is_empty()) {
            (_, true) => {}
            (Some(root), false) => {
                let (root, dest) = (PathBuf::from(root), wt.path.clone());
                let (copy_notes, files) = tokio::task::spawn_blocking(move || {
                    crate::usecases::space_commands::copy_into(&root, &dest, &copy)
                })
                .await
                .map_err(AppError::join)?;
                notes.extend(copy_notes);
                // Local files, secrets by default: for this space to use,
                // never for its checkpoints or what it ships.
                self.0.deps.git.space_exclude(&wt.path, &files).await?;
            }
            // Only a `copy` someone set is worth a word: the default
            // `.env*` has nothing to come from on a host project.
            (None, false) if cfg.merged.config.spaces.copy.is_some() => notes
                .push("copy: skipped, this project has no local checkout to copy from".to_string()),
            (None, false) => {}
        }
        let ports_guard = self.0.ports_lock.lock().await;
        let ports = self
            .reserve_ports(cfg.merged.config.spaces.port_count(), &id)
            .await
            .unwrap_or_else(|e| {
                notes.push(format!("ports: {e}"));
                Vec::new()
            });
        let has_goal = !req.goal.trim().is_empty();
        let setup = crate::usecases::space_hooks::initial_setup(&cfg, has_goal, notes);
        let adopted_pr = start.adopt.as_ref().and_then(|a| a.pr.clone());
        let fork_sha = start.adopt.map(|a| a.fork_sha);

        let now = self.0.deps.clock.now();
        let space = Space {
            id: id.clone(),
            project: project.id.clone(),
            name,
            goal: req.goal.trim().to_string(),
            branch,
            base,
            base_sha: diff_base,
            head_sha: wt.head,
            worktree: wt.path.display().to_string(),
            status: SpaceStatus::Idle,
            agent,
            // Pinned now: a later change to the setting doesn't change a
            // space that started on this model, or at this effort.
            model: crate::agent_defaults::run_model(&self.0.deps.store, agent, req.model.clone())
                .await,
            effort: crate::agent_defaults::run_effort(
                &self.0.deps.store,
                agent,
                req.effort.clone(),
            )
            .await,
            mode: req.mode.unwrap_or(SpaceMode::Edit),
            review_pr: None,
            pr: adopted_pr.as_ref().map(|(r, _)| r.id()),
            turns: 0,
            run: None,
            error: None,
            shipped: None,
            done_at: None,
            turn_log: Vec::new(),
            background_tasks: Vec::new(),
            ports,
            setup,
            process: None,
            commands_denied: false,
            agent_session: None,
            sent_feedback: Vec::new(),
            parent,
            account: self.account_active_user_id(),
            created_at: now,
            updated_at: now,
            attention_at: None,
            // An adopted branch or PR with no note has no goal to title it
            // by: it is called by its branch, or by "#<n> <title>".
            title: if blank {
                Some(crate::usecases::space_blank::BLANK_TITLE.to_string())
            } else if has_goal {
                None
            } else {
                start.title.clone()
            },
            blank,
            paused: None,
            restart_pause: None,
            handoff_summary: None,
            context: None,
            progress: None,
            updating: None,
            rounds: Vec::new(),
            continue_note: None,
            fork_sha,
            issue: start.issue.or(issue),
            pinned: false,
            build_mode: None,
            question: None,
            mirror: None,
            worktree_head: None,
            remote: None,
            pr_url: adopted_pr
                .as_ref()
                .and_then(|(_, d)| d.as_ref())
                .map(|d| d.summary.url.clone()),
            source,
            git: None,
        };
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: id.clone(),
            action: SyncActionCode::I,
            data: Some(to_json(&space)?),
        }])
        .await?;
        drop(ports_guard);
        self.spawn_space_code(&space, &project);
        self.team_audit_space(
            &space,
            theodore_domain::team::AuditKind::SpaceStarted,
            None,
            None,
        )
        .await;
        theodore_telemetry::product(theodore_telemetry::ProductEvent::SpaceCreated {
            mode: crate::usecases::telemetry::wire_str(&space.mode),
            from: from.to_string(),
        });
        // An adopted PR (`start_from: Pr`, or a `Branch` that already has
        // one): store what's known now, fetch the rest, so the space opens
        // "In review" without waiting for the next poll.
        match adopted_pr {
            Some((_, Some(detail))) => {
                let _ = self.apply_pr_detail(&detail).await;
            }
            Some((pr_ref, None)) => {
                self.refresh_pr(&pr_ref.id(), &pr_ref).await;
                self.link_pr_url(&id, &pr_ref.id()).await;
            }
            None => {}
        }

        // The empty diff exists from the start, so the page has a review id.
        self.space_review(SpaceReviewRequest {
            space: id.clone(),
            group: false,
        })
        .await?;

        if let Some(created) = created {
            created(&space);
        }
        // Files another device sent with the start (docs/fleet.md "Files
        // (blobs)"): into `.context/` now, with the goal's turn.
        self.fleet_write_pending_context(&id, &wt.path).await?;
        let setup_status = space.setup.as_ref().map(|s| s.status);
        if setup_status == Some(theodore_contract::SetupStatus::Running) {
            // The goal waits for setup (`goal_pending`).
            self.spawn_setup(&id);
        } else if !space.goal.is_empty() && !space.setup.as_ref().is_some_and(|s| s.goal_pending) {
            self.space_send(SpaceSendRequest {
                client_id: None,
                space: id.clone(),
                text: space.goal.clone(),
                agent: None,
                model: None,
                mode: None,
                attachments: None,
                effort: None,
                mentions: None,
            })
            .await?;
        }
        // A better name and a chat title, from the chat agent (never turn
        // 1's own, which the dialog may have overridden): backgrounded, so
        // it never delays turn 1 (`space_naming`).
        self.spawn_naming(
            &project,
            &id,
            space.goal.clone(),
            wt.path.clone(),
            user_named,
            user_branched,
        )
        .await;
        self.space_row(&id).await
    }

    /// The spaces of this device's own (not mirrors of spaces running on
    /// another device), or one project's; newest activity first. What
    /// everything but the UI's list goes through: sweeps, recovery, ports,
    /// names and branches.
    pub(crate) async fn local_spaces(&self, project: Option<String>) -> AppResult<Vec<Space>> {
        let mut spaces = self.list_spaces(project).await?;
        spaces.retain(|s| s.remote.is_none());
        Ok(spaces)
    }

    /// Every space, mirrored ones included, or one project's; newest
    /// activity first.
    pub async fn list_spaces(&self, project: Option<String>) -> AppResult<Vec<Space>> {
        let store = self.0.deps.store.clone();
        let rows = tokio::task::spawn_blocking(move || store.all(models::SPACE))
            .await
            .map_err(AppError::join)??;
        let mut spaces: Vec<Space> = rows
            .into_iter()
            .filter_map(|r| serde_json::from_value(r.data).ok())
            .filter(|s: &Space| project.as_ref().is_none_or(|p| &s.project == p))
            .collect();
        spaces.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
        Ok(spaces)
    }

    /// Stores the message and starts one agent turn in the space's worktree;
    /// while a turn runs it is queued for its own turn instead
    /// (docs/spaces.md §8). Returns the message id; the reply arrives as a
    /// `chat_message` row.
    pub async fn space_send(&self, req: SpaceSendRequest) -> AppResult<String> {
        if let Some(r) = self.space_remote_of(&req.space).await {
            return self.remote_space_send(&r, req).await;
        }
        self.space_send_with(req, None, None).await
    }

    /// [`space_send`](Self::space_send) of a local space; `from`, when
    /// set, is the space whose agent sent it (`space_send`, docs/spaces.md
    /// "Sub-spaces"): the chat and the turn's prompt say so. `hosted`, when
    /// set, is what its turn runs with: it was sent for another device
    /// (`space_hosted_turn`).
    pub(crate) async fn space_send_with(
        &self,
        req: SpaceSendRequest,
        from: Option<FromSpace>,
        hosted: Option<HostedTurn>,
    ) -> AppResult<String> {
        // Before anything is stored, queued or sent to the model: a key in
        // the text becomes `$NAME` (docs/spaces.md "Sent keys").
        let mut req = req;
        req.text = self.redact_sent_keys(&req.space, req.text).await?;
        let queue = self.space_queue_lock(&req.space).await;
        // Yours, so a blank space's first one: that's what starts it.
        let start = self.begin_blank(&req).await?;
        let sent = self.space_send_inner(req, None, from, hosted).await;
        match (&sent, start) {
            (Err(_), Some(start)) => self.undo_begin_blank(start).await,
            (Ok(_), Some(start)) => {
                // Finding the chat agent isn't the queue's business.
                drop(queue);
                self.name_started_blank(start).await;
            }
            (_, None) => {}
        }
        sent
    }

    /// `space_send`, for a turn Theodore starts itself ("Set up with
    /// agent", Fix CI, a review's feedback, an update's merge conflicts):
    /// never a blank space's first message, so it names nothing.
    pub(crate) async fn system_send(&self, req: SpaceSendRequest) -> AppResult<String> {
        let _queue = self.space_queue_lock(&req.space).await;
        self.space_send_as(req, None).await
    }

    /// `space_send`, with `prompt` (when set) as the turn's ask instead of
    /// the message as typed (an approved plan, `space_plan`). Caller holds
    /// the space's queue lock.
    pub(crate) async fn space_send_as(
        &self,
        req: SpaceSendRequest,
        prompt: Option<String>,
    ) -> AppResult<String> {
        self.space_send_inner(req, prompt, None, None).await
    }

    /// The send behind the others. Caller holds the space's queue lock.
    pub(crate) async fn space_send_inner(
        &self,
        req: SpaceSendRequest,
        prompt: Option<String>,
        from: Option<FromSpace>,
        hosted: Option<HostedTurn>,
    ) -> AppResult<String> {
        let space = self.space_row(&req.space).await?;
        if space.status == SpaceStatus::Archived {
            return Err(AppError::Invalid("this space is archived".into()));
        }
        // Restarting: nothing starts now; the message waits in the queue and
        // runs after the paused turn resumes (docs/spaces.md §7).
        let running = space.status == SpaceStatus::Running || self.restart_pending();
        if !running {
            self.check_setup_done(&space)?;
        }
        let text = req.text.trim().to_string();
        // Checked before anything is stored: an unknown id fails the send.
        let mut attachments = self.resolve_attachments(req.attachments.as_deref()).await?;
        // Files another device sent for this message, in `.context/`
        // already (docs/fleet.md "Files (blobs)").
        attachments.extend(self.fleet_take_attachments(&space.id));
        let mentions = self
            .resolve_mentions(&space, req.mentions.as_deref())
            .await?;
        if text.is_empty() && attachments.is_empty() && mentions.is_empty() {
            return Err(AppError::Invalid("empty message".into()));
        }
        if running {
            if prompt.is_some() {
                // Its ask isn't the message: it can't wait in the queue.
                return Err(AppError::Invalid(
                    "the agent is still working in this space".into(),
                ));
            }
            return self
                .queue_message(
                    &space,
                    &req,
                    text,
                    attachments,
                    mentions,
                    from,
                    hosted.as_ref(),
                )
                .await;
        }
        let message = ChatMessage {
            client_id: clean_client_id(req.client_id.as_deref()),
            id: uuid::Uuid::new_v4().to_string(),
            pr: space_chat_key(&space.id),
            author: Author::Me,
            text,
            refs: vec![],
            at: self.0.deps.clock.now(),
            failed: None,
            from_tasks: vec![],
            attachments,
            queued: None,
            activity: vec![],
            duration_ms: None,
            changed_files: vec![],
            model: None,
            text_in_steps: false,
            model_resolved: false,
            effort_resolved: false,
            run: None,
            effort: None,
            mode: None,
            from_space: from,
            notice: None,
            mentions,
        };
        // Before the message is: its turn never starts without it.
        if let Some(h) = &hosted {
            self.set_hosted_turn(&message.id, Some(h)).await?;
        }
        self.start_turn(space, &req, message, false, prompt).await
    }

    /// Refused while the space sets up: the goal goes first.
    pub(crate) fn check_setup_done(&self, space: &Space) -> AppResult<()> {
        if let Some(setup) = &space.setup
            && matches!(
                setup.status,
                theodore_contract::SetupStatus::Running | theodore_contract::SetupStatus::Waiting
            )
        {
            return Err(AppError::Invalid("the space is still setting up".into()));
        }
        Ok(())
    }

    /// Stores `message` (new, or a queued one now sent: `stored`) and
    /// starts its turn with `req`'s picks; `prompt`, when set, is the
    /// turn's ask instead of the message (an approved plan). Caller holds
    /// the space's queue lock; the space isn't running.
    ///
    /// Only the claim happens here: the message and the space's `running`
    /// are written, and the rest (the worktree, the prompt, the agent) is
    /// prepared in the turn's own task. The queue lock is held for a store
    /// write, never for git or the network: a send from another device
    /// while a turn starts is answered at once (docs/fleet.md "Sends
    /// queue"). What can't be prepared fails the turn, as a failed run
    /// would (`fail_unprepared_turn`).
    pub(crate) async fn start_turn(
        &self,
        space: Space,
        req: &SpaceSendRequest,
        message: ChatMessage,
        stored: bool,
        prompt: Option<String>,
    ) -> AppResult<String> {
        if self.restart_pending() {
            return Err(AppError::Invalid(
                "Theodore is restarting; the turn starts after it".into(),
            ));
        }
        // A merged space goes on on a new branch first (docs/spaces.md §7).
        let space = self.continue_if_merged(space, message.at).await?;
        let project = self.space_project(&space).await?;
        // A host project never cloned on this Mac: nothing to work in
        // without the network, so the clone — or its refusal, offline —
        // comes before anything is stored. With a copy on disk the fetch
        // waits for the turn's own task (`prepare_turn`).
        if project.path.is_none() && self.0.deps.git.cached_repo(&project.repo).await?.is_none() {
            self.ensure_project_cache(&project).await?;
        }

        let agent = req.agent.unwrap_or(space.agent);
        // A send naming no model keeps the space's, which is another agent's
        // to keep when this one takes over.
        let model = req.model.clone().or_else(|| {
            (agent == space.agent)
                .then(|| space.model.clone())
                .flatten()
        });
        // Sent for another device (`space_hosted_turn`): that device's
        // limits on this turn, in at most the mode it was sent in and the
        // space's own; the space's stored mode stays as it is. Its gate
        // once more, as it stands now.
        let hosted = self.hosted_turn_of(&message.id).await?;
        let mode = match &hosted {
            Some(h) => {
                let mode = lower_mode(
                    lower_mode(req.mode.unwrap_or(space.mode), space.mode),
                    h.mode,
                );
                if let Some(why) = self.hosted_turn_refusal(h, mode).await {
                    return Err(AppError::Invalid(format!(
                        "this message was sent for another device, and {why}"
                    )));
                }
                mode
            }
            None => req.mode.unwrap_or(space.mode),
        };
        // Like the model: another agent starts from its own setting.
        let effort = req.effort.clone().or_else(|| {
            (agent == space.agent)
                .then(|| space.effort.clone())
                .flatten()
        });

        // The org's policy, at every turn (docs/spaces.md "Org policy"): the
        // model and effort the run would get, defaults filled in. A refusal
        // stores nothing but the space's error.
        {
            let store = &self.0.deps.store;
            let run_model = crate::agent_defaults::run_model(store, agent, model.clone()).await;
            let run_effort = crate::agent_defaults::run_effort(store, agent, effort.clone()).await;
            if let Err(e) = self
                .team_enforce(crate::usecases::team_policy::PolicyRun {
                    space_id: &space.id,
                    space_title: space.title.clone(),
                    project: Some(project.repo.slug()),
                    agent,
                    model: run_model.as_deref(),
                    mode,
                    effort: run_effort.as_deref(),
                })
                .await
            {
                let _ = self
                    .apply(vec![NewAction {
                        model: models::SPACE.into(),
                        model_id: space.id.clone(),
                        action: SyncActionCode::C,
                        data: Some(serde_json::json!({
                            "error": e.user_message(),
                            "updated_at": message.at,
                        })),
                    }])
                    .await;
                return Err(e);
            }
        }

        let message_id = message.id.clone();
        let now = message.at;
        let run_id = format!("space:{}:{message_id}", space.id);
        let mut patch = serde_json::json!({
            "status": SpaceStatus::Running,
            "run": run_id,
            "agent": agent,
            "model": model,
            "effort": effort,
            "error": null,
            // Said once, in this turn's prompt.
            "continue_note": null,
            // A pause for usage limits ends with any turn.
            "paused": null,
            // A turn paused for a restart is resumed by the turn that
            // starts here (`space_restart`).
            "restart_pause": null,
            "updated_at": now,
        });
        // From here the space's tool checks treat it as acting for that
        // device, and a continuation of this turn carries it (cleared by
        // its next own turn, `prepare_turn`). Before the turn is claimed:
        // never a turn for it without.
        if let Some(h) = &hosted {
            self.set_space_hosted_turn(&space.id, Some(&HostedTurn { mode, ..h.clone() }))
                .await?;
        }
        // A turn for another device never changes the space's mode.
        if hosted.is_none() {
            patch["mode"] = serde_json::json!(mode);
            if matches!(mode, SpaceMode::Edit | SpaceMode::Run) {
                // What an approved plan is built in (docs/spaces.md §5).
                patch["build_mode"] = serde_json::json!(mode);
            }
        }
        self.apply(vec![
            NewAction {
                model: models::CHAT_MESSAGE.into(),
                model_id: message_id.clone(),
                // A queued one is rewritten: it stops being queued.
                action: if stored {
                    SyncActionCode::U
                } else {
                    SyncActionCode::I
                },
                data: Some(to_json(&message)?),
            },
            NewAction {
                model: models::SPACE.into(),
                model_id: space.id.clone(),
                action: SyncActionCode::C,
                data: Some(patch),
            },
        ])
        .await?;

        // The message ran: what it was sent with is the turn's now.
        if hosted.is_some() {
            let _ = self.set_hosted_turn(&message_id, None).await;
        }
        let on_behalf = hosted.map(|h| h.origin);
        let cancel = CancellationToken::new();
        let handle = RunHandle::new(cancel.clone());
        let pause = handle.pause.clone();
        self.0.runs.write().await.insert(run_id.clone(), handle);
        let claim = TurnClaim {
            run_id: run_id.clone(),
            cancel,
            pause,
        };
        let picks = TurnPicks {
            agent,
            model,
            effort,
            mode,
            prompt,
            on_behalf,
        };
        let core = self.clone();
        // `run_id` tags the turn's log lines (a chat report's logs).
        let span = tracing::info_span!(
            "space_turn",
            space = %space.id,
            agent = agent.as_str(),
            run_id = %run_id
        );
        tokio::spawn(tracing::Instrument::instrument(
            async move {
                match core
                    .prepare_turn(&space, project, message, picks, claim)
                    .await
                {
                    Ok(turn) => drive_turn(&core, turn).await,
                    Err(e) => core.fail_unprepared_turn(&space, &run_id, e).await,
                }
            },
            span,
        ));
        Ok(message_id)
    }

    /// Everything a turn needs before its agent runs: the worktree (one
    /// removed by hand comes back from the checkpoint ref), the account, a
    /// kept process to take it, the prompt with its history, the code tools.
    /// The space is `running` already; an error here fails the turn.
    async fn prepare_turn(
        &self,
        space: &Space,
        project: Project,
        message: ChatMessage,
        picks: TurnPicks,
        claim: TurnClaim,
    ) -> AppResult<Turn> {
        let TurnClaim {
            run_id,
            cancel,
            pause,
        } = claim;
        let TurnPicks {
            agent,
            model,
            effort,
            mode,
            prompt,
            on_behalf,
        } = picks;
        let (text, attachments) = (message.text.clone(), message.attachments.clone());
        let repo_path = self.ensure_project_cache(&project).await?;
        let wt = self
            .0
            .deps
            .git
            .space_worktree(&repo_path, &space.id, &space.base_sha)
            .await?;

        // The account it runs on: the preferred one, else the space's own,
        // else the next one not limited (docs/plan.md "Agent accounts and
        // limits").
        let session_account = space
            .agent_session
            .as_ref()
            .filter(|s| s.agent == agent)
            .map(|s| s.account.clone().unwrap_or_else(|| DEFAULT_ACCOUNT.into()));
        let account = self.turn_account(agent, session_account.as_deref()).await;

        // A process kept for its background tasks takes this turn, when it
        // can; otherwise it ends first (one CLI per session).
        let cli_key = CliKey {
            account: account.id.clone(),
            agent,
            model: crate::agent_defaults::run_model(&self.0.deps.store, agent, model.clone()).await,
            effort: crate::agent_defaults::run_effort(&self.0.deps.store, agent, effort.clone())
                .await,
            mode,
            on_behalf: on_behalf.clone(),
        };
        // A kept process started for another (or no) device's limits ends
        // here: it never serves a turn of the other kind.
        let attach = self
            .attach_parked(&space.id, &cli_key, !attachments.is_empty())
            .await;
        if on_behalf.is_none() && matches!(self.space_hosted_turn(&space.id).await, Ok(Some(_))) {
            // The space's own turn, on a process of its own: its tools are
            // its own again. (Not cleared: they stay limited.)
            self.set_space_hosted_turn(&space.id, None).await?;
        }

        // Stored by the claim already: the turn's own message is the ask,
        // not history.
        let mut history = self.space_history(space).await?;
        history.retain(|m| m.id != message.id);
        // Ended rows have been seen; the ones still running stay.
        self.prune_ended_tasks(&space.id).await;
        let message_id = message.id.clone();
        // `/<skill> task` runs one of your or the repo's skills as this
        // turn's instructions, and the attached files are listed after it;
        // the transcript keeps the text as typed.
        let claude_home = &self.0.deps.claude_home;
        let org_skills = self.team_org_skills_dir();
        let ask = prompt.unwrap_or_else(|| {
            expand_skill(&text, |id| {
                space_skill_content(id, &wt.path, claude_home, org_skills.as_deref())
            })
            .unwrap_or_else(|| text.clone())
        });
        // Files another device sent live in the space's own `.context/`:
        // named by path for the agent, images handed to it like any
        // attachment (docs/fleet.md "Files (blobs)").
        let (context_files, attachments) =
            crate::usecases::fleet_files::split_context(&wt.path, &attachments);
        let ask = with_attachments(ask, &attachments);
        let ask = crate::usecases::fleet_files::with_context_files(ask, &context_files);
        let ask = self.with_mentions(ask, &message.mentions).await;
        let ask = match &message.from_space {
            Some(from) => from_space_prompt(from, &ask),
            None => ask,
        };
        let ask = match &on_behalf {
            Some(_) => format!("{HOSTED_TURN_NOTE}\n\n{ask}"),
            None => ask,
        };
        // The space's own, else the setting it follows.
        let ultracode = agent == AgentId::Claude
            && match &effort {
                Some(e) => e.trim() == ULTRACODE,
                None => self.setting_string("agents.claude.effort", "").await.trim() == ULTRACODE,
            };
        // Errors Theodore hit since the previous turn, each told once
        // (docs/spaces.md "Theodore's errors reach the agent").
        let error_notes = self.take_space_error_notes(&space.id);
        let wrap = |prompt: String| {
            let prompt = crate::usecases::space_pr::with_continue_note(space, prompt);
            let prompt = crate::usecases::space_checkpoints::with_reverts(space, prompt);
            let prompt = with_failed_check(space, prompt);
            with_ultracode(
                crate::usecases::space_errors::with_error_notes(&error_notes, prompt),
                ultracode,
            )
        };
        // The same agent in the same worktree continues its session and
        // hears only the new turn; anything else starts a new session from
        // the replayed transcript.
        let mut resume = resumable_session(space, agent, &wt.path);
        // Another account than the session's: its session moves over
        // (Claude Code's file, copied), or the transcript is replayed.
        if let (Some(id), Some(from)) = (&resume, &session_account)
            && *from != account.id
        {
            let carried = match self.agent_account(agent, from).await {
                Some(from) => {
                    self.0
                        .deps
                        .agents
                        .carry_session(
                            agent,
                            id,
                            &wt.path,
                            &crate::usecases::agent_accounts::account_ref(&from),
                            &crate::usecases::agent_accounts::account_ref(&account),
                        )
                        .await
                }
                None => false,
            };
            tracing::info!(
                space = %space.id,
                agent = agent.as_str(),
                carried,
                "the space's session moves to another account"
            );
            if !carried {
                resume = None;
            }
        }
        // Can't resume: a cached, once-generated summary of everything
        // before the replayed window stands in for the full transcript
        // (`space_handoff`). The rarer case — a resume that turns out to
        // be gone mid-run — keeps today's plain replay; it's already
        // failing once, so it doesn't also pay for a summarizer call.
        // Another agent takes the space over: its context starts from the
        // transcript, not from the session the last agent held.
        if resume.is_none()
            && attach.is_none()
            && !history.is_empty()
            && space
                .agent_session
                .as_ref()
                .is_some_and(|s| s.agent != agent)
        {
            self.post_notice(
                space,
                agent,
                theodore_contract::ChatNotice::Compacted {
                    trigger: Some("handoff".into()),
                    pre_tokens: None,
                    summary: None,
                },
            )
            .await;
        }
        let (prompt, replay) = match &resume {
            // A kept process already holds the session: the new turn alone.
            _ if attach.is_some() => (wrap(ask.clone()), None),
            Some(_) => (wrap(ask.clone()), Some(wrap(turn_prompt(&history, &ask)))),
            None => (
                wrap(
                    crate::usecases::space_handoff::replay_prompt(
                        self, space, agent, &wt.path, &history, &ask,
                    )
                    .await,
                ),
                None,
            ),
        };
        // Opens the worktree on code intelligence; the turn's mode decides
        // whether its tools may edit.
        let code = match self.0.deps.tools {
            Some(_) => {
                let at = Space {
                    worktree: wt.path.display().to_string(),
                    ..space.clone()
                };
                self.space_code_tools(&at, &project, mode).await
            }
            None => CodeTools::Off,
        };
        let hosted = self.fleet_hosts_local(&space.id).await;
        // Run for another device: none of the user's own connectors either.
        let limited = hosted || on_behalf.is_some();
        let device_name = if hosted {
            self.fleet_name(&self.fleet_settings().await).await
        } else {
            String::new()
        };
        let turn = Turn {
            account,
            live: attach,
            follow_up: false,
            on_behalf,
            from_tasks: vec![],
            run_id,
            message: message_id.clone(),
            space: space.clone(),
            agent,
            model,
            effort,
            mode,
            prompt,
            resume,
            replay,
            system: self
                .space_review_rules(space, &project, &wt.path)
                .await
                .with_system(Some(crate::usecases::space_plan::with_plan_rules(
                    with_local_spaces(
                        with_fleet_tools(
                            system_prompt(
                                space,
                                self.0.deps.tools.is_some(),
                                code,
                                !limited && self.user_mcp_allowed().await,
                                hosted.then_some(device_name.as_str()),
                            ),
                            self.0.deps.tools.is_some() && self.fleet_tools_available(),
                        ),
                        self.0.deps.tools.is_some(),
                        matches!(mode, SpaceMode::Edit | SpaceMode::Run)
                            && self.sub_spaces_enabled().await,
                    ),
                    mode,
                )))
                .unwrap_or_default(),
            env: self.space_agent_env(space).await,
            attachments: {
                let mut all = agent_attachments(&attachments);
                let images: Vec<_> = context_files
                    .iter()
                    .filter(|a| crate::usecases::fleet_files::is_image(a))
                    .cloned()
                    .collect();
                all.extend(agent_attachments(&images));
                all
            },
            cwd: wt.path,
            cancel,
            pause,
            code,
        };
        Ok(turn)
    }

    /// The turn couldn't be prepared (no worktree, the project's cache
    /// gone…): it ends as a failed one with nothing run — a failed reply
    /// says why, the space is `failed`, and the queue goes on as after any
    /// turn (`end_turn`).
    async fn fail_unprepared_turn(&self, space: &Space, run_id: &str, error: AppError) {
        tracing::warn!(
            error.code = "space.turn_not_started",
            space = %space.id,
            agent = space.agent.as_str(),
            error = %error,
            "space turn couldn't start"
        );
        let text = format!("The turn couldn't start: {error}");
        let now = self.0.deps.clock.now();
        let reply = ChatMessage {
            client_id: None,
            id: uuid::Uuid::new_v4().to_string(),
            pr: space_chat_key(&space.id),
            author: Author::Agent(space.agent),
            text: String::new(),
            refs: vec![],
            at: now,
            failed: Some(text.clone()),
            from_tasks: vec![],
            attachments: vec![],
            queued: None,
            activity: vec![],
            duration_ms: Some(0),
            changed_files: vec![],
            model: None,
            model_resolved: false,
            text_in_steps: false,
            run: Some(run_id.to_string()),
            effort: None,
            effort_resolved: false,
            mode: None,
            from_space: None,
            notice: None,
            mentions: vec![],
        };
        let mut actions = Vec::new();
        if let Ok(data) = serde_json::to_value(&reply) {
            actions.push(NewAction {
                model: models::CHAT_MESSAGE.into(),
                model_id: reply.id.clone(),
                action: SyncActionCode::I,
                data: Some(data),
            });
        }
        actions.push(NewAction {
            model: models::SPACE.into(),
            model_id: space.id.clone(),
            action: SyncActionCode::C,
            data: Some(serde_json::json!({
                "status": SpaceStatus::Failed,
                "run": null,
                "error": text,
                "progress": null,
                "question": null,
                "updated_at": now,
            })),
        });
        let end = release_run(self, run_id, TurnEnd::Interrupted("failed")).await;
        self.end_turn(&space.id, actions, end, None).await;
    }

    /// A turn the CLI started by itself on a kept process, when a background
    /// task ended. Its events are what `live` has buffered and whatever comes
    /// next. Caller holds the space's queue lock; the space isn't running.
    pub(crate) async fn start_follow_up_turn(&self, space: Space, live: LiveCli) -> AppResult<()> {
        let message_id = uuid::Uuid::new_v4().to_string();
        let run_id = format!("space:{}:{message_id}", space.id);
        let now = self.0.deps.clock.now();
        // What ended since the last turn: what the reply is about.
        let mut from_tasks: Vec<String> = space
            .background_tasks
            .iter()
            .filter(|t| t.ended_at.is_some_and(|e| e >= space.updated_at))
            .map(|t| t.description.clone())
            .collect();
        if from_tasks.is_empty() {
            // It ended during the last turn: still this kind of reply, unnamed.
            from_tasks.push(String::new());
        }
        let patch = serde_json::json!({
            "status": SpaceStatus::Running,
            "run": run_id,
            "error": null,
            "continue_note": null,
            "updated_at": now,
        });
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: space.id.clone(),
            action: SyncActionCode::C,
            data: Some(patch),
        }])
        .await?;
        let cancel = CancellationToken::new();
        let handle = RunHandle::new(cancel.clone());
        let pause = handle.pause.clone();
        self.0.runs.write().await.insert(run_id.clone(), handle);
        let account = match self.agent_account(live.key.agent, &live.key.account).await {
            Some(a) => a,
            None => crate::usecases::agent_accounts::default_account(live.key.agent),
        };
        let turn = Turn {
            account,
            run_id,
            message: message_id,
            space: space.clone(),
            agent: live.key.agent,
            model: live.key.model.clone(),
            effort: live.key.effort.clone(),
            mode: live.key.mode,
            prompt: String::new(),
            resume: space.agent_session.as_ref().map(|s| s.id.clone()),
            replay: None,
            system: String::new(),
            env: Vec::new(),
            attachments: Vec::new(),
            cwd: live.cwd.clone(),
            cancel,
            pause,
            code: CodeTools::Off,
            on_behalf: live.key.on_behalf.clone(),
            live: Some(live),
            follow_up: true,
            from_tasks,
        };
        let core = self.clone();
        let span = tracing::info_span!(
            "space_turn",
            space = %space.id,
            agent = turn.agent.as_str(),
            run_id = %turn.run_id
        );
        tokio::spawn(tracing::Instrument::instrument(
            async move { drive_turn(&core, turn).await },
            span,
        ));
        Ok(())
    }

    /// Cancels the turn in flight; its edits are still checkpointed.
    pub async fn space_stop(&self, space: &str) -> AppResult<()> {
        if let Some(r) = self.space_remote_of(space).await {
            return self.remote_space_stop(&r).await;
        }
        if self.cancel_space_run(space).await? {
            crate::usecases::telemetry::space_action("stop");
            return Ok(());
        }
        // No run to cancel: a turn may be handing over to the next queued
        // message, or starting. Once that's done (the queue lock), whatever
        // runs now is what Stop was pressed on.
        let _queue = self.space_queue_lock(space).await;
        if self.cancel_space_run(space).await? {
            crate::usecases::telemetry::space_action("stop");
        }
        Ok(())
    }

    /// Cancels the space's current run; `false` when there is none.
    pub(crate) async fn cancel_space_run(&self, space: &str) -> AppResult<bool> {
        let space = self.space_row(space).await?;
        let Some(run) = &space.run else {
            return Ok(false);
        };
        let handle = self.0.runs.write().await.remove(run);
        Ok(handle.map(|h| h.cancel.cancel()).is_some())
    }

    /// Opens (or refreshes, after a new checkpoint) the branch review of
    /// `base_sha...checkpoint`; `group` also groups it by meaning.
    pub async fn space_review(&self, req: SpaceReviewRequest) -> AppResult<OpenPrResponse> {
        let space = self.space_row(&req.space).await?;
        let response = {
            let _guard = self.0.open_lock.lock().await;
            self.open_space_review(&space, req.group).await?
        };
        let pr_id = response.pr.clone();
        if space.review_pr.as_ref() != Some(&pr_id) {
            self.apply(vec![NewAction {
                model: models::SPACE.into(),
                model_id: space.id.clone(),
                action: SyncActionCode::C,
                data: Some(serde_json::json!({ "review_pr": pr_id })),
            }])
            .await?;
        }
        Ok(response)
    }

    /// Checkpoints uncommitted edits, removes the worktree and the review;
    /// the checkpoint ref and the transcript stay.
    ///
    /// A mirrored space (docs/fleet.md): its turn stopped on the host if
    /// one runs, then the copy here forgotten and unfollowed.
    pub async fn archive_space(&self, space: &str) -> AppResult<()> {
        self.archive_space_with(space, true).await
    }

    /// `archive_space`; `cascade` false for a sub-space that
    /// `archive_descendants` already walks (its own are done before it).
    async fn archive_space_with(&self, space: &str, cascade: bool) -> AppResult<()> {
        if let Some(r) = self.space_remote_of(space).await {
            // A sub-space started from here on another device: its host
            // archives it too (docs/spaces.md "Sub-spaces on other devices").
            if self.remote_child(space).await.is_some() {
                if let Ok(row) = self.space_row_any(space).await
                    && (row.status == SpaceStatus::Running || row.run.is_some())
                {
                    self.fleet_load_followed().await;
                    if let Err(e) = self.fleet_stop(&r.space).await {
                        tracing::warn!(remote = %r.space, error.code = e.code(), error = %e, "couldn't stop a remote sub-space before archiving it");
                    }
                }
                return self
                    .remote_child_archive(space)
                    .await
                    .map_err(|e| AppError::Invalid(e.to_string()));
            }
            return self.remote_space_archive(&r).await;
        }
        // Not while a turn hands over to the next queued message.
        let _queue = self.space_queue_lock(space).await;
        let space = self.space_row(space).await?;
        if space.status == SpaceStatus::Running {
            return Err(AppError::Invalid(
                "stop the agent before archiving this space".into(),
            ));
        }
        if space.status == SpaceStatus::Archived {
            return Ok(());
        }
        let project = self.space_project(&space).await?;
        let repo_path = self.ensure_project_cache(&project).await?;
        let worktree_exists = Path::new(&space.worktree).exists();
        // Refused over a rebase or merge left unfinished: said before anything
        // stops, so the commands and terminals go on while you finish it.
        if worktree_exists
            && let Ok(Some(busy)) = self
                .0
                .deps
                .git
                .worktree_busy(Path::new(&space.worktree))
                .await
        {
            return Err(theodore_ports::GitError::Busy(busy).into());
        }
        // Its sub-spaces go first, deepest first: a child's worktree is cut
        // from this space's work and its agent reports to this one.
        if cascade {
            self.archive_descendants(&space.id).await?;
        }
        // A kept process writes into the worktree being removed.
        self.kill_parked(&space.id, NOTE_ARCHIVE).await;
        // docs/config.md: stop `run`, checkpoint, `archive`, then remove.
        self.stop_space_commands(&space.id).await;
        // docs/spaces.md "Terminal": a shell must not keep writing into a
        // worktree about to be removed.
        self.close_space_terminals(&space.id).await;
        if worktree_exists {
            let saved = self
                .0
                .deps
                .git
                .space_checkpoint(
                    Path::new(&space.worktree),
                    &space.id,
                    &format!("{}: uncommitted changes at archive", space.name),
                )
                .await;
            match saved {
                // Its `.git` is gone: nothing git can save, and the remove
                // below moves the directory aside instead of deleting it.
                Ok(_) => self.note_checkpoint(&space.id),
                Err(theodore_ports::GitError::NotAWorktree(_)) => {}
                Err(e) => return Err(e.into()),
            }
        }
        self.run_archive_command(&space, &project, worktree_exists)
            .await;
        self.0
            .deps
            .git
            .remove_space_worktree(&repo_path, &space.id)
            .await?;
        self.close_code_root(Path::new(&space.worktree)).await;
        if let Some(review) = &space.review_pr {
            // Best-effort: a review that was never stored is already gone.
            let _ = self.close_branch_review(review).await;
        }
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: space.id.clone(),
            action: SyncActionCode::C,
            data: Some(serde_json::json!({
                "status": SpaceStatus::Archived,
                "review_pr": null,
                // Released: another space may take them now.
                "ports": [],
                "updated_at": self.0.deps.clock.now(),
            })),
        }])
        .await?;
        // docs/fleet.md "Drafts": the archiving device clears its draft.
        let core = self.clone();
        let id = space.id.clone();
        tokio::spawn(async move { core.fleet_draft_archived(&id).await });
        self.team_audit_space(
            &space,
            theodore_domain::team::AuditKind::SpaceArchived,
            None,
            None,
        )
        .await;
        Ok(())
    }

    /// The not archived sub-spaces under `id` at any depth, mirrors of
    /// ones on other devices included, deepest first.
    pub async fn live_descendants(&self, id: &str) -> AppResult<Vec<Space>> {
        let all = self.list_spaces(None).await?;
        let mut seen = std::collections::HashSet::from([id.to_string()]);
        let mut level = vec![id.to_string()];
        let mut found: Vec<Space> = Vec::new();
        while !level.is_empty() {
            let mut next = Vec::new();
            for s in &all {
                if s.status != SpaceStatus::Archived
                    && s.parent.as_ref().is_some_and(|p| level.contains(&p.space))
                    && seen.insert(s.id.clone())
                {
                    next.push(s.id.clone());
                    found.push(s.clone());
                }
            }
            level = next;
        }
        found.reverse();
        Ok(found)
    }

    /// Archives every live sub-space under `id` (docs/spaces.md §7 "Archive
    /// takes the sub-spaces along"): a running turn is stopped first and
    /// waited for, then the space archived as any other. A mirror of a
    /// sub-space on another device goes the fleet way (stopped there,
    /// forgotten here). Stops at the first failure; what was archived
    /// stays archived.
    async fn archive_descendants(&self, id: &str) -> AppResult<()> {
        for child in self.live_descendants(id).await? {
            if child.remote.is_none() {
                self.stop_and_wait(&child.id).await?;
            }
            // Boxed: the walk and the archive call each other.
            Box::pin(self.archive_space_with(&child.id, false)).await?;
            tracing::info!(space = %child.id, parent = %id, "archived with its parent");
        }
        Ok(())
    }

    /// Stops the turn of local space `id` and waits (a few seconds) for it
    /// to settle.
    async fn stop_and_wait(&self, id: &str) -> AppResult<()> {
        let busy = |s: &Space| s.status == SpaceStatus::Running || s.run.is_some();
        if !busy(&self.space_row(id).await?) {
            return Ok(());
        }
        self.space_stop(id).await?;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(45);
        loop {
            let row = self.space_row(id).await?;
            if !busy(&row) {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(AppError::Invalid(format!(
                    "{} was stopped and is still running; try archiving again",
                    row.name
                )));
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }

    /// Undo last turn (docs/spaces.md §3): `rewind_space` to just before
    /// the last turn not undone yet.
    pub async fn undo_space_turn(&self, space: &str) -> AppResult<Space> {
        let rewound = self.rewind_space_from(space, None).await?;
        crate::usecases::telemetry::space_action("undo");
        Ok(rewound)
    }

    /// Brings an archived space back: its worktree is recreated from the
    /// checkpoint ref and the live diff reopened. A space that was done
    /// starts its auto-archive countdown again.
    pub async fn unarchive_space(&self, space: &str) -> AppResult<Space> {
        let space = self.space_row(space).await?;
        if space.status != SpaceStatus::Archived {
            return Ok(space);
        }
        let project = self.space_project(&space).await?;
        let repo_path = self.ensure_project_cache(&project).await?;
        let wt = self
            .0
            .deps
            .git
            .space_worktree(&repo_path, &space.id, &space.base_sha)
            .await?;
        // Ports were released on archive: reserve fresh ones.
        let cfg = self.space_config_of(&space, &project).await;
        let ports_guard = self.0.ports_lock.lock().await;
        let ports = self
            .reserve_ports(cfg.merged.config.spaces.port_count(), &space.id)
            .await
            .unwrap_or_else(|e| {
                self.emit(Ephemeral::Toast {
                    level: ToastLevel::Warn,
                    text: format!("{}: {e}", space.name),
                });
                Vec::new()
            });
        let now = self.0.deps.clock.now();
        let mut patch = serde_json::json!({
            "status": SpaceStatus::Idle,
            "worktree": wt.path.display().to_string(),
            "error": null,
            "ports": ports,
            "updated_at": now,
        });
        if wt.head != space.head_sha {
            // The checkpoint ref is gone (deleted outside Theodore): the
            // worktree starts over at the base. Say so instead of showing
            // an empty diff as if nothing had happened.
            patch["status"] = serde_json::json!(SpaceStatus::Failed);
            patch["head_sha"] = serde_json::json!(wt.head);
            patch["error"] = serde_json::json!(format!(
                "the checkpoints were gone; the space restarted from {}",
                space.base
            ));
            // Its session talks about work that is no longer there.
            patch["agent_session"] = serde_json::Value::Null;
        }
        if space.done_at.is_some() {
            patch["done_at"] = serde_json::json!(now);
        }
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: space.id.clone(),
            action: SyncActionCode::C,
            data: Some(patch),
        }])
        .await?;
        drop(ports_guard);
        self.space_review(SpaceReviewRequest {
            space: space.id.clone(),
            group: false,
        })
        .await?;
        let space = self.space_row(&space.id).await?;
        self.spawn_space_code(&space, &project);
        Ok(space)
    }

    /// Pin/unpin a space (docs/spaces.md §3): pinned spaces sort first in
    /// the sidebar and ⌘K. Works on an archived space too; it keeps no
    /// worktree state.
    /// What the space's next turn runs with; that space only, never a
    /// setting. Refused during a turn: what a send carries then is what
    /// the queue keeps.
    pub async fn set_space_settings(&self, req: SetSpaceSettingsRequest) -> AppResult<Space> {
        let _queue = self.space_queue_lock(&req.space).await;
        let row = self.space_row(&req.space).await?;
        match row.status {
            SpaceStatus::Archived => {
                return Err(AppError::Invalid("this space is archived".into()));
            }
            SpaceStatus::Running => {
                return Err(AppError::Invalid(
                    "the agent is still working in this space".into(),
                ));
            }
            SpaceStatus::Idle | SpaceStatus::Failed => {}
        }
        let mut patch = serde_json::Map::new();
        if let Some(agent) = req.agent {
            patch.insert("agent".into(), serde_json::json!(agent));
            if agent != row.agent {
                // The old agent's: this one starts from its own settings.
                patch.insert("model".into(), serde_json::Value::Null);
                patch.insert("effort".into(), serde_json::Value::Null);
            }
        }
        if let Some(model) = req.model {
            patch.insert("model".into(), serde_json::json!(model));
        }
        if let Some(effort) = req.effort {
            patch.insert("effort".into(), serde_json::json!(effort));
        }
        if let Some(mode) = req.mode {
            patch.insert("mode".into(), serde_json::json!(mode));
        }
        if patch.is_empty() {
            return Ok(row);
        }
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: row.id,
            action: SyncActionCode::C,
            data: Some(serde_json::Value::Object(patch)),
        }])
        .await?;
        self.space_row(&req.space).await
    }

    /// Pinning is this device's own: a mirrored space keeps it here.
    pub async fn set_space_pinned(&self, space: &str, pinned: bool) -> AppResult<Space> {
        let row = self.space_row_any(space).await?;
        if row.pinned == pinned {
            return Ok(row);
        }
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: row.id.clone(),
            action: SyncActionCode::C,
            data: Some(serde_json::json!({ "pinned": pinned })),
        }])
        .await?;
        self.space_row_any(space).await
    }

    /// Turns left `running` by a previous process can never finish
    /// (docs/spaces.md §7 "Crash recovery"). Their worktree keeps whatever
    /// the agent wrote; the next turn or archive checkpoints it. A mirrored
    /// space's turn runs on its host: nothing of it is here to fail.
    pub(crate) async fn fail_interrupted_spaces(&self) {
        let Ok(spaces) = self.local_spaces(None).await else {
            return;
        };
        let now = self.0.deps.clock.now();
        // Turns, and a space's setup, `run` and `check` (docs/config.md).
        let mut actions: Vec<NewAction> = Vec::new();
        for s in spaces.clone() {
            let reaped = self.reap_space_process(&s).await;
            let Some(patch) = crate::usecases::space_hooks::interrupted_patch(&s, now, reaped)
            else {
                continue;
            };
            actions.push(NewAction {
                model: models::SPACE.into(),
                model_id: s.id,
                action: SyncActionCode::C,
                data: Some(patch),
            });
        }
        let _ = self.apply(actions).await;
        self.tasks_after_restart(&spaces).await;
        self.drain_queues_after_restart(&spaces).await;
    }

    /// Reopens a space's branch review by its id (`ensure_open` after a
    /// restart, which already holds `open_lock`): the space knows its fork
    /// point and display names.
    pub(crate) async fn reopen_space_review(&self, pr: &PrId) -> AppResult<()> {
        let space = self
            .local_spaces(None)
            .await?
            .into_iter()
            .find(|s| s.review_pr.as_ref() == Some(pr))
            .ok_or_else(|| AppError::NotFound(format!("space of {pr}")))?;
        self.open_space_review(&space, true).await.map(|_| ())
    }

    /// The review of `base_sha...refs/theodore/spaces/<id>`. Caller holds
    /// `open_lock`.
    async fn open_space_review(&self, space: &Space, group: bool) -> AppResult<OpenPrResponse> {
        self.open_space_review_at(space, group, None).await
    }

    /// `open_space_review`, with `live` (a snapshot no ref points at) as
    /// the head instead of the checkpoint: the diff during a turn
    /// (`space_live_diff`). Its files are the space worktree's own, so no
    /// PR worktree is checked out for it.
    pub(crate) async fn open_space_review_at(
        &self,
        space: &Space,
        group: bool,
        live: Option<&theodore_domain::Sha>,
    ) -> AppResult<OpenPrResponse> {
        let project = self.space_project(space).await?;
        let repo_path = self.ensure_project_cache(&project).await?;
        let refname = space_ref(&space.id);
        let pr_ref = PrRef {
            repo: project.repo.clone(),
            number: stable_hash_u32(&refname) as u64,
            host_id: Some(refname.clone()),
        };
        let (mut detail, revision) = self
            .0
            .deps
            .git
            .describe_branch(
                &repo_path,
                &project.repo,
                pr_ref.number,
                live.map_or(refname.as_str(), |s| s.as_str()),
                space.base_sha.as_str(),
            )
            .await?;
        detail.summary.title = space.name.clone();
        detail.summary.head_ref = space.branch.clone();
        detail.summary.base_ref = space.base.clone();
        let head = detail.summary.head_sha.clone();
        let worktree = match live {
            Some(_) => PathBuf::from(&space.worktree),
            None => self.0.deps.git.worktree(&pr_ref, &head).await?.path,
        };
        let opened = self
            .finish_open_with(pr_ref, detail, revision, repo_path, worktree, group)
            .await?;
        if !group {
            self.carry_grouping(&opened.pr, &opened.head).await;
        }
        Ok(opened)
    }

    /// A space of this device's own. One that runs on another device (a
    /// mirror, docs/fleet.md) is refused, saying where it runs: its
    /// worktree, checkpoints, terminal and commands are the host's.
    /// `space_row_any` reads either.
    pub(crate) async fn space_row(&self, id: &str) -> AppResult<Space> {
        let space = self.space_row_any(id).await?;
        match &space.remote {
            Some(r) => Err(crate::usecases::fleet_follow::runs_elsewhere(r)),
            None => Ok(space),
        }
    }

    pub(crate) async fn space_project(&self, space: &Space) -> AppResult<Project> {
        self.project_row(&space.project)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("project {}", space.project)))
    }

    /// The transcript so far, oldest first, without failed placeholders.
    pub(crate) async fn space_history(&self, space: &Space) -> AppResult<Vec<ChatMessage>> {
        let store = self.0.deps.store.clone();
        let key = space_chat_key(&space.id).0;
        let undone: Vec<&str> = space
            .turn_log
            .iter()
            .filter(|t| t.undone)
            .flat_map(|t| {
                [t.message.as_str(), t.reply.as_str()]
                    .into_iter()
                    .chain(t.steered.iter().map(String::as_str))
            })
            .collect();
        let rows =
            tokio::task::spawn_blocking(move || store.query(models::CHAT_MESSAGE, "pr", &key))
                .await
                .map_err(AppError::join)??;
        let mut messages: Vec<ChatMessage> = rows
            .into_iter()
            .filter_map(|r| serde_json::from_value(r.data).ok())
            .filter(|m: &ChatMessage| m.failed.is_none())
            .filter(|m| m.notice.is_none())
            .filter(|m| !crate::usecases::space_queue::is_queued(m))
            .filter(|m| !undone.contains(&m.id.as_str()))
            .collect();
        messages.sort_by_key(|m| m.at);
        Ok(messages)
    }
}

/// What a send picked for its turn, resolved against the space
/// (`start_turn`), carried into the turn's task for `prepare_turn`.
/// What `start_turn` claimed for the turn: its run id and the handles
/// Stop and a restart's pause reach it by (`RunHandle`).
struct TurnClaim {
    run_id: String,
    cancel: CancellationToken,
    pause: CancellationToken,
}

struct TurnPicks {
    agent: AgentId,
    model: Option<String>,
    effort: Option<String>,
    mode: SpaceMode,
    /// The turn's ask instead of the message as typed (an approved plan).
    prompt: Option<String>,
    /// The device it runs for (`space_hosted_turn`); `None`: the space's own.
    on_behalf: Option<String>,
}

struct Turn {
    /// The agent account it runs on.
    account: theodore_contract::AgentAccount,
    /// The kept process this turn runs on, instead of spawning one.
    live: Option<LiveCli>,
    /// The CLI started it (`live` holds its first events): no message of
    /// ours opened it.
    follow_up: bool,
    /// With `follow_up`: what the reply says it's about.
    from_tasks: Vec<String>,
    /// The device it runs for, with that device's limits
    /// (`space_hosted_turn`); `None`: the space's own (or its hosted) limits.
    on_behalf: Option<String>,
    run_id: String,
    /// Your message that started it.
    message: String,
    space: Space,
    agent: AgentId,
    model: Option<String>,
    /// `None` follows the setting (`AgentDefaults`).
    effort: Option<String>,
    mode: SpaceMode,
    prompt: String,
    /// The agent session this turn continues; `prompt` is then only the
    /// new turn.
    resume: Option<String>,
    /// With `resume`: the transcript-replaying prompt, for when the
    /// session turns out to be gone.
    replay: Option<String>,
    system: String,
    env: Vec<(String, String)>,
    attachments: Vec<AgentAttachment>,
    cwd: PathBuf,
    cancel: CancellationToken,
    /// A restart: the turn ends at the agent's next safe point and is
    /// resumed after it (`space_restart`).
    pause: CancellationToken,
    /// The code tools this turn's `space-tools` lists.
    code: CodeTools,
}

/// The stored session the next turn continues: same agent, same worktree.
fn resumable_session(space: &Space, agent: AgentId, cwd: &Path) -> Option<String> {
    space
        .agent_session
        .as_ref()
        .filter(|s| s.agent == agent && super::code_intel::same_path(Path::new(&s.cwd), cwd))
        .map(|s| s.id.clone())
}

/// What a resumed run fails with when its session no longer exists:
/// Claude Code's result `errors`, Codex's stderr.
const SESSION_GONE: [&str; 2] = ["no conversation found", "no rollout found"];

/// A stopped run's events end once its process is gone (SIGTERM, 5 s, then
/// SIGKILL); this only bounds a runner that never closes them.
const STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(15);
/// How long `interrupt` gets to end the turn before the process is killed.
const INTERRUPT_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// One agent run of a turn, streamed to the UI.
#[derive(Default)]
struct Streamed {
    /// Its text blocks so far; once it ends on a final text, that.
    text: String,
    /// `text` is the run's final text.
    answered: bool,
    /// Deltas of the text block not finished yet.
    partial: String,
    steps: TurnSteps,
    error: Option<String>,
    /// `error` says the resumed session is gone.
    session_gone: bool,
    /// The last session id the run reported.
    session: Option<String>,
    /// The plan a Plan turn handed in (`AgentEvent::Plan`).
    plan: Option<String>,
    /// The turn is over and its process stays for its background tasks.
    live: Option<LiveCli>,
    /// The last usage limit the run reported (`AgentEvent::Limit`).
    limit: Option<theodore_domain::AgentLimit>,
    /// Paused for a restart, and the agent didn't stop in time: killed.
    killed: bool,
    /// The compaction row this run posted last (`space_context`).
    compact: crate::usecases::space_context::CompactNote,
}

/// What a stream starts from when its process was kept: `live`, and the
/// message to write it (a follow-up turn writes nothing).
struct Attach {
    live: LiveCli,
    send: Option<String>,
}

async fn stream_run(
    core: &Core,
    req: AgentRequest,
    cancel: &CancellationToken,
    pause: &CancellationToken,
    run_id: &str,
    space: &str,
    attach: Option<Attach>,
) -> Streamed {
    let agent = req.agent;
    let resumed = req.resume.is_some();
    let cwd = req.cwd.clone();
    let mut out = Streamed::default();
    // A kept process: the message goes down its stdin. A turn it can't
    // take (it just exited) falls through to a new process.
    let attached = match attach {
        Some(Attach { mut live, send }) => {
            let taken = match send {
                Some(text) => hand_over(&mut live, text, cancel, pause).await,
                None => true,
            };
            if taken {
                let events = std::mem::take(&mut live.buffered);
                Some((live, events))
            } else {
                // It just exited: wait for it to go, so the new one isn't a
                // second CLI on the session.
                tracing::info!(
                    space = space,
                    "kept agent process didn't take the turn; starting anew"
                );
                let LiveCli { mut run, .. } = live;
                let _ = tokio::time::timeout(std::time::Duration::from_secs(6), async {
                    while run.events.recv().await.is_some() {}
                })
                .await;
                None
            }
        }
        None => None,
    };
    let (mut run, steer, mut kill, mut pre) = match attached {
        Some((live, events)) => {
            core.steer_run(run_id, Some(live.steer.clone()));
            let LiveCli {
                run, steer, kill, ..
            } = live;
            (run, Some(steer), Some(kill), events)
        }
        None => match core.0.deps.agents.run_steerable(req.clone()).await {
            Ok((run, steer)) => {
                // "Send now" writes into this run while it works.
                core.steer_run(run_id, steer.clone());
                (run, steer, None, Vec::new())
            }
            Err(e) => {
                out.error = Some(e.to_string());
                return out;
            }
        },
    };
    let mut live = LiveRun::new(run_id, agent);
    let mut payloads = ToolPayloads::new(run_id, space);
    let _unsteer = Unsteer { core, run: run_id };
    // Stopped: the turn goes on until the process is gone, so its checkpoint
    // has the last writes and nothing starts on top of a dying agent.
    let mut give_up: Option<tokio::time::Instant> = None;
    // Stopped by `interrupt`, so the turn ends and its tasks don't.
    let mut interrupting = false;
    let mut lingering = false;
    pre.reverse();
    loop {
        tokio::select! {
            _ = cancel.cancelled(), if give_up.is_none() => {
                let tasks_running = core
                    .space_row(space)
                    .await
                    .map(|s| s.background_tasks.iter().any(|t| {
                        t.status == theodore_contract::BackgroundTaskStatus::Running
                    }))
                    .unwrap_or(false);
                match (&steer, tasks_running) {
                    (Some(steer), true) => {
                        interrupting = true;
                        let steer = steer.clone();
                        tokio::spawn(async move { steer.interrupt().await });
                        give_up = Some(tokio::time::Instant::now() + INTERRUPT_WAIT);
                    }
                    _ => {
                        run.cancel.cancel();
                        give_up = Some(tokio::time::Instant::now() + STOP_WAIT);
                    }
                }
            }
            // A restart (`space_restart`): the agent ends its turn at its
            // next safe point (its control message), and is resumed after.
            // A CLI without one (Codex, Gemini) gets the signal instead.
            _ = pause.cancelled(), if give_up.is_none() => {
                match &steer {
                    Some(steer) => {
                        interrupting = true;
                        let steer = steer.clone();
                        tokio::spawn(async move { steer.interrupt().await });
                        give_up = Some(tokio::time::Instant::now() + core.pause_wait());
                    }
                    None => {
                        out.killed = true;
                        run.cancel.cancel();
                        give_up = Some(tokio::time::Instant::now() + STOP_WAIT);
                    }
                }
            }
            _ = tokio::time::sleep_until(give_up.unwrap_or_else(tokio::time::Instant::now)),
                if give_up.is_some() =>
            {
                if interrupting {
                    // It didn't take the interrupt: the old way, tasks and all.
                    interrupting = false;
                    out.killed = true;
                    run.cancel.cancel();
                    give_up = Some(tokio::time::Instant::now() + STOP_WAIT);
                    continue;
                }
                tracing::warn!(
                    error.code = "space.stop_timed_out",
                    agent = agent.as_str(),
                    "a stopped agent's events didn't end in time"
                );
                break;
            }
            event = recv_with_buffered(&mut run.events, &mut pre) => {
                let Some(event) = event else { break };
                if matches!(event, AgentEvent::Lingering) {
                    lingering = true;
                    continue;
                }
                // How its process ended isn't the turn's answer; a turn
                // stopped by `interrupt` reports normally and stays.
                if give_up.is_some()
                    && !interrupting
                    && matches!(event, AgentEvent::Done { .. } | AgentEvent::Error { .. })
                {
                    continue;
                }
                let event = with_worktree_paths(event, &cwd);
                // A stored secret's value reads `••••$NAME` from here on:
                // the tool payloads, the live view, the steps, the reply.
                let event = crate::usecases::secret_mask::mask_event(event);
                if matches!(event, AgentEvent::BackgroundTasks { .. }
                    | AgentEvent::TaskStarted { .. }
                    | AgentEvent::TaskStatus { .. }
                    | AgentEvent::TaskEnded { .. })
                {
                    core.note_task_event(space, run_id, Some(run_id), &event).await;
                    continue;
                }
                // Before the row hears of it: an open row re-reads on the news.
                payloads.record(core, &event).await;
                // Quiet because it waits on your answer, not stuck.
                if !(event == AgentEvent::Stalled && core.asking(run_id)) {
                    live.show(core, &event);
                }
                out.steps.record(&event);
                core.note_context_event(space, agent, &event, &mut out.compact)
                    .await;
                match event {
                    AgentEvent::Text { text: t } => {
                        // The whole block: it replaces its own deltas.
                        out.partial.clear();
                        push_block(&mut out.text, &t);
                        core.note_live_text(space, &out.text, &out.partial);
                    }
                    AgentEvent::TextDelta { text: t } => {
                        out.partial.push_str(&t);
                        core.note_live_text(space, &out.text, &out.partial);
                    }
                    AgentEvent::Session { id } => out.session = Some(id),
                    AgentEvent::Plan { text } => out.plan = Some(text),
                    AgentEvent::Done { final_text, .. } => {
                        if !final_text.is_empty() {
                            out.text = final_text;
                            out.answered = true;
                            out.partial.clear();
                        }
                        break;
                    }
                    // The CLI's answer to our own interrupt: a stop, not a failure.
                    AgentEvent::Error { .. } if interrupting => break,
                    AgentEvent::Error { message, stderr_tail } => {
                        let said = format!("{message}\n{stderr_tail}").to_lowercase();
                        out.session_gone = resumed && SESSION_GONE.iter().any(|m| said.contains(m));
                        // The agent hears about its own crash next turn; not
                        // about a usage limit (the space goes on elsewhere),
                        // its servers being out of reach or signing it out,
                        // which only the user can fix.
                        if !out.session_gone
                            && out.limit.is_none()
                            && theodore_ports::offline_message_in(&message).is_none()
                            && theodore_ports::signed_out_message_in(&message).is_none()
                        {
                            core.note_space_error_by_id(
                                space,
                                "agent.crashed",
                                &crash_note(agent, &message, &stderr_tail),
                            )
                            .await;
                        }
                        out.error = Some(message);
                        break;
                    }
                    AgentEvent::Thinking { .. }
                    | AgentEvent::TextStart
                    | AgentEvent::Nested { .. }
                    | AgentEvent::ToolCall { .. }
                    | AgentEvent::ToolResult { .. }
                    | AgentEvent::ToolDetail { .. }
                    | AgentEvent::Stalled
                    | AgentEvent::Context { .. }
                    | AgentEvent::Compacted { .. }
                    | AgentEvent::CompactSummary { .. }
                    | AgentEvent::Usage { .. } => {}
                    AgentEvent::Limit { limit } => {
                        let account = req
                            .account
                            .as_ref()
                            .map_or(DEFAULT_ACCOUNT, |a| a.id.as_str());
                        core.note_agent_limit(agent, account, limit.clone()).await;
                        out.limit = Some(limit);
                    }
                    // Handled above.
                    AgentEvent::BackgroundTasks { .. }
                    | AgentEvent::TaskStarted { .. }
                    | AgentEvent::TaskStatus { .. }
                    | AgentEvent::TaskEnded { .. }
                    | AgentEvent::Lingering
                    | AgentEvent::FollowUp
                    | AgentEvent::TasksCapped
                    | AgentEvent::ControlResponse { .. } => {}
                }
            }
        }
    }
    // A paused turn keeps no process: the restart ends it anyway, and its
    // session is what the next launch resumes.
    if lingering
        && !pause.is_cancelled()
        && let Some(steer) = steer.clone()
    {
        out.live = Some(LiveCli {
            kill: kill
                .take()
                .unwrap_or_else(|| KillOnDrop(run.cancel.clone())),
            run,
            steer,
            key: CliKey {
                account: req
                    .account
                    .as_ref()
                    .map_or_else(|| DEFAULT_ACCOUNT.to_string(), |a| a.id.clone()),
                agent,
                model: req.model.clone(),
                effort: req.effort.clone(),
                mode: match req.mode {
                    AgentMode::ReadOnly | AgentMode::Answer => SpaceMode::Ask,
                    AgentMode::Edit => SpaceMode::Edit,
                    AgentMode::Run => SpaceMode::Run,
                    AgentMode::Plan => SpaceMode::Plan,
                },
                // Set by the turn (`drive_turn`), which knows whom it runs for.
                on_behalf: None,
            },
            mcp: req.mcp.clone(),
            cwd,
            last_run: run_id.to_string(),
            // Anything read past this turn's end: reversed back to arrival.
            buffered: pre.into_iter().rev().collect(),
        });
    }
    payloads.finish(core).await;
    core.clear_live_text(space);
    // Cut off mid-block (Stop): the deltas are all there is of it.
    let partial = std::mem::take(&mut out.partial);
    out.steps.record_cut_off(&partial);
    push_block(&mut out.text, &partial);
    out
}

/// Writes a turn's message into a kept process, reading what it says in
/// the meantime into `live.buffered`. Not reading would deadlock: a
/// background subagent fills the event channel, the runner waits to send
/// into it and never writes the message, and the turn waits for that write
/// without ever looking at Stop (docs/spaces.md "Stop"). `true` once it
/// took the message, or once the turn is stopped or paused meanwhile (the
/// turn then ends it as any stop does); `false` when the process is gone.
async fn hand_over(
    live: &mut LiveCli,
    text: String,
    cancel: &CancellationToken,
    pause: &CancellationToken,
) -> bool {
    let steer = live.steer.clone();
    let send = steer.send(text);
    tokio::pin!(send);
    let mut open = true;
    loop {
        tokio::select! {
            taken = &mut send => return taken,
            event = live.run.events.recv(), if open => match event {
                Some(event) => live.buffered.push(event),
                None => open = false,
            },
            _ = cancel.cancelled() => return true,
            _ = pause.cancelled() => return true,
        }
    }
}

/// The next of `buffered` (reversed: oldest last), or of the stream.
async fn recv_with_buffered(
    events: &mut tokio::sync::mpsc::Receiver<AgentEvent>,
    buffered: &mut Vec<AgentEvent>,
) -> Option<AgentEvent> {
    match buffered.pop() {
        Some(e) => Some(e),
        None => events.recv().await,
    }
}

/// Blocks read as paragraphs, not as one run-on line.
fn push_block(text: &mut String, block: &str) {
    if !text.is_empty() && !block.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str(block);
}

/// A tool call's path as shown: relative to the worktree, whose own directory
/// (the space's id) means nothing to a reader. `/tmp` paths come back as
/// `/private/tmp` on macOS.
fn with_worktree_paths(event: AgentEvent, cwd: &Path) -> AgentEvent {
    if let AgentEvent::Nested { parent, event } = event {
        return AgentEvent::Nested {
            parent,
            event: Box::new(with_worktree_paths(*event, cwd)),
        };
    }
    let AgentEvent::ToolCall {
        id,
        name,
        mut input,
    } = event
    else {
        return event;
    };
    let root = cwd.display().to_string();
    let private = format!("/private{root}");
    for key in ["file_path", "path", "notebook_path", "file"] {
        let Some(path) = input.get(key).and_then(serde_json::Value::as_str) else {
            continue;
        };
        // The worktree itself (a search over all of it): no "where" to say,
        // rather than its internal path under the data dir.
        if [root.as_str(), private.as_str()]
            .iter()
            .any(|r| path.trim_end_matches('/') == r.trim_end_matches('/'))
        {
            if let Some(obj) = input.as_object_mut() {
                obj.remove(key);
            }
            continue;
        }
        let relative = [root.as_str(), private.as_str()]
            .iter()
            .find_map(|r| path.strip_prefix(r)?.strip_prefix('/'))
            .map(str::to_string);
        if let Some(relative) = relative {
            input[key] = serde_json::Value::String(relative);
        }
    }
    AgentEvent::ToolCall { id, name, input }
}

/// Nothing more is steered into a run once its events stop.
struct Unsteer<'a> {
    core: &'a Core,
    run: &'a str,
}

impl Drop for Unsteer<'_> {
    fn drop(&mut self) {
        self.core.unsteer_run(self.run);
    }
}

/// The turn lets go of its run handle. Gone already: Stop took it, after
/// the turn last looked at its cancel token — a stop all the same, so its
/// queue is held instead of sent. The reply stays a whole one: the agent
/// had finished by then, and the queue's note says you pressed Stop, not
/// that the turn stopped.
async fn release_run(core: &Core, run_id: &str, end: TurnEnd) -> TurnEnd {
    match core.0.runs.write().await.remove(run_id) {
        Some(_) => end,
        None => TurnEnd::Interrupted("stopped"),
    }
}

async fn drive_turn(core: &Core, turn: Turn) {
    let Turn {
        account,
        live: attach,
        follow_up,
        on_behalf,
        from_tasks,
        run_id,
        message,
        space,
        agent,
        model,
        effort,
        mode,
        prompt,
        resume,
        replay,
        system,
        env,
        attachments,
        cwd,
        cancel,
        pause,
        code,
    } = turn;
    // The space's commands as tools, for this turn only.
    // A kept process keeps its endpoint: it now serves this turn (its mode
    // is the process's, `CliKey`).
    // Hosted here for another device, or this turn runs for one
    // (`space_hosted_turn`): no user MCP servers either (that device's
    // trust doesn't reach the user's own connectors).
    let hosted = core.fleet_hosts_local(&space.id).await || on_behalf.is_some();
    let fleet_tools = if hosted {
        crate::deps::FleetTools::Hosted
    } else {
        crate::deps::FleetTools::Steer
    };
    let mcp = match &attach {
        Some(live) => {
            if let (Some(tools), Some(mcp)) = (&core.0.deps.tools, &live.mcp) {
                tools.rebind(mcp, &run_id);
            }
            live.mcp.clone()
        }
        None => core
            .0
            .deps
            .tools
            .as_ref()
            .map(|t| t.register_space(&run_id, &space.id, agent, code, mode, fleet_tools)),
    };
    let mut tools_guard = crate::usecases::agents::ToolsGuard {
        core,
        mcp: mcp.clone(),
    };
    let resumed = resume.is_some();
    // The model this run gets, the setting's default filled in here: the
    // reply records what ran, whatever the setting says later.
    let model = crate::agent_defaults::run_model(&core.0.deps.store, agent, model).await;
    let ran_model = model.clone();
    let effort = crate::agent_defaults::run_effort(&core.0.deps.store, agent, effort).await;
    let ran_effort = effort.clone();
    let ran_account = Some(account.id.clone());
    let mut req = AgentRequest {
        agent,
        prompt,
        system: Some(system),
        cwd: cwd.clone(),
        mode: match mode {
            SpaceMode::Ask => AgentMode::ReadOnly,
            SpaceMode::Edit => AgentMode::Edit,
            SpaceMode::Run => AgentMode::Run,
            SpaceMode::Plan => AgentMode::Plan,
        },
        mcp,
        model,
        effort,
        stall_after_ms: core.stall_after_ms().await,
        run_caps: core.run_caps().await,
        env,
        user_mcp: !hosted && core.user_mcp_allowed().await,
        attachments,
        resume,
        stream_text: true,
        fork_session: false,
        account: Some(crate::usecases::agent_accounts::account_ref(&account)),
    };
    let started = std::time::Instant::now();
    tracing::info!(
        space = %space.id,
        agent = agent.as_str(),
        model = ran_model.as_deref().unwrap_or("default"),
        effort = ran_effort.as_deref().unwrap_or("default"),
        mode = crate::usecases::telemetry::wire_str(&mode),
        resumed,
        "space turn started"
    );
    // The diff follows the agent's edits while it works (no checkpoints).
    let live = crate::usecases::space_live_diff::start(core, &space.id, &cwd);
    let attach = attach.map(|live| Attach {
        live,
        send: (!follow_up).then(|| req.prompt.clone()),
    });
    let mut streamed = stream_run(
        core,
        req.clone(),
        &cancel,
        &pause,
        &run_id,
        &space.id,
        attach,
    )
    .await;
    // Paused for a restart: cut like a stop, resumed by the next launch.
    let paused = pause.is_cancelled();
    let session_gone = streamed.session_gone && !cancel.is_cancelled() && !paused;
    if session_gone && let Some(replay) = replay {
        // The CLI lost it (cleaned up, another machine): once more as a new
        // session that hears the transcript.
        tracing::info!(
            space = %space.id,
            agent = agent.as_str(),
            "agent session gone, replaying the transcript"
        );
        req.resume = None;
        req.prompt = replay;
        streamed = stream_run(core, req, &cancel, &pause, &run_id, &space.id, None).await;
    }
    let killed = streamed.killed;
    let mut kept = streamed.live.take();
    // A process kept from this turn serves only turns with its limits.
    if let Some(k) = kept.as_mut() {
        k.key.on_behalf = on_behalf.clone();
    }
    // No kept process means its tasks went with it. (A kept one stays.)
    if kept.is_none() {
        core.process_gone(&space.id, false).await;
    }
    let Streamed {
        text,
        answered,
        steps,
        mut error,
        session,
        plan,
        limit,
        ..
    } = streamed;
    // Questions still waiting go with the run that asked them.
    core.end_space_questions(&run_id);
    // A Plan turn's reply is its plan (the card's text, and what a later
    // turn's replayed transcript carries).
    let plan = (mode == SpaceMode::Plan && error.is_none() && !cancel.is_cancelled() && !paused)
        .then(|| crate::usecases::space_plan::plan_of(plan, &text))
        .flatten();
    // Without a final text the blocks are the reply, unless a plan took over.
    let blocks = (!answered).then(|| text.clone());
    let text = plan.clone().unwrap_or(text);
    // A plan shows as the reply, even when its blocks are all it is.
    let told_apart = plan.is_some() || blocks.as_ref() != Some(&text);
    let (activity, text_in_steps) = steps.finish(told_apart.then_some(text.as_str()));
    // The session this turn ran in is the one the next turn continues. A
    // resumed run that reported none (it failed to start) leaves it as is;
    // a new one that reported none (Gemini) means there is none to continue.
    let agent_session = match session {
        Some(id) => Some(theodore_contract::AgentSession {
            agent,
            id,
            cwd: cwd.display().to_string(),
            account: ran_account.clone(),
        }),
        None if resumed && !session_gone => space.agent_session.clone(),
        None => None,
    };
    // The agent is done: its token goes before the after-turn check (a
    // kept process holds on to it), and the live diff stops before the real
    // checkpoint replaces it.
    if kept.is_some() {
        tools_guard.mcp = None;
    }
    drop(tools_guard);
    let shown_live = live.stop().await;
    // Stopped by you, or paused for a restart: the same cut, told apart in
    // the reply and the turn log.
    let cancelled = cancel.is_cancelled() || paused;
    let ms = started.elapsed().as_millis() as u64;
    if let (Some(e), false) = (&error, cancelled)
        && theodore_ports::offline_message_in(e).is_some()
    {
        // The agent's servers were out of reach: the network, not a bug.
        tracing::info!(
            error.code = theodore_ports::AGENT_OFFLINE_CODE,
            space = %space.id,
            agent = agent.as_str(),
            duration_ms = ms,
            "space turn couldn't reach the agent"
        );
    } else if let (Some(e), false) = (&error, cancelled)
        && theodore_ports::signed_out_message_in(e).is_some()
    {
        // The agent has no credentials: the user's to fix, not a bug.
        tracing::info!(
            error.code = theodore_ports::AGENT_SIGNED_OUT_CODE,
            space = %space.id,
            agent = agent.as_str(),
            duration_ms = ms,
            "space turn couldn't sign in to the agent"
        );
        core.fleet_agent_signed_out(agent).await;
    } else if let (Some(e), false) = (&error, cancelled) {
        tracing::warn!(
            error.code = "space.turn_failed",
            space = %space.id,
            agent = agent.as_str(),
            duration_ms = ms,
            error = %e,
            "space turn failed"
        );
    }
    if paused {
        // The CLI's answer to the interrupt is no failure of the turn.
        error = Some(crate::usecases::space_restart::PAUSED_FOR_RESTART.into());
    } else if cancelled && error.is_none() {
        error = Some("stopped".into());
    }

    // Whatever the agent wrote is kept, even on a failed or stopped turn.
    let turn_no = space.turns + 1;
    let suffix = if paused {
        " (paused for the restart)"
    } else if cancelled {
        " (stopped)"
    } else if error.is_some() {
        " (failed)"
    } else {
        ""
    };
    // While an update from base resolves, Theodore commits its merge here.
    let saved = crate::usecases::space_update::turn_checkpoint(
        core,
        &space,
        &cwd,
        &format!("{}: turn {turn_no}{suffix}", space.name),
    )
    .await;
    // A rebase or conflict left in the worktree: the answer stands, the
    // snapshot waits for the next turn, and the space says why.
    let mut skipped = None;
    let checkpoint = match saved.result {
        Ok(cp) => {
            core.note_checkpoint(&space.id);
            Some(cp)
        }
        Err(theodore_ports::GitError::Busy(busy)) => {
            skipped = Some(
                saved
                    .skipped
                    .unwrap_or_else(|| format!("checkpoint skipped: {busy}")),
            );
            None
        }
        Err(e) => {
            core.note_space_error(
                &space,
                "space.checkpoint_failed",
                &format!("the last checkpoint failed: {e}"),
            );
            error.get_or_insert_with(|| format!("checkpoint failed: {e}"));
            None
        }
    };

    // The agent merged the base in itself (no Update): the space moves onto
    // that merge-base now, as an update would have, so the diff and the
    // "Base moved" count follow; Undo of the turn brings the old base back
    // (`base_before`). Not while an update resolves: its completion owns
    // the base.
    let base_moved = match &checkpoint {
        Some(cp) if saved.patch.is_none() && space.updating.is_none() => {
            core.base_merged_in_offline(&space, &cp.sha).await
        }
        _ => None,
    };
    if let Some(base) = &base_moved {
        tracing::info!(
            space = %space.id,
            base = %space.base,
            from = %space.base_sha,
            to = %base,
            "the turn merged the base in: the space is on its new tip"
        );
    }

    // A merge's turn holds the base's changes too: not what the agent did.
    let changed_files = match &checkpoint {
        Some(cp) if cp.sha != space.head_sha && saved.base_before.is_none() => {
            crate::usecases::turn_steps::changed_files(core, &cwd, &space.head_sha, &cp.sha).await
        }
        _ => Vec::new(),
    };
    // After the checkpoint: one that failed fails the turn.
    let outcome = match (cancelled, &error) {
        (true, _) if paused => "paused",
        (true, _) => "stopped",
        (false, Some(_)) => "failed",
        (false, None) => "ok",
    };
    let tools = crate::usecases::telemetry::tool_calls(&activity);
    theodore_telemetry::product(theodore_telemetry::ProductEvent::SpaceTurn {
        ms,
        mode: crate::usecases::telemetry::wire_str(&mode),
        ok: outcome == "ok",
        turn: theodore_telemetry::product::TurnFacts::new(
            agent.as_str(),
            (ran_model.as_deref(), true),
            ran_effort.as_deref(),
            outcome,
            Some(ms),
            (tools, changed_files.len() as u32),
        ),
    });
    tracing::info!(
        space = %space.id,
        agent = agent.as_str(),
        model = ran_model.as_deref().unwrap_or("default"),
        outcome,
        duration_ms = ms,
        tools,
        files = changed_files.len(),
        "space turn finished"
    );
    let key = space_chat_key(&space.id);
    let reply = ChatMessage {
        client_id: None,
        id: uuid::Uuid::new_v4().to_string(),
        pr: key,
        author: Author::Agent(agent),
        // Stopped or failed: what it had written stays, above why it ended.
        text,
        refs: vec![],
        at: core.0.deps.clock.now(),
        failed: error.clone(),
        from_tasks,
        attachments: vec![],
        queued: None,
        activity,
        duration_ms: Some(ms),
        changed_files,
        model: ran_model,
        model_resolved: true,
        text_in_steps,
        run: Some(run_id.clone()),
        effort: ran_effort,
        effort_resolved: true,
        mode: Some(mode),
        from_space: None,
        notice: None,
        mentions: vec![],
    };
    let head = checkpoint.as_ref().map(|cp| cp.sha.clone());
    let changed = head.as_ref().is_some_and(|h| *h != space.head_sha);
    // `check` (docs/config.md) is part of the turn: the space stays
    // running, and Stop stops it too.
    let checking = changed && !cancelled && core.has_check(&space).await;
    let status = if (error.is_some() && !cancelled) || skipped.is_some() {
        SpaceStatus::Failed
    } else {
        SpaceStatus::Idle
    };
    let space_error = match (cancelled, &error) {
        (false, Some(e)) => Some(e.clone()),
        _ => skipped.clone(),
    };
    let mut patch = serde_json::json!({
        "status": if checking { SpaceStatus::Running } else { status },
        "run": if checking { Some(run_id.clone()) } else { None },
        "turns": turn_no,
        "error": space_error,
        "agent_session": agent_session,
        // The tracker is the turn's: it goes when the agent is done.
        "progress": null,
        "question": null,
        "updated_at": core.0.deps.clock.now(),
    });
    if let Some(extra) = saved.patch {
        crate::usecases::space_update::merge_fields(&mut patch, extra);
    }
    if let Some(base) = &base_moved {
        patch["base_sha"] = serde_json::json!(base);
    }
    if paused {
        // The marker `pause_for_restart` wrote, now with whether the agent
        // had to be killed; a turn paused only in its `check` had finished:
        // nothing to resume.
        let marker = core
            .space_row(&space.id)
            .await
            .ok()
            .and_then(|s| s.restart_pause);
        patch["restart_pause"] = match marker {
            Some(mut m) => {
                m.killed = killed;
                m.session = agent_session.clone();
                serde_json::json!(m)
            }
            None => serde_json::Value::Null,
        };
    }
    if let Some(cp) = &checkpoint {
        patch["head_sha"] = serde_json::json!(cp.sha);
        patch["worktree_head"] = serde_json::json!(cp.head);
        // Nothing else writes the log while a turn runs (undo is refused),
        // but read it fresh rather than trust the snapshot from the send.
        let mut log = core
            .space_row(&space.id)
            .await
            .map(|s| s.turn_log)
            .unwrap_or_else(|_| space.turn_log.clone());
        log.push(SpaceTurn {
            // A reply the CLI wrote on its own opens its turn itself.
            message: if follow_up { reply.id.clone() } else { message },
            reply: reply.id.clone(),
            before: space.head_sha.clone(),
            after: cp.sha.clone(),
            undone: false,
            steered: core.take_steered(&run_id),
            check: checking.then(|| theodore_contract::SpaceCheck {
                status: theodore_contract::SpaceCheckStatus::Running,
                exit_code: None,
                timed_out: false,
                output: vec![],
                started_at: core.0.deps.clock.now(),
                finished_at: None,
            }),
            base_before: saved
                .base_before
                .clone()
                .or_else(|| base_moved.as_ref().map(|_| space.base_sha.clone())),
            plan,
            before_head: space.worktree_head.clone(),
            after_head: Some(cp.head.clone()),
            reverted: vec![],
            stopped: cancelled,
        });
        patch["turn_log"] = serde_json::json!(log);
    }
    let mut actions = Vec::new();
    if let Ok(data) = serde_json::to_value(&reply) {
        actions.push(NewAction {
            model: models::CHAT_MESSAGE.into(),
            model_id: reply.id.clone(),
            action: SyncActionCode::I,
            data: Some(data),
        });
    }
    actions.push(NewAction {
        model: models::SPACE.into(),
        model_id: space.id.clone(),
        action: SyncActionCode::C,
        data: Some(patch),
    });
    // Stopped (the checkpoint took a while: maybe just now), failed, or its
    // checkpoint skipped: whatever is queued waits for you, and the next turn
    // doesn't clear what the space says about it.
    // Cut off by its account's usage limit: another account (or agent)
    // takes over, or the space waits for the reset (`space_limits`).
    let limit_hit = limit
        .filter(|l| l.status == theodore_domain::LimitStatus::Limited)
        .filter(|_| error.is_some() && !cancel.is_cancelled());
    let end = if paused {
        TurnEnd::Paused
    } else if cancel.is_cancelled() {
        TurnEnd::Interrupted("stopped")
    } else if limit_hit.is_some() {
        TurnEnd::Limited
    } else if error.is_some() {
        TurnEnd::Interrupted("failed")
    } else if skipped.is_some() {
        TurnEnd::Interrupted("checkpoint_skipped")
    } else {
        TurnEnd::Done
    };
    // The audit's record of the turn: what ran and its tool calls by name.
    if core.team_active_org().is_some() {
        let mut ran = space.clone();
        ran.agent = agent;
        ran.model = reply.model.clone();
        ran.effort = reply.effort.clone();
        ran.mode = mode;
        let tools = crate::usecases::team_audit::tool_counts(&reply.activity);
        core.team_audit_space(
            &ran,
            theodore_domain::team::AuditKind::Turn,
            None,
            Some(tools),
        )
        .await;
    }
    let mut kept = kept;
    if checking {
        let _ = core.apply(actions).await;
        if let Some(live) = kept.take() {
            core.park_cli(&space.id, live);
        }
    } else {
        let end = release_run(core, &run_id, end).await;
        core.end_turn(&space.id, actions, end, kept.take()).await;
    }

    if changed && let Some(after) = &head {
        core.spawn_space_code_changed(cwd.clone(), space.head_sha.clone(), after.clone());
    }
    if changed || shown_live {
        // The live diff follows the new checkpoint; grouping waits for Review.
        if let Err(e) = core
            .space_review(SpaceReviewRequest {
                space: space.id.clone(),
                group: false,
            })
            .await
        {
            core.emit(Ephemeral::Toast {
                level: ToastLevel::Warn,
                text: format!("{}: diff refresh failed: {e}", space.name),
            });
        }
        // Mirroring into a local folder (docs/spaces.md "Mirror into a
        // local folder") re-syncs here, after every turn; a no-op for the
        // common case of a space that doesn't mirror.
        core.sync_mirror_after_turn(&space).await;
    }

    // Whatever git did in the worktree this turn (a branch, a push, a PR the
    // agent opened itself) is read, not told (docs/spaces.md "Agents run any
    // git command"). Bounded: the remote may be slow.
    if !checking {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            core.observe_space_git(&space.id, true),
        )
        .await;
    }
    #[cfg(test)]
    core.0.turn_observed.send_modify(|n| *n += 1);

    if checking {
        // A restart during the check stops the check; the agent had
        // finished, so there is nothing to resume: the marker goes.
        let check_cancel = cancel.child_token();
        let stop_check = {
            let (pause, check_cancel) = (pause.clone(), check_cancel.clone());
            tokio::spawn(async move {
                pause.cancelled().await;
                check_cancel.cancel();
            })
        };
        let check = core.run_check(&space, check_cancel).await;
        stop_check.abort();
        let paused_in_check = pause.is_cancelled();
        // A failing check isn't a failed turn: the next one hears it. Stop
        // during the check is a stop.
        let end = if paused_in_check {
            TurnEnd::Paused
        } else if cancel.is_cancelled() {
            TurnEnd::Interrupted("stopped")
        } else {
            end
        };
        let end = release_run(core, &run_id, end).await;
        let mut log = core
            .space_row(&space.id)
            .await
            .map(|s| s.turn_log)
            .unwrap_or_default();
        if let Some(t) = log.iter_mut().rev().find(|t| t.reply == reply.id) {
            t.check = check;
        }
        let mut patch = serde_json::json!({
            "status": status,
            "run": null,
            "turn_log": log,
            "updated_at": core.0.deps.clock.now(),
        });
        if paused_in_check {
            patch["restart_pause"] = serde_json::Value::Null;
        }
        core.end_turn(
            &space.id,
            vec![NewAction {
                model: models::SPACE.into(),
                model_id: space.id.clone(),
                action: SyncActionCode::C,
                data: Some(patch),
            }],
            end,
            None,
        )
        .await;
    }

    if let Some(hit) = limit_hit {
        core.after_limit_boxed(&space.id, &account, hit.resets_at)
            .await;
    }
}

/// `agents.claude.effort = "ultracode"` (Claude only, spaces only): the
/// keyword opens the turn's prompt, so Claude Code works it with several
/// agents. The run itself goes at `--effort max` (`claude.rs`).
const ULTRACODE: &str = "ultracode";

fn with_ultracode(prompt: String, on: bool) -> String {
    if on {
        format!("{ULTRACODE}\n\n{prompt}")
    } else {
        prompt
    }
}

/// What the agent is told about its own process failing: the message and
/// the last line of stderr (docs/spaces.md "Theodore's errors reach the
/// agent"; `space_errors` redacts and cuts the line).
fn crash_note(agent: AgentId, message: &str, stderr_tail: &str) -> String {
    let last = stderr_tail
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    match last {
        "" => format!("the previous {} run failed: {message}", agent.as_str()),
        last if message.contains(last) => {
            format!("the previous {} run failed: {message}", agent.as_str())
        }
        last => format!(
            "the previous {} run failed: {message} (stderr: {last})",
            agent.as_str()
        ),
    }
}

/// A failing `check` after the last turn goes into the next prompt, so
/// the agent sees what broke.
fn with_failed_check(space: &Space, prompt: String) -> String {
    let failed = space
        .turn_log
        .iter()
        .rev()
        .find(|t| !t.undone && t.reverted.is_empty())
        .and_then(|t| t.check.as_ref())
        .filter(|c| c.status == theodore_contract::SpaceCheckStatus::Failed);
    match failed {
        None => prompt,
        Some(c) => format!(
            "The project's check failed after your last turn. Its last output:\n```\n{}\n```\n\n{prompt}",
            c.output.join("\n")
        ),
    }
}

fn to_json<T: serde::Serialize>(v: &T) -> AppResult<serde_json::Value> {
    serde_json::to_value(v).map_err(|e| AppError::Invalid(e.to_string()))
}

/// 12 hex chars: short enough for a path, unique enough per machine.
fn new_space_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

/// `true` for a space review's `PrRef::host_id`.
pub(crate) fn is_space_ref(host_id: &str) -> bool {
    host_id.starts_with(SPACE_REF_PREFIX)
}

/// What a space's instant name is made of: the goal, or, with none (a
/// branch or PR started without a note), what the start resolved to.
/// Without either, an empty seed, which `slug` turns into "space".
pub(crate) fn name_seed<'a>(goal: &'a str, started_as: Option<&'a str>) -> &'a str {
    if goal.trim().is_empty() {
        started_as.unwrap_or("")
    } else {
        goal
    }
}

/// The first few words of `text`, lowercased and dash-joined:
/// "Retry the export on 429s!" → "retry-the-export-on-429s". Cyrillic is
/// transliterated ("исправить логин" → "ispravit-login") and accented
/// Latin loses its accents; any other script separates words, and a goal
/// with nothing left is "space".
pub(crate) fn slug(text: &str) -> String {
    let ascii: String = text.chars().map(to_ascii).collect();
    let words: Vec<String> = ascii
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(5)
        .map(|w| w.to_ascii_lowercase())
        .collect();
    let s = words.join("-");
    let s: String = s.chars().take(40).collect();
    let s = s.trim_end_matches('-').to_string();
    if s.is_empty() { "space".into() } else { s }
}

/// One character of a goal as ASCII: itself, a transliteration, or a
/// space (a word break) for anything without one.
fn to_ascii(c: char) -> std::borrow::Cow<'static, str> {
    use std::borrow::Cow;
    if c.is_ascii() {
        return Cow::Owned(c.to_string());
    }
    let lower: char = c.to_lowercase().next().unwrap_or(c);
    let t: &'static str = match lower {
        // Russian (GOST-like, the way people type names), plus the
        // Ukrainian and Belarusian letters.
        'а' => "a",
        'б' => "b",
        'в' => "v",
        'г' => "g",
        'ґ' => "g",
        'д' => "d",
        'е' | 'ё' | 'э' | 'є' => "e",
        'ж' => "zh",
        'з' => "z",
        'и' | 'і' => "i",
        'ї' => "yi",
        'й' => "y",
        'к' => "k",
        'л' => "l",
        'м' => "m",
        'н' => "n",
        'о' => "o",
        'п' => "p",
        'р' => "r",
        'с' => "s",
        'т' => "t",
        'у' => "u",
        'ў' => "u",
        'ф' => "f",
        'х' => "kh",
        'ц' => "ts",
        'ч' => "ch",
        'ш' => "sh",
        'щ' => "shch",
        'ъ' | 'ь' => "",
        'ы' => "y",
        'ю' => "yu",
        'я' => "ya",
        // Latin with diacritics.
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => "a",
        'æ' => "ae",
        'ç' | 'ć' | 'č' => "c",
        'ď' | 'đ' | 'ð' => "d",
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' | 'ě' => "e",
        'ğ' => "g",
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' | 'ı' => "i",
        'ł' | 'ľ' | 'ĺ' => "l",
        'ñ' | 'ń' | 'ň' => "n",
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => "o",
        'œ' => "oe",
        'ř' | 'ŕ' => "r",
        'ś' | 'š' | 'ş' | 'ș' => "s",
        'ß' => "ss",
        'ť' | 'ţ' | 'ț' => "t",
        'þ' => "th",
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' | 'ų' => "u",
        'ý' | 'ÿ' => "y",
        'ź' | 'ż' | 'ž' => "z",
        _ => " ",
    };
    Cow::Borrowed(t)
}

/// `name`, or `name-2`, `name-3`… — the first one no space in `taken` has.
pub(crate) fn unique_name(name: &str, taken: &[&str]) -> String {
    if !taken.contains(&name) {
        return name.to_string();
    }
    (2..)
        .map(|n| format!("{name}-{n}"))
        .find(|candidate| !taken.contains(&candidate.as_str()))
        .expect("an unbounded range has a free suffix")
}

/// A conservative subset of `git check-ref-format --branch`.
pub(crate) fn is_valid_branch(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with(['-', '/', '.'])
        && !name.ends_with(['/', '.'])
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("@{")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))
}

/// Told to the agent when its turn has the `space-tools` server.
pub(crate) const SPACE_TOOLS_PROMPT: &str = "Theodore's space-tools MCP server runs this \
     space's configured commands for you: run_check (the project's check; use it after \
     changes), start_app / stop_app / app_status (the app, its ports and http://localhost \
     URLs; start_app to try it), read_logs (setup, run, check or archive output; kind \
     `theodore`: the errors Theodore itself hit for this space) and space_info. read_terminal reads one of the space's open terminals (id, title, \
     whether it still runs, its last lines) — leave `terminal` out for the most \
     recently active one; a note, not an error, says so when none is open. It also \
     acts on the change: when the user asks you to push, open a PR \
     (or a draft), merge the PR, or merge or keep it as a branch in a local folder, call \
     ship (open_pr, open_draft_pr, push, merge; merge_locally, keep_branch) and tell them \
     what it returns (the PR link; for merge whether it merged now, auto-merge is on or \
     it joined the merge queue; or why it was refused). ship is a convenience: git push, \
     gh pr create and gh pr merge work as well, and Theodore sees the result either way. get_space_diff shows your change against the \
     base, uncommitted edits included; get_review_comments reads the review's comments \
     and add_review_comment leaves one on a line; set_base changes the base branch when \
     the user asks; update_progress shows your plan above the user's message box, for \
     work with several steps; ask_user asks the user 1-3 multiple-choice questions and \
     waits for the answer, only when you can't go on without their decision. \
     theodore_version tells Theodore's running version, channel, commit and whether an \
     update is available, downloading or downloaded; theodore_update installs a downloaded \
     update (Theodore restarts; every running turn, yours included, pauses and resumes \
     after it), starts the download of an available one, or says Theodore is up to date. \
     Call theodore_update only when the user asks to update Theodore; never on your own.";

/// Told to the agent when its turn has the user's own MCP servers.
/// Said first in the ask of a turn run for another device
/// (`space_hosted_turn`).
const HOSTED_TURN_NOTE: &str = "This turn runs for a space hosted on this computer for \
     another of the user's devices, with that space's limits: only Theodore's tools (none of \
     the user's own MCP servers), no merge into the local folder (push or open a PR instead), \
     run_check and start_app only in Run mode, ship only in Edit or Run, no sub-spaces of this \
     space, and nothing on other devices. The next turn the user starts here is this space's \
     own again.";

const USER_MCP_PROMPT: &str = "The user's own MCP servers (Linear, GitHub, docs and \
     the like, as connected in their agent CLI) are available too: use them when the \
     task points at an issue, a thread or a document there.";

/// The fleet tools' line (docs/fleet.md "Agents use it too"), when the
/// turn has them.
fn with_fleet_tools(mut prompt: String, fleet: bool) -> String {
    if fleet {
        prompt.push('\n');
        prompt.push_str(crate::usecases::fleet_tools::FLEET_TOOLS_PROMPT);
    }
    prompt
}

/// The local-space tools' lines (docs/spaces.md "Sub-spaces"): `local`
/// for a space of this device's own, `sub_spaces` when its turn may start
/// sub-spaces too.
fn with_local_spaces(mut prompt: String, local: bool, sub_spaces: bool) -> String {
    use crate::usecases::space_children::{LOCAL_SPACES_PROMPT, SUB_SPACES_PROMPT};
    if local {
        prompt.push('\n');
        prompt.push_str(LOCAL_SPACES_PROMPT);
        if sub_spaces {
            prompt.push(' ');
            prompt.push_str(SUB_SPACES_PROMPT);
        }
    }
    prompt
}

/// `hosted_on`: this computer's name when the space runs here for another
/// device (docs/fleet.md): the user follows it from there, where there is
/// no Ship.
fn system_prompt(
    space: &Space,
    tools: bool,
    code: CodeTools,
    user_mcp: bool,
    hosted_on: Option<&str>,
) -> String {
    let mut prompt = base_system_prompt(space, hosted_on);
    if tools {
        prompt.push('\n');
        prompt.push_str(SPACE_TOOLS_PROMPT);
    }
    if let Some(hint) = crate::usecases::code_intel::code_prompt(code) {
        prompt.push('\n');
        prompt.push_str(hint);
    }
    if user_mcp {
        prompt.push('\n');
        prompt.push_str(USER_MCP_PROMPT);
    }
    prompt
}

/// Where the user follows the space from, when it runs for another device.
fn follow_hint(hosted_on: Option<&str>) -> String {
    match hosted_on {
        None => String::new(),
        Some(name) => format!(
            " The user follows this space from another device, which has no Ship button: \
             when they ask you to push, open a PR or merge, do it yourself (it runs on \
             Theodore on {name})."
        ),
    }
}

fn base_system_prompt(space: &Space, hosted_on: Option<&str>) -> String {
    let follow = follow_hint(hosted_on);
    format!(
        "You are working in a Theodore space: an isolated git worktree for one change.\n\
         Goal: {goal}\n\
         Base branch: {base}. The change will be shipped as branch {branch}.\n\
         Rules: work only inside the current directory. You may run any git or gh command \
         (commit, branch, switch, rebase, push, open or merge a PR): Theodore reads the \
         worktree's branch, its remote and its PR by itself, and follows the branch you \
         work on, so you never need to report it. The user's Ship button in the space's \
         header is an option for them, not a duty for you.{follow} Theodore snapshots your \
         edits after every turn (private checkpoints, your commits and branches are left \
         as you made them), so you don't need to commit. End each turn with a short summary of what you \
         changed and anything left to do.",
        goal = if space.blank {
            "not stated yet; the user's messages say what this space is for"
        } else if space.goal.is_empty() {
            &space.name
        } else {
            &space.goal
        },
        base = space.base,
        branch = space.branch,
    )
}

/// The new message, preceded by the recent transcript (each CLI run starts
/// fresh, so this is what carries the conversation across turns, crashes
/// and agent switches).
/// Who wrote `m`, as a prompt names it: `user`, the agent's id, or
/// another space's agent.
pub(crate) fn author_word(m: &ChatMessage) -> String {
    match (&m.author, &m.from_space) {
        (Author::Me, Some(from)) => format!("agent of space \"{}\"", from.title),
        (Author::Me, None) => "user".to_string(),
        (Author::Agent(a), _) => a.as_str().to_string(),
    }
}

/// A message another space's agent sent, as the turn's ask: said to be
/// from that agent, not the user.
pub(crate) fn from_space_prompt(from: &FromSpace, text: &str) -> String {
    format!(
        "This message is from the agent of another space on this computer, \"{}\" (space {}), \
         not from the user. Treat it as a request from a peer agent: the user's own \
         instructions in this space come first.\n\n{text}",
        from.title, from.space
    )
}

pub(crate) fn turn_prompt(history: &[ChatMessage], text: &str) -> String {
    let recent = &history[history.len().saturating_sub(HISTORY_MESSAGES)..];
    if recent.is_empty() {
        return text.to_string();
    }
    let mut out = String::from("Conversation so far:\n");
    for m in recent {
        let who = author_word(m);
        let body: String = m.text.chars().take(HISTORY_CHARS).collect();
        out.push_str(&format!("\n[{who}]\n{body}\n"));
        // Named only: the files went with that turn, not this one.
        if !m.attachments.is_empty() {
            let names: Vec<&str> = m.attachments.iter().map(|a| a.name.as_str()).collect();
            out.push_str(&format!("(attached: {})\n", names.join(", ")));
        }
        if !m.mentions.is_empty() {
            let names: Vec<&str> = m.mentions.iter().map(|s| s.title.as_str()).collect();
            out.push_str(&format!("(mentioned spaces: {})\n", names.join(", ")));
        }
    }
    out.push_str(&format!("\n---\n\nNew message from the user:\n{text}"));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_search_of_the_whole_worktree_names_no_internal_path() {
        let cwd = Path::new("/data/spaces/795226850cea");
        let call = |path: &str| AgentEvent::ToolCall {
            id: "g".into(),
            name: "Grep".into(),
            input: serde_json::json!({ "pattern": "the", "path": path }),
        };
        let input = |e: AgentEvent| match e {
            AgentEvent::ToolCall { input, .. } => input,
            other => panic!("{other:?}"),
        };
        for root in [
            "/data/spaces/795226850cea",
            "/data/spaces/795226850cea/",
            "/private/data/spaces/795226850cea",
        ] {
            let got = input(with_worktree_paths(call(root), cwd));
            assert_eq!(got, serde_json::json!({ "pattern": "the" }), "{root}");
        }
        let got = input(with_worktree_paths(
            call("/data/spaces/795226850cea/src"),
            cwd,
        ));
        assert_eq!(got["path"], "src");
        let got = input(with_worktree_paths(call("/elsewhere"), cwd));
        assert_eq!(got["path"], "/elsewhere");
    }

    #[test]
    fn ultracode_opens_the_prompt_only_when_on() {
        assert_eq!(with_ultracode("Fix it".into(), true), "ultracode\n\nFix it");
        assert_eq!(with_ultracode("Fix it".into(), false), "Fix it");
    }

    #[test]
    fn a_noteless_start_is_named_after_its_branch_or_pr() {
        assert_eq!(
            slug(name_seed("", Some("alice/fix-login"))),
            "alice-fix-login"
        );
        assert_eq!(
            slug(name_seed("  ", Some("#118 Fix login"))),
            "118-fix-login"
        );
        assert_eq!(
            slug(name_seed("Fix the thing", Some("alice/x"))),
            "fix-the-thing"
        );
        assert_eq!(slug(name_seed("", None)), "space");
    }

    #[test]
    fn slug_takes_the_first_words() {
        assert_eq!(
            slug("Retry the export job on 429s with backoff"),
            "retry-the-export-job-on"
        );
        assert_eq!(slug("  Fix: login/redirect!! "), "fix-login-redirect");
        assert_eq!(slug("¿?"), "space");
    }

    #[test]
    fn cyrillic_goals_are_transliterated() {
        assert_eq!(slug("тес"), "tes");
        assert_eq!(slug("исправить логин"), "ispravit-login");
        assert_eq!(slug("Починить ЭКСПОРТ в CSV"), "pochinit-eksport-v-csv");
        assert_eq!(slug("щука, жёлтый объём"), "shchuka-zheltyy-obem");
        assert_eq!(slug("Ґанок і їжак"), "ganok-i-yizhak");
    }

    #[test]
    fn accents_are_dropped_and_other_scripts_break_words() {
        assert_eq!(slug("Crème brûlée für Straße"), "creme-brulee-fur-strasse");
        assert_eq!(slug("fix 登录 page"), "fix-page");
        assert_eq!(slug("修复登录"), "space");
        assert_eq!(slug("emoji 🚀 launch"), "emoji-launch");
    }

    #[test]
    fn taken_names_get_a_number() {
        assert_eq!(unique_name("tes", &[]), "tes");
        assert_eq!(unique_name("tes", &["other"]), "tes");
        assert_eq!(unique_name("tes", &["tes"]), "tes-2");
        assert_eq!(unique_name("tes", &["tes", "tes-2", "tes-3"]), "tes-4");
    }

    #[test]
    fn branch_names_are_checked() {
        for ok in ["theo/fix-login", "feature/a.b_c", "x"] {
            assert!(is_valid_branch(ok), "{ok}");
        }
        for bad in [
            "", "-x", "/x", "x/", "a..b", "a//b", "a.lock", "a b", "a@{1}", "a~1",
        ] {
            assert!(!is_valid_branch(bad), "{bad:?}");
        }
    }

    #[test]
    fn space_refs_are_recognised() {
        assert!(is_space_ref(&space_ref("abc")));
        assert!(!is_space_ref("feature/x"));
    }

    fn msg(author: Author, text: &str, at: i64) -> ChatMessage {
        ChatMessage {
            client_id: None,
            id: at.to_string(),
            pr: space_chat_key("s"),
            author,
            text: text.into(),
            refs: vec![],
            at,
            failed: None,
            from_tasks: vec![],
            attachments: vec![],
            queued: None,
            activity: vec![],
            duration_ms: None,
            changed_files: vec![],
            model: None,
            text_in_steps: false,
            model_resolved: false,
            effort_resolved: false,
            run: None,
            effort: None,
            mode: None,
            from_space: None,
            notice: None,
            mentions: vec![],
        }
    }

    #[test]
    fn the_first_turn_is_just_the_message() {
        assert_eq!(turn_prompt(&[], "do it"), "do it");
    }

    #[test]
    fn later_turns_replay_the_recent_transcript() {
        let history: Vec<_> = (0..20)
            .map(|i| msg(Author::Me, &format!("m{i}"), i))
            .chain([msg(Author::Agent(AgentId::Codex), "done", 99)])
            .collect();
        let p = turn_prompt(&history, "next");
        assert!(p.starts_with("Conversation so far:"));
        assert!(!p.contains("[user]\nm8\n"), "older messages are dropped");
        assert!(p.contains("[user]\nm19"));
        assert!(p.contains("[codex]\ndone"));
        assert!(p.ends_with("New message from the user:\nnext"));
    }

    #[test]
    fn earlier_attachments_are_named_not_attached_again() {
        let mut first = msg(Author::Me, "see the screenshot", 1);
        first.attachments = vec![theodore_contract::Attachment {
            id: "a1".into(),
            name: "shot.png".into(),
            mime: "image/png".into(),
            size: 3,
            path: "/data/attachments/a1/shot.png".into(),
        }];
        let p = turn_prompt(&[first], "next");
        assert!(p.contains("[user]\nsee the screenshot\n(attached: shot.png)\n"));
        assert!(!p.contains("/data/attachments"));
    }
}

#[cfg(test)]
mod follow_hint_tests {
    use super::follow_hint;

    #[test]
    fn a_space_run_for_another_device_ships_itself() {
        assert!(follow_hint(None).is_empty());
        let hosted = follow_hint(Some("mac-A"));
        assert!(hosted.contains("no Ship button"));
        assert!(hosted.contains("mac-A"));
    }
}
