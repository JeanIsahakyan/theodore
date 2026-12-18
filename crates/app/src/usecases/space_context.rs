//! The agent's context window (docs/spaces.md "Context window"): how full
//! it is, and the rows that say when it was shrunk.
//!
//! ```text
//! Context{used, window} ─▶ space.context          (the meter)
//! Compacted             ─▶ notice row "Context compacted…", context reset
//! CompactSummary        ─▶ the same row, summary filled in; context ≈ summary
//! fresh session         ─▶ agent_session cleared, summary regenerated,
//!                          notice row "New agent session…"
//! ```
//!
//! Only Claude Code reports these today: Codex and Gemini send no
//! `Context`, so their spaces show no meter.

use theodore_contract::{ChatNotice, Space, SpaceContext, SpaceStatus, models};
use theodore_domain::AgentId;
use theodore_ports::{AgentEvent, NewAction, SyncActionCode};

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// Tokens a summary's text weighs, by its length: the CLI doesn't say how
/// big the context is right after it compacts, until its next message.
const CHARS_PER_TOKEN: u64 = 4;

/// The compaction row a turn posted, so its summary can be added when the
/// CLI sends it (the line after the boundary).
#[derive(Default)]
pub(crate) struct CompactNote {
    row: Option<(String, ChatNotice)>,
}

/// What the meter holds after `event`, given what it held. `None`: nothing
/// to write (not a context event, or no change).
pub(crate) fn next_context(
    now: i64,
    before: Option<&SpaceContext>,
    event: &AgentEvent,
) -> Option<SpaceContext> {
    let next = match event {
        AgentEvent::Context { used, window } => SpaceContext {
            used: used.or(before.map(|c| c.used))?,
            window: window.or(before.and_then(|c| c.window)),
            at: now,
        },
        // The older messages are gone from the agent's context: little is
        // left until its next message says how much.
        AgentEvent::Compacted { .. } => SpaceContext {
            used: 0,
            window: before.and_then(|c| c.window),
            at: now,
        },
        AgentEvent::CompactSummary { text } => SpaceContext {
            used: text.chars().count() as u64 / CHARS_PER_TOKEN,
            window: before.and_then(|c| c.window),
            at: now,
        },
        _ => return None,
    };
    let same = before.is_some_and(|b| b.used == next.used && b.window == next.window);
    (!same).then_some(next)
}

impl Core {
    /// A turn's context events: the meter, and the compaction row.
    pub(crate) async fn note_context_event(
        &self,
        space: &str,
        agent: AgentId,
        event: &AgentEvent,
        note: &mut CompactNote,
    ) {
        if !matches!(
            event,
            AgentEvent::Context { .. }
                | AgentEvent::Compacted { .. }
                | AgentEvent::CompactSummary { .. }
        ) {
            return;
        }
        let Ok(row) = self.space_row_any(space).await else {
            return;
        };
        let now = self.0.deps.clock.now();
        if let Some(next) = next_context(now, row.context.as_ref(), event) {
            self.write_context(&row.id, Some(&next)).await;
        }
        match event {
            AgentEvent::Compacted {
                trigger,
                pre_tokens,
            } => {
                let notice = ChatNotice::Compacted {
                    trigger: trigger.clone(),
                    pre_tokens: *pre_tokens,
                    summary: None,
                };
                let id = self.post_notice(&row, agent, notice.clone()).await;
                note.row = Some((id, notice));
            }
            AgentEvent::CompactSummary { text } => {
                let Some((
                    id,
                    ChatNotice::Compacted {
                        trigger,
                        pre_tokens,
                        ..
                    },
                )) = note.row.take()
                else {
                    return;
                };
                let notice = ChatNotice::Compacted {
                    trigger,
                    pre_tokens,
                    summary: Some(text.clone()),
                };
                let _ = self
                    .apply(vec![NewAction {
                        model: models::CHAT_MESSAGE.into(),
                        model_id: id,
                        action: SyncActionCode::C,
                        data: Some(serde_json::json!({ "notice": notice })),
                    }])
                    .await;
            }
            _ => {}
        }
    }

