//! The audit reporter (docs/team.md "Audit"): what a member's spaces did,
//! queued in the store and posted to the org in batches.
//!
//! ```text
//! space_started · turn (tool calls by name) · shipped (pr_url) ·
//! space_archived · policy_blocked
//!   ─▶ only while the active org is a team: an event with a client uuid,
//!      `where` computer (cloud on the headless host)
//!   ─▶ store kv team.audit.queue  [{org, event, queued_at, attempts, next_at}]
//!   ─▶ flush: the active org's due events, ≤ 100 per POST /v1/team/audit
//!        ok ─▶ dropped from the queue (the cloud is idempotent on ids)
//!        fail ─▶ next_at = now + 30 s · 2^attempts (≤ 1 h)
//!      queued > 7 days ─▶ dropped
//! ```
//!
//! Never a prompt, a reply, file contents, tool arguments or a token: names,
//! ids and counts.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use theodore_contract::TurnStep;
use theodore_domain::team::{AuditEvent, AuditKind};

use crate::core::Core;

pub(crate) const QUEUE_KEY: &str = "team.audit.queue";
pub(crate) const BATCH: usize = 100;
pub(crate) const KEEP_MS: i64 = 7 * 24 * 3600 * 1000;
const RETRY_MS: i64 = 30_000;
const RETRY_MAX_MS: i64 = 3600 * 1000;
/// More than this queued: the oldest go (a week offline of a busy host).
const MAX_QUEUED: usize = 20_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Queued {
    pub org: String,
    pub event: AuditEvent,
    pub queued_at: i64,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default)]
    pub next_at: i64,
}

/// What a caller records; the reporter adds the id, time, `where` and
/// device.
pub(crate) struct Recorded {
    pub kind: AuditKind,
    pub space_id: String,
    pub space_title: Option<String>,
    pub project: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub effort: Option<String>,
    pub pr_url: Option<String>,
    pub tools: Option<BTreeMap<String, u32>>,
}

/// Tool calls of a turn by tool name: counts only, never what they did.
pub(crate) fn tool_counts(steps: &[TurnStep]) -> BTreeMap<String, u32> {
    let mut out = BTreeMap::new();
    for s in steps {
        if let TurnStep::Tool { name, .. } = s {
            *out.entry(name.clone()).or_insert(0) += 1;
        }
    }
    out
}

/// Pure: drops what's been queued too long (and the oldest past
/// `MAX_QUEUED`), then picks up to `BATCH` of `org`'s due events.
pub(crate) fn due(queue: &mut Vec<Queued>, org: &str, now: i64) -> Vec<AuditEvent> {
    queue.retain(|q| now - q.queued_at <= KEEP_MS);
    if queue.len() > MAX_QUEUED {
        let cut = queue.len() - MAX_QUEUED;
        queue.drain(..cut);
    }
    queue
        .iter()
        .filter(|q| q.org == org && q.next_at <= now)
        .take(BATCH)
        .map(|q| q.event.clone())
        .collect()
}

/// Pure: the backoff after `attempts` failures.
pub(crate) fn retry_after(attempts: u32) -> i64 {
    RETRY_MS
        .saturating_mul(1i64 << attempts.min(20))
        .min(RETRY_MAX_MS)
}

impl Core {
    async fn audit_queue(&self) -> Vec<Queued> {
        let store = self.0.deps.store.clone();
        tokio::task::spawn_blocking(move || store.kv_get(QUEUE_KEY))
            .await
            .ok()
            .and_then(|r| r.ok())
            .flatten()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default()
    }

