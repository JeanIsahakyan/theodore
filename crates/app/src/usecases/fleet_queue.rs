//! Fleet, a send while the space works (docs/fleet.md "Sends queue"): a
//! trusted device's `send` (a space hosted for it) or `send_to` (any space
//! here) to a running space waits in that space's queue, the one a local
//! message waits in, and the gate runs once more when it's its turn.
//!
//! ```text
//! send / send_to ─▶ the gate (fleet_host) ─▶ claim ─▶ a person's yes or auto
//!   (mcp, Edit / Run) ─▶ under the space's queue lock:
//!     idle    ─▶ turn now                        ─▶ ok {message}
//!     running ─▶ < REMOTE_QUEUE_MAX from others  ─▶ queued, remembered here
//!                                                ─▶ ok {message, queued, position}
//!             └▶ full                            ─▶ fleet.busy
//! its turn (drain, or Send on a held one) ─▶ accept_remote, same pin,
//!   mode ≤ max_mode, the space's own mode not raised (send_to), mcp:
//!   a person's yes stands, auto must still cover it
//!     ─▶ runs    else ─▶ dropped + a notice row in the chat
//! ```
//!
//! What a queued message came with lives in memory: a restart holds every
//! queue anyway (docs/spaces.md §8), and a held message runs only on a
//! person's Send here.

use serde_json::Value;
use theodore_contract::{ChatMessage, ChatNotice, Space, SpaceSendRequest, SpaceStatus, models};
use theodore_domain::Author;
use theodore_fleet_protocol::{FleetMode, codes};
use theodore_ports::{NewAction, SyncActionCode};

use crate::core::Core;
use crate::usecases::fleet::{fleet_mode, mode_str};
use crate::usecases::fleet_confirm::needs_person;
use crate::usecases::fleet_host::{Refusal, app_refusal};
use crate::usecases::space_hosted_turn::lower_mode;
use crate::usecases::space_limits::notice_text;
use crate::usecases::spaces::{clean_client_id, space_chat_key};

/// Messages other devices may have waiting in one space's queue.
pub(crate) const REMOTE_QUEUE_MAX: usize = 5;

/// Who queued a message from another device, and on what it was allowed:
/// checked again right before it runs.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RemoteQueued {
    /// The local space it waits in.
    pub space: String,
    pub origin: String,
    /// The pinned key the request verified against.
    pub key: String,
    /// The origin's pinned name, for the notice if it's dropped.
    pub name: String,
    /// The mode it was allowed in (`Claimed::mode`).
    pub mode: Option<FleetMode>,
    /// `send_to`: it runs in the space's own mode, which must not have
    /// gone above `mode` meanwhile.
    pub own_mode: bool,
    /// A person here said yes to it (Claude via cloud, Edit or Run): that
    /// yes stands. Allowed by auto mode instead, auto must still cover it.
    pub person: bool,
}

/// Who sent a queued message for another device, as its drop notice
/// names it: the sending space.
fn hosted_sender(message: &ChatMessage) -> String {
    message.from_space.as_ref().map_or_else(
        || "another device".to_string(),
        |f| format!("space \"{}\"", f.title),
    )
}

pub(crate) fn busy() -> Refusal {
    (
        codes::BUSY,
        format!(
            "the space is still working and {REMOTE_QUEUE_MAX} messages from other devices \
             already wait in its queue: wait until it settles, then send"
        ),
    )
}

