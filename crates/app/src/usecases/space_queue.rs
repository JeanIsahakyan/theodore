//! Sending while a space's agent works (docs/spaces.md §8). A message sent
//! during a turn is stored as a queued `chat_message` and runs as its own
//! turn when the queue drains; "Send now" writes it into the running turn
//! instead, when the agent's CLI takes messages mid-run (Claude Code).
//!
//! ```text
//! send ─▶ running? ── no ──▶ turn now
//!            └─ yes ─▶ queued (seq n) ──▶ turn ends (ok · stopped · failed · restart)
//!                                             └─▶ next queued runs, then the next …
//!                                                   ├─ it can't start ─▶ that one held, the rest go on
//!                                                   └─ usage limit, you decide ─▶ held: "Send" or Cancel
//! ```
//!
//! One drain at a time per space: every drain runs under the space's queue
//! lock, from the end of a turn or from the app's start.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use theodore_contract::{
    ChatMessage, Ephemeral, QueuedAction, QueuedSend, Space, SpaceQueuedRequest, SpaceSendRequest,
    SpaceStatus, ToastLevel, models,
};
use theodore_domain::Author;
use theodore_ports::{NewAction, Steer, SyncActionCode};

use crate::core::Core;
use crate::error::{AppError, AppResult};
use crate::usecases::spaces::space_chat_key;

/// The queue's in-memory side: one lock per space, and the running turns
/// that can take a steered message.
#[derive(Default)]
pub(crate) struct QueueState {
    /// Held while a send decides between "now" and "queued" and while a
    /// turn ends and hands over to the next queued message, so the queue's
    /// order holds against a send that comes in between.
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// By run id: the turn's steer handle while its agent runs, and the
    /// messages steered into it so far.
    steers: Mutex<HashMap<String, Steered>>,
    /// By message id: queued messages another device sent, with what they
    /// were allowed on (`fleet_queue`).
    pub(crate) remote: Mutex<HashMap<String, crate::usecases::fleet_queue::RemoteQueued>>,
}

#[derive(Default)]
struct Steered {
    steer: Option<Steer>,
    messages: Vec<String>,
}

/// How a turn ended, for the queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TurnEnd {
    /// Finished on its own: the next queued message runs.
    Done,
    /// Stopped or failed, for this reason: the next queued message runs
    /// all the same (what you queued still stands; Cancel drops it).
    Interrupted(&'static str),
    /// Cut off by its account's usage limit: the queue waits, unheld,
    /// for what comes next (`space_limits::after_limit`): a turn on another
    /// account, a pause, or held there.
    Limited,
    /// Paused for a restart (`space_restart`): the queue waits, unheld,
    /// for the resumed turn after the restart.
    Paused,
}

impl Core {
    /// The space's queue lock (see [`QueueState::locks`]).
    pub(crate) async fn space_queue_lock(&self, space: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = self
            .0
            .space_queue
            .locks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(space.to_string())
            .or_default()
            .clone();
        lock.lock_owned().await
    }