    async fn audit_save(&self, queue: &[Queued]) {
        let store = self.0.deps.store.clone();
        let Ok(value) = serde_json::to_value(queue) else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || store.kv_set(QUEUE_KEY, &value)).await;
    }

    /// Queues one event for the active team org (nothing without one), then
    /// flushes in the background.
    pub(crate) async fn team_audit_record(&self, r: Recorded) {
        let Some(org) = self.team_active_org() else {
            return;
        };
        let device_name = if self.team_where() == theodore_domain::team::AuditWhere::Cloud {
            None
        } else {
            let settings = self.fleet_settings().await;
            Some(self.fleet_name(&settings).await)
        };
        let now = self.0.deps.clock.now();
        let event = AuditEvent {
            id: uuid::Uuid::new_v4().to_string(),
            at: now,
            kind: r.kind,
            space_id: r.space_id,
            space_title: r.space_title,
            project: r.project,
            where_: self.team_where(),
            device_name,
            agent: r.agent,
            model: r.model,
            mode: r.mode,
            effort: r.effort,
            pr_url: r.pr_url,
            tools: r.tools,
        };
        {
            let _q = self.0.team.audit_lock.lock().await;
            let mut queue = self.audit_queue().await;
            queue.push(Queued {
                org,
                event,
                queued_at: now,
                attempts: 0,
                next_at: 0,
            });
            self.audit_save(&queue).await;
        }
        let core = self.clone();
        tokio::spawn(async move { core.team_audit_flush().await });
    }

    /// Posts the active org's due events, a batch at a time.
    pub(crate) async fn team_audit_flush(&self) {
        let Some(org) = self.team_active_org() else {
            return;
        };
        let _q = self.0.team.audit_lock.lock().await;
        let mut queue = self.audit_queue().await;
        let before = queue.len();
        let Some(ctx) = self.team_ctx(false).await.filter(|c| c.org_id == org) else {
            // Still prune what's too old.
            due(&mut queue, &org, self.0.deps.clock.now());
            if queue.len() != before {
                self.audit_save(&queue).await;
            }
            return;
        };
        loop {
            let now = self.0.deps.clock.now();
            let batch = due(&mut queue, &org, now);
            if batch.is_empty() {
                break;
            }
            match self.0.deps.team.post_audit(&ctx.auth, &batch).await {
                Ok(_) => {
                    let sent: std::collections::HashSet<&str> =
                        batch.iter().map(|e| e.id.as_str()).collect();
                    queue.retain(|q| !sent.contains(q.event.id.as_str()));
                }
                Err(e) => {
                    tracing::info!(error.code = e.code(), "audit events not sent yet: {e}");
                    let ids: std::collections::HashSet<&str> =
                        batch.iter().map(|e| e.id.as_str()).collect();
                    for q in queue
                        .iter_mut()
                        .filter(|q| ids.contains(q.event.id.as_str()))
                    {
                        q.attempts += 1;
                        q.next_at = now + retry_after(q.attempts);
                    }
                    break;
                }
            }
        }
        self.audit_save(&queue).await;
    }

    /// The audit event of a space, filled from its row.
    pub(crate) async fn team_audit_space(
        &self,
        space: &theodore_contract::Space,
        kind: AuditKind,
        pr_url: Option<String>,
        tools: Option<BTreeMap<String, u32>>,
    ) {
        if self.team_active_org().is_none() {
            return;
        }
        let project = self
            .project_row(&space.project)
            .await
            .ok()
            .flatten()
            .map(|p| p.repo.slug());
        self.team_audit_record(Recorded {
            kind,
            space_id: space.id.clone(),
            space_title: space.title.clone().or_else(|| Some(space.name.clone())),
            project,
            agent: Some(space.agent.as_str().to_string()),
            model: space.model.clone(),
            mode: Some(crate::usecases::team_policy::mode_str(space.mode).to_string()),
            effort: space.effort.clone(),
            pr_url,
            tools,
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use theodore_domain::team::AuditWhere;

    fn ev(id: &str) -> AuditEvent {
        AuditEvent {
            id: id.into(),
            at: 0,
            kind: AuditKind::Turn,
            space_id: "s".into(),
            space_title: None,
            project: None,
            where_: AuditWhere::Computer,
            device_name: None,
            agent: None,
            model: None,
            mode: None,
            effort: None,
            pr_url: None,
            tools: None,
        }
    }

    fn q(org: &str, id: &str, queued_at: i64, next_at: i64) -> Queued {
        Queued {
            org: org.into(),
            event: ev(id),
            queued_at,
            attempts: 0,
            next_at,
        }
    }

    #[test]
    fn due_takes_the_orgs_ready_events_in_batches_and_drops_the_old() {
        let now = KEEP_MS + 10;
        let mut queue = vec![
            q("a", "old", 0, 0),
            q("a", "ready", now - 5, 0),
            q("b", "other-org", now - 5, 0),
            q("a", "later", now - 5, now + 1),
        ];
        let got: Vec<String> = due(&mut queue, "a", now)
            .into_iter()
            .map(|e| e.id)
            .collect();
        assert_eq!(got, ["ready"]);
        assert_eq!(queue.len(), 3, "the week-old one is gone");
        let mut many: Vec<Queued> = (0..250).map(|i| q("a", &i.to_string(), now, 0)).collect();
        assert_eq!(due(&mut many, "a", now).len(), BATCH);
    }

    #[test]
    fn retries_back_off_up_to_an_hour() {
        assert_eq!(retry_after(1), 60_000);
        assert_eq!(retry_after(2), 120_000);
        assert_eq!(retry_after(40), RETRY_MAX_MS);
    }

    #[test]
    fn tool_counts_are_names_and_numbers_only() {
        let tool = |name: &str| TurnStep::Tool {
            name: name.into(),
            target: Some("/secret/path".into()),
            ok: Some(true),
            id: None,
            parent: None,
            detail: Some("rm -rf".into()),
            summary: None,
            added: None,
            removed: None,
            background: false,
        };
        let steps = vec![
            tool("Bash"),
            TurnStep::Text {
                text: "hello".into(),
                parent: None,
            },
            tool("Edit"),
            tool("Bash"),
        ];
        let counts = tool_counts(&steps);
        assert_eq!(counts.len(), 2);
        assert_eq!(counts["Bash"], 2);
        assert_eq!(counts["Edit"], 1);
    }
}