impl Core {
    /// Messages from other devices waiting in `space`'s queue; forgets
    /// those no longer queued (sent, cancelled, deleted).
    pub(crate) async fn fleet_remote_queued(&self, space: &str) -> usize {
        let queued: Vec<String> = self
            .queued_messages(space)
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|m| m.id)
            .collect();
        let mut remote = self
            .0
            .space_queue
            .remote
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        remote.retain(|id, q| q.space != space || queued.contains(id));
        remote.values().filter(|q| q.space == space).count()
    }

    /// Refused before the claim when `space` runs and its queue already
    /// holds [`REMOTE_QUEUE_MAX`] messages from other devices.
    /// One already taken (`client_id`) passes: it is told so, not queued.
    pub(crate) async fn fleet_check_queue(
        &self,
        row: &Space,
        client_id: Option<&str>,
    ) -> Result<(), Refusal> {
        if row.status == SpaceStatus::Running
            && self.fleet_remote_queued(&row.id).await >= REMOTE_QUEUE_MAX
            && self.fleet_known_send(&row.id, client_id).await.is_none()
        {
            return Err(busy());
        }
        Ok(())
    }

    /// What became of the message its sender calls `client_id`, when
    /// `space` already has it: the answer its first send got (or lost), so
    /// a sender that heard nothing may send it again and it runs once.
    pub(crate) async fn fleet_known_send(
        &self,
        space: &str,
        client_id: Option<&str>,
    ) -> Option<Value> {
        let client_id = clean_client_id(client_id)?;
        let store = self.0.deps.store.clone();
        let key = space_chat_key(space).0;
        let rows =
            tokio::task::spawn_blocking(move || store.query(models::CHAT_MESSAGE, "pr", &key))
                .await
                .ok()?
                .ok()?;
        let messages: Vec<ChatMessage> = rows
            .into_iter()
            .filter_map(|r| serde_json::from_value(r.data).ok())
            .collect();
        let known = messages
            .iter()
            .find(|m| m.client_id.as_ref() == Some(&client_id))?;
        tracing::info!(%space, message = %known.id, "a message sent again is here already");
        let Some(place) = &known.queued else {
            return Some(serde_json::json!({ "message": known.id }));
        };
        let position = messages
            .iter()
            .filter(|m| m.queued.as_ref().is_some_and(|q| q.seq <= place.seq))
            .count();
        Some(serde_json::json!({ "message": known.id, "queued": true, "position": position }))
    }

    /// A claimed send from another device: its turn now, or, while the
    /// space runs, the last place in its queue (`{queued, position}`).
    /// Under the space's queue lock, so a turn can't end in between.
    pub(crate) async fn fleet_send_or_queue(
        &self,
        req: SpaceSendRequest,
        from: RemoteQueued,
        files: Vec<theodore_contract::Attachment>,
    ) -> Result<Value, Refusal> {
        // A phone's message holds a key as often as the desktop's: it is
        // stored as a secret and `$NAME` goes on (docs/spaces.md "Sent keys").
        let mut req = req;
        req.text = self
            .redact_sent_keys(&req.space, req.text)
            .await
            .map_err(app_refusal)?;
        let _queue = self.space_queue_lock(&req.space).await;
        let row = self.space_row(&req.space).await.map_err(app_refusal)?;
        // Again under the lock: its first send may have been on its way.
        if let Some(known) = self
            .fleet_known_send(&row.id, req.client_id.as_deref())
            .await
        {
            self.fleet_remove_context_files(&row, &files).await;
            return Ok(known);
        }
        let running = row.status == SpaceStatus::Running;
        if running && self.fleet_remote_queued(&row.id).await >= REMOTE_QUEUE_MAX {
            self.fleet_remove_context_files(&row, &files).await;
            return Err(busy());
        }
        // Written in `.context/` already: they ride with this message
        // (taken by the send under this lock), whether it runs now or waits.
        self.fleet_stash_attachments(&row.id, files.clone());
        let sent = self.space_send_as(req, None).await;
        let id = match sent {
            Ok(id) => id,
            Err(e) => {
                self.fleet_take_attachments(&row.id);
                self.fleet_remove_context_files(&row, &files).await;
                return Err(app_refusal(e));
            }
        };
        if !running {
            return Ok(serde_json::json!({ "message": id }));
        }
        let position = self
            .queued_messages(&row.id)
            .await
            .unwrap_or_default()
            .iter()
            .position(|m| m.id == id)
            .map_or(1, |i| i + 1);
        tracing::info!(
            space = %row.id,
            origin = %from.origin,
            position,
            "queued a message from another device"
        );
        self.0
            .space_queue
            .remote
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(id.clone(), from);
        Ok(serde_json::json!({ "message": id, "queued": true, "position": position }))
    }

    /// What `message` came with, if another device queued it; forgotten.
    pub(crate) fn fleet_queued_take(&self, message: &str) -> Option<RemoteQueued> {
        self.0
            .space_queue
            .remote
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(message)
    }

    /// Right before queued `message` runs in `space`: `false` when it came
    /// from another device whose rights no longer cover it — or from a
    /// space acting for one (`space_hosted_turn`) —, and it was dropped (a
    /// notice row says why). Caller holds the queue lock.
    pub(crate) async fn fleet_queued_may_run(&self, space: &Space, message: &ChatMessage) -> bool {
        let q = self
            .0
            .space_queue
            .remote
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&message.id)
            .cloned();
        let (origin, from, why) = match q {
            Some(q) => match self.fleet_queued_refusal(space, &q).await {
                Some(why) => (q.origin, q.name, why),
                None => return true,
            },
            None => match self.hosted_turn_of(&message.id).await {
                Ok(None) => return true,
                Ok(Some(h)) => {
                    let mode = lower_mode(h.mode, space.mode);
                    match self.hosted_turn_refusal(&h, mode).await {
                        Some(why) => (h.origin, hosted_sender(message), why),
                        None => return true,
                    }
                }
                Err(e) => (
                    String::new(),
                    hosted_sender(message),
                    format!("what it was sent with can't be read: {e}"),
                ),
            },
        };
        tracing::info!(
            space = %space.id,
            origin = %origin,
            reason = %why,
            "dropped a queued message from another device"
        );
        let notice = ChatNotice::RemoteDropped { from, reason: why };
        let now = self.0.deps.clock.now();
        let row = ChatMessage {
            client_id: None,
            id: uuid::Uuid::new_v4().to_string(),
            pr: space_chat_key(&space.id),
            author: Author::Agent(space.agent),
            text: notice_text(&notice, now),
            refs: vec![],
            at: now,
            failed: None,
            from_tasks: vec![],
            attachments: vec![],
            mentions: vec![],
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
            notice: Some(notice),
        };
        let applied = self
            .apply(vec![
                NewAction {
                    model: models::CHAT_MESSAGE.into(),
                    model_id: message.id.clone(),
                    action: SyncActionCode::D,
                    data: None,
                },
                NewAction {
                    model: models::CHAT_MESSAGE.into(),
                    model_id: row.id.clone(),
                    action: SyncActionCode::I,
                    data: serde_json::to_value(&row).ok(),
                },
            ])
            .await;
        // Not deleted: it stays refused, so it never runs on a lost drop.
        if applied.is_ok() {
            self.fleet_queued_take(&message.id);
            let _ = self.set_hosted_turn(&message.id, None).await;
            // Its files came with it: gone with it.
            self.fleet_remove_context_files(space, &message.attachments)
                .await;
        }
        false
    }

    /// Why `q` may no longer run in `space`, if it may not: the gate's
    /// checks once more, as they stand now.
    async fn fleet_queued_refusal(&self, space: &Space, q: &RemoteQueued) -> Option<String> {
        let s = self.fleet_settings().await;
        if !s.accept_remote {
            return Some("this computer stopped taking remote requests".into());
        }
        let Some(pin) = s
            .trusted_devices
            .iter()
            .find(|t| t.device_id == q.origin && t.public_key == q.key)
        else {
            return Some(format!("{} isn't trusted here any more", q.name));
        };
        let mode = if q.own_mode {
            let own = fleet_mode(space.mode);
            if q.mode.is_some_and(|m| own > m) {
                return Some(format!(
                    "the space is in {} now, above the {} it was sent in",
                    mode_str(own),
                    q.mode.map_or("", mode_str)
                ));
            }
            Some(own)
        } else {
            q.mode
        };
        if let Some(m) = mode
            && m > s.max_mode
        {
            return Some(format!(
                "{} is above what this computer allows now ({})",
                mode_str(m),
                mode_str(s.max_mode)
            ));
        }
        if needs_person(mode)
            && self.fleet_origin_mcp(pin)
            && !q.person
            && !self.fleet_auto_covers(pin, mode)
        {
            return Some(format!(
                "auto mode no longer covers {} for {}",
                mode.map_or("", mode_str),
                q.name
            ));
        }
        None
    }
}