    /// Stores `req` as the last queued message of the space. Caller holds
    /// the space's queue lock and has validated the message. `hosted`:
    /// sent for another device, what its turn runs with when it comes
    /// (`space_hosted_turn`), stored first.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn queue_message(
        &self,
        space: &Space,
        req: &SpaceSendRequest,
        text: String,
        attachments: Vec<theodore_contract::Attachment>,
        mentions: Vec<theodore_contract::SpaceMention>,
        from: Option<theodore_contract::FromSpace>,
        hosted: Option<&crate::usecases::space_hosted_turn::HostedTurn>,
    ) -> AppResult<String> {
        let queue = self.queued_messages(&space.id).await?;
        let seq = queue
            .iter()
            .filter_map(|m| m.queued.as_ref())
            .map(|q| q.seq)
            .max()
            .unwrap_or(0)
            + 1;
        let id = uuid::Uuid::new_v4().to_string();
        // Before the message is: it never waits without them.
        if let Some(h) = hosted {
            self.set_hosted_turn(&id, Some(h)).await?;
        }
        let message = ChatMessage {
            client_id: crate::usecases::spaces::clean_client_id(req.client_id.as_deref()),
            id: id.clone(),
            pr: space_chat_key(&space.id),
            author: Author::Me,
            text,
            refs: vec![],
            at: self.0.deps.clock.now(),
            failed: None,
            from_tasks: vec![],
            attachments,
            queued: Some(QueuedSend {
                seq,
                agent: req.agent,
                model: req.model.clone(),
                mode: req.mode,
                effort: req.effort.clone(),
                held: false,
            }),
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
        self.apply(vec![NewAction {
            model: models::CHAT_MESSAGE.into(),
            model_id: id.clone(),
            action: SyncActionCode::I,
            data: Some(to_json(&message)?),
        }])
        .await?;
        Ok(id)
    }

    /// The space's queued messages, in queue order.
    pub(crate) async fn queued_messages(&self, space: &str) -> AppResult<Vec<ChatMessage>> {
        let store = self.0.deps.store.clone();
        let key = space_chat_key(space).0;
        let rows =
            tokio::task::spawn_blocking(move || store.query(models::CHAT_MESSAGE, "pr", &key))
                .await
                .map_err(AppError::join)??;
        let mut queue: Vec<ChatMessage> = rows
            .into_iter()
            .filter_map(|r| serde_json::from_value(r.data).ok())
            .filter(|m: &ChatMessage| m.queued.is_some())
            .collect();
        queue.sort_by_key(|m| m.queued.as_ref().map(|q| q.seq));
        Ok(queue)
    }

    /// Send / Cancel / Edit on one queued message.
    pub async fn space_queued(&self, req: SpaceQueuedRequest) -> AppResult<()> {
        // A mirrored space's queue is its host's: Send now and Cancel go
        // there (`queued_message`, which decides), Edit is changed there.
        if let Some(r) = self.space_remote_of(&req.space).await {
            use theodore_fleet_protocol::QueuedMessageAction as Remote;
            let action = match req.action {
                QueuedAction::Send | QueuedAction::SendNow => Remote::Send,
                QueuedAction::Cancel => Remote::Cancel,
                QueuedAction::Edit { .. } => {
                    return Err(AppError::Invalid(format!(
                        "this message waits in the queue on {}: edit it there",
                        r.host_name
                    )));
                }
            };
            self.fleet_load_followed().await;
            return self.fleet_queued_message(&r, &req.message, action).await;
        }
        let _queue = self.space_queue_lock(&req.space).await;
        let message = self
            .queued_messages(&req.space)
            .await?
            .into_iter()
            .find(|m| m.id == req.message)
            .ok_or_else(|| AppError::NotFound(format!("queued message {}", req.message)))?;
        match req.action {
            QueuedAction::Cancel => {
                let remote = self.fleet_queued_take(&message.id).is_some();
                // Sent for another device: what it would have run with goes too.
                if matches!(self.hosted_turn_of(&message.id).await, Ok(Some(_))) {
                    let _ = self.set_hosted_turn(&message.id, None).await;
                }
                self.apply(vec![NewAction {
                    model: models::CHAT_MESSAGE.into(),
                    model_id: message.id.clone(),
                    action: SyncActionCode::D,
                    data: None,
                }])
                .await?;
                // Another device's files, for a message that never ran.
                if remote && let Ok(space) = self.space_row(&req.space).await {
                    self.fleet_remove_context_files(&space, &message.attachments)
                        .await;
                }
            }
            QueuedAction::Edit { text } => {
                let text = text.trim().to_string();
                if text.is_empty() && message.attachments.is_empty() {
                    return Err(AppError::Invalid("empty message".into()));
                }
                self.patch_message(&message.id, serde_json::json!({ "text": text }))
                    .await?;
            }
            QueuedAction::SendNow => self.queued_send_now(&req.space, message).await?,
            QueuedAction::Send => {
                let space = self.space_row(&req.space).await?;
                match space.status {
                    SpaceStatus::Archived => {
                        return Err(AppError::Invalid("this space is archived".into()));
                    }
                    // Back in line: it goes when the running turn ends.
                    SpaceStatus::Running => {
                        if let Some(mut queued) = message.queued.clone() {
                            queued.held = false;
                            self.patch_message(
                                &message.id,
                                serde_json::json!({ "queued": queued }),
                            )
                            .await?;
                        }
                    }
                    SpaceStatus::Idle | SpaceStatus::Failed => {
                        self.check_setup_done(&space)?;
                        // Another device's, no longer allowed: dropped,
                        // and the chat says why.
                        if self.fleet_queued_may_run(&space, &message).await {
                            self.start_queued(space, message).await?;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// Starts the turn of a queued message, which stops being queued.
    /// Caller holds the space's queue lock; the space isn't running.
    async fn start_queued(&self, space: Space, message: ChatMessage) -> AppResult<String> {
        self.fleet_queued_take(&message.id);
        let queued = message.queued.clone();
        let req = SpaceSendRequest {
            client_id: None,
            space: space.id.clone(),
            text: message.text.clone(),
            agent: queued.as_ref().and_then(|q| q.agent),
            model: queued.as_ref().and_then(|q| q.model.clone()),
            mode: queued.as_ref().and_then(|q| q.mode),
            attachments: None,
            effort: queued.as_ref().and_then(|q| q.effort.clone()),
            mentions: None,
        };
        let message = ChatMessage {
            client_id: crate::usecases::spaces::clean_client_id(req.client_id.as_deref()),
            // Sent now: it sorts after the turn it waited for.
            at: self.0.deps.clock.now(),
            queued: None,
            activity: vec![],
            duration_ms: None,
            changed_files: vec![],
            model: None,
            text_in_steps: false,
            model_resolved: false,
            effort_resolved: false,
            run: None,
            ..message
        };
        self.start_turn(space, &req, message, true, None).await
    }

    /// [`start_queued`](Self::start_queued) behind a named future type: a
    /// turn's end starts the next turn, whose end starts the next…
    fn start_queued_boxed(
        &self,
        space: Space,
        message: ChatMessage,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = AppResult<String>> + Send + '_>> {
        Box::pin(self.start_queued(space, message))
    }

    /// A turn ended: its final space patch, then the queue — the next
    /// message runs, whether the turn finished, was stopped or failed.
    /// `park`: the turn's CLI, kept for its background tasks, parked once
    /// its reply is stored. One step under the space's queue lock, so no
    /// send slips in between. Cut off by a usage limit, the queue waits for
    /// what `space_limits::after_limit` decides instead.
    pub(crate) async fn end_turn(
        &self,
        space: &str,
        mut actions: Vec<NewAction>,
        end: TurnEnd,
        park: Option<crate::usecases::space_tasks::LiveCli>,
    ) {
        let _queue = self.space_queue_lock(space).await;
        let now = self.0.deps.clock.now();
        actions.push(NewAction {
            model: models::SPACE.into(),
            model_id: space.to_string(),
            action: SyncActionCode::C,
            data: Some(serde_json::json!({ "attention_at": now, "updated_at": now })),
        });
        let _ = self.apply(actions).await;
        if let Some(live) = park {
            self.park_cli(space, live);
        }
        // Restarting: nothing starts; the next launch resumes the turn and
        // the queue drains after it.
        if self.restart_pending() {
            return;
        }
        // Already written by the CLI: it goes before anything queued.
        self.start_follow_up_boxed(space).await;
        match end {
            TurnEnd::Done => {
                self.drain_queue(space).await;
                // Started by automation: ships by itself once idle with
                // changes (docs/spaces.md "Started by automation").
                self.spawn_auto_ship(space);
            }
            TurnEnd::Interrupted(reason) => {
                if let Ok(queue) = self.queued_messages(space).await
                    && !queue.is_empty()
                {
                    tracing::info!(
                        space,
                        reason,
                        queued = queue.len(),
                        "the turn didn't finish on its own; the queue goes on"
                    );
                }
                self.drain_queue(space).await;
            }
            // The queue waits for what comes next: `space_limits::after_limit`,
            // or the turn resumed after the restart (`space_restart`).
            TurnEnd::Limited | TurnEnd::Paused => {}
        }
    }

    /// The steer handle of the running turn `run`, if it has one.
    pub(crate) fn steer_of(&self, run: &str) -> Option<Steer> {
        self.0
            .space_queue
            .steers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(run)
            .and_then(|s| s.steer.clone())
    }

    /// Runs the first waiting message, if the space is free for it. One
    /// from another device no longer allowed is dropped, and one whose turn
    /// can't start is held (you decide about it); either way the next one
    /// is tried. Caller holds the space's queue lock: one drain at a time.
    async fn drain_queue(&self, space_id: &str) {
        if self.restart_pending() {
            return;
        }
        let Ok(space) = self.space_row(space_id).await else {
            return;
        };
        if !matches!(space.status, SpaceStatus::Idle | SpaceStatus::Failed) {
            return;
        }
        // A pause for usage limits (`space_limits`) owns what comes next.
        if space.paused.is_some() {
            return;
        }
        if self.check_setup_done(&space).is_err() {
            // Still setting up: the setup's end sends the goal, and the
            // queue goes after that turn.
            return;
        }
        // Tried and left in place (a drop the store refused, a start that
        // failed): never twice in one drain.
        let mut skipped = Vec::new();
        loop {
            let Ok(queue) = self.queued_messages(space_id).await else {
                return;
            };
            let Some(next) = queue
                .into_iter()
                .find(|m| m.queued.as_ref().is_some_and(|q| !q.held))
            else {
                return;
            };
            if skipped.contains(&next.id) {
                return;
            }
            skipped.push(next.id.clone());
            if !self.fleet_queued_may_run(&space, &next).await {
                continue;
            }
            let id = next.id.clone();
            match self.start_queued_boxed(space.clone(), next).await {
                Ok(_) => return,
                Err(e) => {
                    // It can't start (agent gone, worktree trouble): held
                    // for you to send again or drop; the rest go on.
                    tracing::warn!(
                        space = space_id,
                        message = %id,
                        error.code = e.code(),
                        error = %e,
                        "the queued message didn't start"
                    );
                    self.hold_message(space_id, &id, "start_failed").await;
                    self.emit(Ephemeral::Toast {
                        level: ToastLevel::Warn,
                        text: format!("{}: a queued message didn't start: {e}", space.name),
                    });
                }
            }
        }
    }

    /// Every queued message of the space waits for your "Send": a usage
    /// limit left the space without an account to run them on, and you
    /// chose not to continue by itself (`space_limits`).
    pub(crate) async fn hold_queue(&self, space: &str, reason: &str) {
        let Ok(queue) = self.queued_messages(space).await else {
            return;
        };
        let actions: Vec<NewAction> = queue
            .into_iter()
            .filter_map(|m| hold_action(m.id, m.queued?))
            .collect();
        if !actions.is_empty() {
            let messages = actions.len();
            let _ = self.apply(actions).await;
            crate::usecases::telemetry::queue_held(space, reason, messages);
        }
    }

    /// One queued message waits for your "Send": its turn couldn't start.
    async fn hold_message(&self, space: &str, message: &str, reason: &str) {
        let Ok(queue) = self.queued_messages(space).await else {
            return;
        };
        let action = queue
            .into_iter()
            .find(|m| m.id == message)
            .and_then(|m| hold_action(m.id, m.queued?));
        if let Some(action) = action {
            let _ = self.apply(vec![action]).await;
            crate::usecases::telemetry::queue_held(space, reason, 1);
        }
    }

    /// On start: a turn left running by the last process is failed by now
    /// (docs/spaces.md §7 "Crash recovery"), and whatever waited behind it
    /// runs, as after any turn. Not a space whose turn was paused for the
    /// restart: its turn resumes, and the queue runs after it
    /// (`space_restart`).
    pub(crate) async fn drain_queues_after_restart(&self, spaces: &[Space]) {
        for s in spaces {
            if s.restart_pause.is_some() {
                continue;
            }
            let has_queue = self
                .queued_messages(&s.id)
                .await
                .is_ok_and(|q| q.iter().any(|m| m.queued.as_ref().is_some_and(|x| !x.held)));
            if !has_queue {
                continue;
            }
            tracing::info!(space = %s.id, "queued messages found on start; the queue goes on");
            let _queue = self.space_queue_lock(&s.id).await;
            self.drain_queue(&s.id).await;
        }
    }

    /// "Send now": into the running turn when its agent takes messages
    /// mid-run and the message needs nothing the run can't change (another
    /// agent, model or mode, attachments); otherwise the usual send, so
    /// queued while a turn runs. A mirrored space's is a send to its host,
    /// which queues it behind a running turn (docs/fleet.md "Sends queue").
    pub async fn space_send_now(&self, req: SpaceSendRequest) -> AppResult<String> {
        if let Some(r) = self.space_remote_of(&req.space).await {
            return self.remote_space_send(&r, req).await;
        }
        let mut req = req;
        req.text = self.redact_sent_keys(&req.space, req.text).await?;
        let queue = self.space_queue_lock(&req.space).await;
        let space = self.space_row(&req.space).await?;
        let text = req.text.trim().to_string();
        let plain = req.attachments.as_ref().is_none_or(|a| a.is_empty())
            && req.mentions.as_ref().is_none_or(|m| m.is_empty())
            && req.agent.is_none_or(|a| a == space.agent)
            && req
                .model
                .as_ref()
                .is_none_or(|m| Some(m) == space.model.as_ref())
            && req.mode.is_none_or(|m| m == space.mode)
            && req
                .effort
                .as_ref()
                .is_none_or(|e| Some(e) == space.effort.as_ref());
        let steerable = plain && !text.is_empty();
        let id = uuid::Uuid::new_v4().to_string();
        let worktree = std::path::PathBuf::from(&space.worktree);
        let claude_home = &self.0.deps.claude_home;
        let org = self.team_org_skills_dir();
        let ask = crate::usecases::skills::expand_skill(&text, |id| {
            crate::usecases::skills::space_skill_content(id, &worktree, claude_home, org.as_deref())
        })
        .unwrap_or_else(|| text.clone());
        let at = self.0.deps.clock.now();
        // The run ended meanwhile (or never took messages): it waits for
        // the next turn instead.
        if !steerable || !self.steer_into_run(&space, ask, &id).await {
            drop(queue);
            return self.space_send(req).await;
        }
        crate::usecases::telemetry::space_action("send_now");
        let message = steered_row(&space, &id, text, at, req.client_id.as_deref(), None);
        self.apply(vec![NewAction {
            model: models::CHAT_MESSAGE.into(),
            model_id: id.clone(),
            action: SyncActionCode::I,
            data: Some(to_json(&message)?),
        }])
        .await?;
        Ok(id)
    }

    /// Writes `ask` into the space's running turn when its agent takes
    /// messages mid-run, and remembers `id` as steered into it (listed in
    /// the turn's `steered`, undone with it). `false`: nothing to steer
    /// into, or the run ended meanwhile. Caller holds the queue lock.
    async fn steer_into_run(&self, space: &Space, ask: String, id: &str) -> bool {
        let (Some(run), SpaceStatus::Running) = (&space.run, space.status) else {
            return false;
        };
        let Some(steer) = self.steer_of(run) else {
            return false;
        };
        if !steer.send(ask).await {
            return false;
        }
        if let Some(s) = self
            .0
            .space_queue
            .steers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_mut(run)
        {
            s.messages.push(id.to_string());
        }
        true
    }

    /// "Send now" on a queued message (docs/spaces.md §8):
    ///
    /// ```text
    /// space free                     ─▶ its turn starts (as Send)
    /// running, agent takes steering,
    ///   nothing the run can't change ─▶ steered into the turn now
    /// running, otherwise             ─▶ first in line, the turn stopped at
    ///                                   its next safe point: it runs next
    /// ```
    ///
    /// Caller holds the space's queue lock.
    async fn queued_send_now(&self, space_id: &str, message: ChatMessage) -> AppResult<()> {
        let space = self.space_row(space_id).await?;
        match space.status {
            SpaceStatus::Archived => Err(AppError::Invalid("this space is archived".into())),
            SpaceStatus::Idle | SpaceStatus::Failed => {
                self.check_setup_done(&space)?;
                if self.fleet_queued_may_run(&space, &message).await {
                    self.start_queued(space, message).await?;
                }
                Ok(())
            }
            SpaceStatus::Running => {
                if self.steer_queued(&space, &message).await? {
                    crate::usecases::telemetry::space_action("send_now");
                    return Ok(());
                }
                // No steering for this one: it goes first, and the turn
                // stops (checkpointed as for Stop); the queue then runs it.
                self.queue_to_front(space_id, &message.id).await?;
                crate::usecases::telemetry::space_action("send_now_restart");
                self.cancel_space_run(space_id).await?;
                Ok(())
            }
        }
    }

    /// Steers queued `message` into the running turn: it stops being
    /// queued and joins the turn, in place. `false` when it can't.
    async fn steer_queued(&self, space: &Space, message: &ChatMessage) -> AppResult<bool> {
        let picks_kept = message.queued.as_ref().is_none_or(|q| {
            q.agent.is_none_or(|a| a == space.agent)
                && q.model
                    .as_ref()
                    .is_none_or(|m| Some(m) == space.model.as_ref())
                && q.mode.is_none_or(|m| m == space.mode)
                && q.effort
                    .as_ref()
                    .is_none_or(|e| Some(e) == space.effort.as_ref())
        });
        let text = message.text.trim();
        if !picks_kept
            || text.is_empty()
            || !message.attachments.is_empty()
            || !message.mentions.is_empty()
            || self
                .steer_of(space.run.as_deref().unwrap_or_default())
                .is_none()
            || matches!(self.hosted_turn_of(&message.id).await, Ok(Some(_)) | Err(_))
        {
            return Ok(false);
        }
        let ask = match &message.from_space {
            Some(from) => crate::usecases::spaces::from_space_prompt(from, text),
            None => {
                let worktree = std::path::PathBuf::from(&space.worktree);
                let claude_home = &self.0.deps.claude_home;
                let org = self.team_org_skills_dir();
                crate::usecases::skills::expand_skill(text, |id| {
                    crate::usecases::skills::space_skill_content(
                        id,
                        &worktree,
                        claude_home,
                        org.as_deref(),
                    )
                })
                .unwrap_or_else(|| text.to_string())
            }
        };
        // Another device's, no longer allowed: dropped, and the chat says why.
        if !self.fleet_queued_may_run(space, message).await {
            return Ok(true);
        }
        if !self.steer_into_run(space, ask, &message.id).await {
            return Ok(false);
        }
        self.fleet_queued_take(&message.id);
        let at = self.0.deps.clock.now();
        self.patch_message(&message.id, serde_json::json!({ "queued": null, "at": at }))
            .await?;
        Ok(true)
    }

    /// Makes queued `message` the first in line, unheld; the others keep
    /// their order behind it.
    pub(crate) async fn queue_to_front(&self, space: &str, message: &str) -> AppResult<()> {
        let queue = self.queued_messages(space).await?;
        let Some(me) = queue.iter().find(|m| m.id == message) else {
            return Ok(());
        };
        let mut order: Vec<&ChatMessage> = vec![me];
        order.extend(queue.iter().filter(|m| m.id != message));
        let mut actions = Vec::new();
        for (i, m) in order.into_iter().enumerate() {
            let Some(mut q) = m.queued.clone() else {
                continue;
            };
            let seq = i as u32 + 1;
            let held = q.held && m.id != message;
            if q.seq == seq && q.held == held {
                continue;
            }
            q.seq = seq;
            q.held = held;
            actions.push(NewAction {
                model: models::CHAT_MESSAGE.into(),
                model_id: m.id.clone(),
                action: SyncActionCode::C,
                data: Some(serde_json::json!({ "queued": q })),
            });
        }
        if !actions.is_empty() {
            self.apply(actions).await?;
        }
        Ok(())
    }

    /// `space_send` from the parent of `space` (docs/spaces.md "A parent's
    /// message"): while the sub-space runs and its agent takes steering,
    /// the message joins the running turn at once; otherwise it queues
    /// like any send, `urgent` ones first in line (never interrupting the
    /// turn). Everything the user queued keeps its order behind or ahead
    /// of a non-urgent one.
    pub(crate) async fn space_send_from_parent(
        &self,
        req: SpaceSendRequest,
        from: theodore_contract::FromSpace,
        urgent: bool,
    ) -> AppResult<String> {
        let from = theodore_contract::FromSpace {
            parent: true,
            ..from
        };
        let mut req = req;
        req.text = self.redact_sent_keys(&req.space, req.text).await?;
        let text = req.text.trim().to_string();
        let queue = self.space_queue_lock(&req.space).await;
        let space = self.space_row(&req.space).await?;
        if space.status == SpaceStatus::Running
            && !self.restart_pending()
            && !text.is_empty()
            && req.mode.is_none_or(|m| m == space.mode)
        {
            let id = uuid::Uuid::new_v4().to_string();
            let ask = crate::usecases::spaces::from_space_prompt(&from, &text);
            if self.steer_into_run(&space, ask, &id).await {
                let at = self.0.deps.clock.now();
                let message = steered_row(&space, &id, text, at, None, Some(from));
                self.apply(vec![NewAction {
                    model: models::CHAT_MESSAGE.into(),
                    model_id: id.clone(),
                    action: SyncActionCode::I,
                    data: Some(to_json(&message)?),
                }])
                .await?;
                crate::usecases::telemetry::space_action("parent_steer");
                return Ok(id);
            }
        }
        drop(queue);
        let id = self.space_send_with(req, Some(from), None).await?;
        if urgent {
            let _queue = self.space_queue_lock(&space.id).await;
            self.queue_to_front(&space.id, &id).await?;
        }
        Ok(id)
    }

    /// The running agent of `run` takes steered messages through `steer`.
    pub(crate) fn steer_run(&self, run: &str, steer: Option<Steer>) {
        let mut steers = self
            .0
            .space_queue
            .steers
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        steers.entry(run.to_string()).or_default().steer = steer;
    }

    /// The agent of `run` exited: nothing more can be steered into it.
    pub(crate) fn unsteer_run(&self, run: &str) {
        if let Some(s) = self
            .0
            .space_queue
            .steers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_mut(run)
        {
            s.steer = None;
        }
    }

    /// The messages steered into `run`; forgets the run.
    pub(crate) fn take_steered(&self, run: &str) -> Vec<String> {
        self.0
            .space_queue
            .steers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(run)
            .map(|s| s.messages)
            .unwrap_or_default()
    }

    async fn patch_message(&self, id: &str, data: serde_json::Value) -> AppResult<()> {
        self.apply(vec![NewAction {
            model: models::CHAT_MESSAGE.into(),
            model_id: id.to_string(),
            action: SyncActionCode::C,
            data: Some(data),
        }])
        .await?;
        Ok(())
    }
}

/// A message that went straight into a running turn: stored as sent, not
/// queued. `from`: the parent space's agent, for its messages.
fn steered_row(
    space: &Space,
    id: &str,
    text: String,
    at: theodore_domain::Millis,
    client_id: Option<&str>,
    from: Option<theodore_contract::FromSpace>,
) -> ChatMessage {
    ChatMessage {
        client_id: crate::usecases::spaces::clean_client_id(client_id),
        id: id.to_string(),
        pr: space_chat_key(&space.id),
        author: Author::Me,
        text,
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
        from_space: from,
        notice: None,
        mentions: vec![],
    }
}

/// Queued messages are left out of the transcript a turn replays.
pub(crate) fn is_queued(m: &ChatMessage) -> bool {
    m.queued.is_some()
}

/// The write that holds a queued message, if it isn't held yet.
fn hold_action(id: String, mut q: QueuedSend) -> Option<NewAction> {
    (!q.held).then(|| {
        q.held = true;
        NewAction {
            model: models::CHAT_MESSAGE.into(),
            model_id: id,
            action: SyncActionCode::C,
            data: Some(serde_json::json!({ "queued": q })),
        }
    })
}

fn to_json<T: serde::Serialize>(v: &T) -> AppResult<serde_json::Value> {
    serde_json::to_value(v).map_err(|e| AppError::Invalid(e.to_string()))
}