    async fn write_context(&self, space: &str, context: Option<&SpaceContext>) {
        let _ = self
            .apply(vec![NewAction {
                model: models::SPACE.into(),
                model_id: space.to_string(),
                action: SyncActionCode::C,
                data: Some(serde_json::json!({ "context": context })),
            }])
            .await;
    }

    /// "Start fresh with summary" (docs/spaces.md "Context window"): the
    /// next turn starts a new agent session instead of resuming the old one,
    /// seeded with a summary of the conversation (the transcript, summarized
    /// again from the whole of it) in place of the agent's own context. The
    /// chat stays as it is.
    pub async fn fresh_space_session(&self, space: &str) -> AppResult<Space> {
        let _queue = self.space_queue_lock(space).await;
        let row = self.space_row(space).await?;
        if row.remote.is_some() {
            return Err(AppError::Invalid(
                "this space runs on another device".into(),
            ));
        }
        if row.status == SpaceStatus::Running {
            return Err(AppError::Invalid(
                "wait for the turn to end, or stop it first".into(),
            ));
        }
        if row.status == SpaceStatus::Archived {
            return Err(AppError::Invalid("the space is archived".into()));
        }
        // A kept process still holds the old session.
        self.kill_parked(&row.id, crate::usecases::space_tasks::NOTE_NEW_PROCESS)
            .await;
        self.apply(vec![NewAction {
            model: models::SPACE.into(),
            model_id: row.id.clone(),
            action: SyncActionCode::C,
            data: Some(serde_json::json!({
                "agent_session": null,
                "handoff_summary": null,
                "context": row.context.as_ref().map(|c| SpaceContext {
                    used: 0,
                    window: c.window,
                    at: self.0.deps.clock.now(),
                }),
            })),
        }])
        .await?;
        let notice = ChatNotice::Compacted {
            trigger: Some("fresh".into()),
            pre_tokens: row.context.as_ref().map(|c| c.used),
            summary: None,
        };
        self.post_notice(&row, row.agent, notice).await;
        crate::usecases::telemetry::space_action("fresh_session");
        self.space_row(space).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(used: u64, window: Option<u64>) -> SpaceContext {
        SpaceContext {
            used,
            window,
            at: 1,
        }
    }

    #[test]
    fn a_usage_sets_the_meter_and_keeps_the_window() {
        let before = ctx(10, Some(200_000));
        let e = AgentEvent::Context {
            used: Some(50_000),
            window: None,
        };
        assert_eq!(
            next_context(2, Some(&before), &e),
            Some(SpaceContext {
                used: 50_000,
                window: Some(200_000),
                at: 2
            })
        );
    }

    #[test]
    fn a_window_alone_keeps_the_usage_and_needs_one_to_start() {
        let w = AgentEvent::Context {
            used: None,
            window: Some(1_000_000),
        };
        assert_eq!(
            next_context(2, Some(&ctx(7, None)), &w).map(|c| (c.used, c.window)),
            Some((7, Some(1_000_000)))
        );
        // No usage seen yet: nothing to show, so nothing to write.
        assert_eq!(next_context(2, None, &w), None);
    }

    #[test]
    fn no_change_writes_nothing() {
        let before = ctx(5, Some(100));
        let e = AgentEvent::Context {
            used: Some(5),
            window: Some(100),
        };
        assert_eq!(next_context(9, Some(&before), &e), None);
    }

    #[test]
    fn compaction_resets_then_the_summary_estimates() {
        let before = ctx(160_000, Some(200_000));
        let c = AgentEvent::Compacted {
            trigger: None,
            pre_tokens: None,
        };
        let after = next_context(2, Some(&before), &c).unwrap();
        assert_eq!((after.used, after.window), (0, Some(200_000)));
        let s = AgentEvent::CompactSummary {
            text: "x".repeat(4_000),
        };
        let est = next_context(3, Some(&after), &s).unwrap();
        assert_eq!(est.used, 1_000);
    }

    #[test]
    fn other_events_are_not_context() {
        assert_eq!(next_context(1, None, &AgentEvent::Stalled), None);
    }
}
