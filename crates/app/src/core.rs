//! `Core`: the headless app object. Owns the sync log's broadcast, the
//! revision cache, running agents, and the outbox/poller background tasks
//! (plan §2.1, §3).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use theodore_contract::{Ephemeral, SyncFrame, models};
use theodore_domain::{PrId, PrRef, PrSummary, Revision, Sha};
use theodore_ports::{NewAction, Store, StoreResult, SyncAction, SyncActionCode};
use tokio::sync::{Mutex, Notify, RwLock, broadcast};
use tokio_util::sync::CancellationToken;

use crate::deps::Deps;
use crate::wire::to_wire_action;

/// A cached revision plus what's needed to re-derive it (git paths) without
/// re-fetching from the host.
pub(crate) struct RevisionEntry {
    pub revision: Arc<Revision>,
    pub repo_path: PathBuf,
    pub worktree_path: PathBuf,
    pub pr_ref: PrRef,
    /// Where the repo layer of the review's config is read.
    pub base: crate::usecases::review_config::ConfigBase,
}

impl RevisionEntry {
    /// Where this review's config is read.
    pub fn config_source(&self) -> crate::usecases::review_config::ReviewSource<'_> {
        crate::usecases::review_config::ReviewSource {
            repo: &self.pr_ref.repo,
            repo_path: &self.repo_path,
            worktree: &self.worktree_path,
            base: &self.base,
        }
    }
}

pub(crate) struct RunHandle {
    pub cancel: CancellationToken,
    /// A restart: the turn ends at the agent's next safe point and is
    /// resumed by the next launch (`usecases::space_restart`). A review
    /// run's is never fired.
    pub pause: CancellationToken,
}

impl RunHandle {
    pub(crate) fn new(cancel: CancellationToken) -> Self {
        Self {
            cancel,
            pause: CancellationToken::new(),
        }
    }
}

pub(crate) struct Inner {
    pub deps: Deps,
    pub sync_tx: broadcast::Sender<SyncFrame>,
    pub ephemeral_tx: broadcast::Sender<Ephemeral>,
    /// Serializes every `Store::apply` + broadcast so sync frames are
    /// published in the same order sync ids were assigned, with no gaps.
    pub apply_lock: Mutex<()>,
    pub last_broadcast: AtomicU64,
    pub revisions: RwLock<HashMap<(PrId, Sha), Arc<RevisionEntry>>>,
    pub current_head: RwLock<HashMap<PrId, Sha>>,
    pub etags: RwLock<HashMap<PrId, String>>,
    pub runs: RwLock<HashMap<String, RunHandle>>,
    /// Wakes the outbox worker as soon as an item is pushed, so it doesn't
    /// wait for its idle poll (which is paced by `Clock`, not wall time).
    pub outbox_notify: Notify,
    /// Callers waiting on one outbox item's outcome (`enqueue_and_wait`):
    /// `None` when it landed, the host's message when it failed for good —
    /// then the caller reports it and the worker shows no toast of its own.
    pub outbox_waiters:
        tokio::sync::Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Option<String>>>>,
    pub shutdown: CancellationToken,
    /// Serializes PR opens so two callers never clone/fetch the same PR twice.
    pub open_lock: tokio::sync::Mutex<()>,
    /// Serializes shipping spaces (Open PR / Push / Merge locally): two
    /// clicks never squash and push the same space twice.
    pub ship_lock: tokio::sync::Mutex<()>,
    /// When each space's remote (ls-remote, PR lookup) was last asked by
    /// the git observer (docs/spaces.md "Agents run any git command"):
    /// in memory only, so a quiet space costs no row write.
    pub git_remote_checked: std::sync::Mutex<HashMap<String, i64>>,
    /// PRs whose grouping is running, so a PR is never grouped twice at
    /// once; `true` when another run was asked for meanwhile (a push), to
    /// run on the then-current head once this one ends
    /// (`usecases::grouping::GroupingSlot`).
    pub grouping_inflight: std::sync::Mutex<HashMap<PrId, bool>>,
    /// Last host health the UI was told about (`Ephemeral::HostStatus`):
    /// online, rate-limit reset, token accepted, answering with server
    /// errors.
    pub host_health: std::sync::Mutex<(bool, Option<i64>, bool, bool)>,
    /// While the host is unreachable the pollers make no host calls; this
    /// paces the one probe that notices it's back (`poller::probe_host`).
    pub host_probe: std::sync::Mutex<crate::poller::HostProbe>,
    /// Which open PRs are polled, and how often (`poll_plan`).
    pub poll_plan: std::sync::Mutex<crate::poll_plan::PollPlan>,
    /// The app's window is in front (the shell reports it; `true` where
    /// there is no window). A window in the background polls slower.
    pub window_focused: std::sync::atomic::AtomicBool,
    /// The window just came to the front: the inbox poller looks at once
    /// if its last look is not fresh.
    pub inbox_kick: std::sync::atomic::AtomicBool,
    /// Test hook: counts the inbox poller's finished passes, so a test
    /// waits for the poller's own tick instead of real time.
    #[cfg(test)]
    pub inbox_ticks: tokio::sync::watch::Sender<u64>,
    /// Test hook: counts the turns whose trailing git observation is over,
    /// so a test waits for it instead of real time.
    #[cfg(test)]
    pub turn_observed: tokio::sync::watch::Sender<u64>,
    /// A rate-limit episode is going: the warning was logged, and the next
    /// one waits for a host read that gets through.
    pub rate_episode: std::sync::atomic::AtomicBool,
    /// When each PR was last asked for its state because a search no longer
    /// returned it (`usecases/reconcile.rs`). Memory only: a restart asks again.
    pub reconciled: std::sync::Mutex<HashMap<PrId, i64>>,
    /// The device flow's `device_code` + poll interval between `login_start`
    /// and the login finishing (plan "login"): kept in memory only, never
    /// persisted — a restart just means starting over.
    pub login: Mutex<Option<crate::usecases::host::LoginSession>>,
    /// `linear_issues` results per PR, for about 5 minutes (plan "Linear"):
    /// Peek and the Review header both ask on every render, and Linear's
    /// API has no conditional-GET story to make repeat lookups free.
    pub linear_cache: std::sync::Mutex<HashMap<PrId, (i64, Vec<theodore_contract::LinearIssue>)>>,
    /// The Theodore account: session, sign-in in progress, refresher.
    pub account: crate::usecases::account::AccountState,
    /// Per space: its commands' last log lines and the ones in flight.
    pub space_rt: std::sync::Mutex<HashMap<String, crate::usecases::space_commands::SpaceRuntime>>,
    /// Per space: the errors Theodore hit for it, for its agent
    /// (`usecases::space_errors`); in memory, like `space_rt`.
    pub space_errors: crate::usecases::space_errors::SpaceErrorBook,
    /// Serializes port reservation, so two creates never take one port.
    pub ports_lock: tokio::sync::Mutex<()>,
    /// Serializes changes to a space's setup stage (so the goal starts once).
    pub setup_lock: tokio::sync::Mutex<()>,
    /// Config problems already shown (`file\0key`): warned once per session.
    pub config_warned: std::sync::Mutex<std::collections::HashSet<String>>,
    /// Merged project configs by a hash of their layers' text
    /// (`usecases::review_config`).
    pub review_config: std::sync::Mutex<HashMap<String, Arc<crate::config::Merged>>>,
    /// A host project's cache path, by project id, once the config editor
    /// fetched it: checking as you type reads it without fetching again
    /// (`usecases::config_editor`).
    pub config_repos: std::sync::Mutex<HashMap<String, PathBuf>>,
    /// Serializes the review config's bookkeeping: the ignored-findings
    /// count on a skill run, the head `review.auto_skills` last ran at.
    pub review_lock: tokio::sync::Mutex<()>,
    /// `review.auto_skills` runs at all (`Core::set_auto_skills`).
    pub auto_skills: std::sync::atomic::AtomicBool,
    /// Worktrees open on the code-intelligence port, and the install
    /// suggestions already made (`usecases::code_intel`).
    pub code_intel: crate::usecases::code_intel::CodeIntelState,
    /// A space's open terminals (docs/spaces.md "Terminal"), by terminal
    /// id: purely in memory, like `space_rt` — never synced, gone on
    /// restart (the PTYs themselves don't survive one either).
    pub term_rt: std::sync::Mutex<HashMap<String, crate::usecases::space_terminal::TerminalEntry>>,
    /// Spaces' send queues and the turns "Send now" can steer into.
    pub space_queue: crate::usecases::space_queue::QueueState,
    pub space_tasks: crate::usecases::space_tasks::SpaceTasks,
    /// The website a space's PR links back through
    /// (`Core::set_space_link_base`): `https://theodore.cloud/s/<id>`.
    pub space_link_base: std::sync::Mutex<Option<String>>,
    /// `ask_user` questions waiting for your answer, by question id
    /// (`usecases::space_questions`).
    pub questions:
        std::sync::Mutex<HashMap<String, crate::usecases::space_questions::PendingQuestion>>,
    /// The desktop's "Send raw" in flight: `(space, text)` that skip the
    /// key redaction once (`usecases::space_redact`).
    pub raw_sends: std::sync::Mutex<std::collections::HashSet<(String, String)>>,
    /// Secrets given as "Use once", by space then variable name: in memory
    /// only, gone when Theodore quits (`usecases::space_secrets`).
    pub once_secrets: std::sync::Mutex<HashMap<String, std::collections::BTreeMap<String, String>>>,
    /// "My reports": what follows report issues (`Core::follow_reports`);
    /// `None` until the shell sets one, and for good in sandbox/fixtures.
    pub reports: std::sync::Mutex<Option<crate::usecases::reports::ReportsFollow>>,
    /// Chat reports drafted for the report window (`usecases::report`).
    pub report_drafts: crate::usecases::report::ReportDrafts,
    /// The fleet: link, devices, hosted and remote spaces (`usecases::fleet`).
    pub fleet: crate::usecases::fleet::FleetState,
    /// The Team plan: the synced view, the poll loop's wake, the audit
    /// queue's lock (`usecases::team`).
    pub team: crate::usecases::team::TeamRuntime,
    /// Sub-spaces: the running turns' text so far, the start lock
    /// (`usecases::space_children`).
    pub sub_spaces: crate::usecases::space_children::SubSpaceState,
    /// Each agent account's latest usage limit (`usecases::agent_accounts`).
    pub agent_limits: crate::usecases::agent_accounts::LimitBook,
    /// The shell's updater, for `theodore_version` / `theodore_update`
    /// (`usecases::space_restart`); `None` in the CLI and tests.
    pub updater: std::sync::RwLock<Option<Arc<dyn theodore_ports::UpdaterPort>>>,
    /// A restart is under way: no turn starts, queued messages wait.
    pub restarting: std::sync::atomic::AtomicBool,
    /// How long an interrupted agent gets before it is killed, in ms
    /// (`space_restart::PAUSE_WAIT`; tests shorten it).
    pub pause_wait_ms: AtomicU64,
}

/// Inbound streams the shell (Tauri or the CLI) forwards to the UI.
pub struct Receivers {
    pub sync: broadcast::Receiver<SyncFrame>,
    pub ephemeral: broadcast::Receiver<Ephemeral>,
}

#[derive(Clone)]
pub struct Core(pub(crate) Arc<Inner>);

/// `actions` without the full PR rows that say what the store already does.
/// Every refresh rewrites each PR it finds: most have not changed, and each
/// such write filled the sync log and woke every reader for nothing.
///
/// The host knows nothing of `stack` (`refresh_stacks` computes it from the
/// stored rows and patches what changed), so a rewrite keeps the stored one.
fn drop_unchanged_prs(store: &dyn Store, actions: Vec<NewAction>) -> StoreResult<Vec<NewAction>> {
    let mut touched = std::collections::HashSet::new();
    let mut kept = Vec::with_capacity(actions.len());
    for mut action in actions {
        // Written earlier in this batch: the stored row is not what it meets.
        let first = touched.insert((action.model.clone(), action.model_id.clone()));
        let refresh = action.action == SyncActionCode::U
            && (action.model == models::PR || action.model == models::PR_DETAIL);
        if first
            && refresh
            && let Some(data) = action.data.as_mut()
            && let Some(row) = store.get(&action.model, &action.model_id)?
        {
            if action.model == models::PR
                && data.get("stack").is_none_or(serde_json::Value::is_null)
                && let Some(stack) = row.data.get("stack").filter(|v| !v.is_null())
            {
                data["stack"] = stack.clone();
            }
            if same_fields(data, &row.data) {
                continue;
            }
        }
        kept.push(action);
    }
    Ok(kept)
}

/// Equal, with a null field the same as a missing one (a merge patch
/// removes the key it sets to null).
fn same_fields(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    let (Some(a), Some(b)) = (a.as_object(), b.as_object()) else {
        return a == b;
    };
    let covers = |x: &serde_json::Map<String, serde_json::Value>,
                  y: &serde_json::Map<String, serde_json::Value>| {
        x.iter()
            .all(|(k, v)| y.get(k).unwrap_or(&serde_json::Value::Null) == v)
    };
    covers(a, b) && covers(b, a)
}

impl Core {
    /// Starts the core: an initial `last_sync_id` read from the store, and
    /// the outbox + poller background loops.
    pub fn start(deps: Deps) -> (Core, Receivers) {
        let (sync_tx, sync_rx) = broadcast::channel(1024);
        let (ephemeral_tx, ephemeral_rx) = broadcast::channel(1024);
        let last = deps.store.last_sync_id().unwrap_or(0);
        let open = crate::usecases::account::gate_open_at_start(&deps);

        let inner = Arc::new(Inner {
            deps,
            sync_tx,
            ephemeral_tx,
            apply_lock: Mutex::new(()),
            last_broadcast: AtomicU64::new(last),
            revisions: RwLock::new(HashMap::new()),
            current_head: RwLock::new(HashMap::new()),
            etags: RwLock::new(HashMap::new()),
            runs: RwLock::new(HashMap::new()),
            outbox_notify: Notify::new(),
            outbox_waiters: tokio::sync::Mutex::new(HashMap::new()),
            shutdown: CancellationToken::new(),
            open_lock: tokio::sync::Mutex::new(()),
            ship_lock: tokio::sync::Mutex::new(()),
            git_remote_checked: std::sync::Mutex::new(HashMap::new()),
            grouping_inflight: std::sync::Mutex::new(HashMap::new()),
            host_health: std::sync::Mutex::new((true, None, true, false)),
            host_probe: std::sync::Mutex::new(crate::poller::HostProbe::default()),
            poll_plan: std::sync::Mutex::new(crate::poll_plan::PollPlan::default()),
            window_focused: std::sync::atomic::AtomicBool::new(true),
            inbox_kick: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            inbox_ticks: tokio::sync::watch::channel(0).0,
            #[cfg(test)]
            turn_observed: tokio::sync::watch::channel(0).0,
            rate_episode: std::sync::atomic::AtomicBool::new(false),
            reconciled: std::sync::Mutex::new(HashMap::new()),
            login: Mutex::new(None),
            linear_cache: std::sync::Mutex::new(HashMap::new()),
            account: crate::usecases::account::AccountState::new(open),
            space_rt: std::sync::Mutex::new(HashMap::new()),
            space_errors: Default::default(),
            ports_lock: tokio::sync::Mutex::new(()),
            setup_lock: tokio::sync::Mutex::new(()),
            config_warned: std::sync::Mutex::new(std::collections::HashSet::new()),
            review_config: crate::usecases::review_config::new_cache(),
            config_repos: std::sync::Mutex::new(HashMap::new()),
            review_lock: tokio::sync::Mutex::new(()),
            auto_skills: std::sync::atomic::AtomicBool::new(true),
            code_intel: Default::default(),
            term_rt: std::sync::Mutex::new(HashMap::new()),
            space_queue: Default::default(),
            space_tasks: Default::default(),
            space_link_base: std::sync::Mutex::new(None),
            questions: std::sync::Mutex::new(HashMap::new()),
            raw_sends: std::sync::Mutex::new(std::collections::HashSet::new()),
            once_secrets: std::sync::Mutex::new(HashMap::new()),
            reports: std::sync::Mutex::new(None),
            report_drafts: Default::default(),
            fleet: Default::default(),
            team: Default::default(),
            sub_spaces: Default::default(),
            agent_limits: Default::default(),
            updater: std::sync::RwLock::new(None),
            restarting: std::sync::atomic::AtomicBool::new(false),
            pause_wait_ms: AtomicU64::new(
                crate::usecases::space_restart::PAUSE_WAIT.as_millis() as u64
            ),
        });

        let core = Core(inner.clone());
        {
            let core = core.clone();
            tokio::spawn(async move {
                core.fail_interrupted_runs().await;
                core.fail_interrupted_spaces().await;
                core.pause_resumed_mirrors().await;
                // Turns paused for the restart go on (docs/spaces.md §7).
                core.resume_paused_turns().await;
            });
        }
        {
            let core = core.clone();
            tokio::spawn(async move {
                core.continue_due_pauses().await;
                core.run_pause_loop().await;
            });
        }
        // Limits of runs whose account the agent layer picked (chat,
        // skills, fixes, grouping): kept like a space turn's.
        if let Some(mut seen) = core.0.deps.agents.limits_seen() {
            let core = core.clone();
            tokio::spawn(async move {
                loop {
                    match seen.recv().await {
                        Ok(s) => core.note_agent_limit(s.agent, &s.account, s.limit).await,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => return,
                    }
                }
            });
        }
        // Host traffic waits for the account gate (`account_hold`): the
        // outbox and the poller hold on every tick, the start-up inbox
        // refresh and clones before they begin. Free when sign-in isn't
        // required; else they start once signed in.
        tokio::spawn(crate::outbox::run(inner.clone()));
        tokio::spawn(crate::poller::run(inner.clone()));
        tokio::spawn(crate::sync::compactor::run(inner.clone()));
        {
            let core = core.clone();
            tokio::spawn(async move {
                if core.account_hold().await {
                    let _ = core.refresh_inbox().await;
                }
            });
        }
        {
            let core = core.clone();
            tokio::spawn(async move {
                if core.account_hold().await {
                    let _ = core.resume_cloning_projects().await;
                }
            });
        }
        {
            let core = core.clone();
            tokio::spawn(async move { core.account_resume().await });
        }
        {
            let core = core.clone();
            tokio::spawn(async move { core.fleet_resume().await });
        }
        {
            let core = core.clone();
            tokio::spawn(async move { core.team_run().await });
        }

        (
            core,
            Receivers {
                sync: sync_rx,
                ephemeral: ephemeral_rx,
            },
        )
    }

    /// Stops the background loops. Idempotent.
    /// Runs left `running` by a previous process can never finish: mark them
    /// failed so the UI doesn't show them spinning forever.
    async fn fail_interrupted_runs(&self) {
        use theodore_contract::models;
        let store = self.0.deps.store.clone();
        let Ok(Ok(rows)) = tokio::task::spawn_blocking(move || store.all(models::SKILL_RUN)).await
        else {
            return;
        };
        let actions: Vec<theodore_ports::NewAction> = rows
            .into_iter()
            .filter(|r| r.data.get("status").and_then(|s| s.as_str()) == Some("running"))
            .map(|r| theodore_ports::NewAction {
                model: models::SKILL_RUN.into(),
                model_id: r.id,
                action: theodore_ports::SyncActionCode::C,
                data: Some(serde_json::json!({ "status": "failed", "error": "interrupted: Theodore was closed" })),
            })
            .collect();
        if !actions.is_empty() {
            let _ = self.apply(actions).await;
        }
    }

    pub fn shutdown(&self) {
        self.0.shutdown.cancel();
    }

    pub fn deps(&self) -> &Deps {
        &self.0.deps
    }

    /// Every PR open in this session (plan "worktree locks"): the GC
    /// keep-list must never drop one of these, even if its host state has
    /// gone to closed/merged underneath it since it was opened.
    pub async fn open_pr_refs(&self) -> Vec<PrRef> {
        let current = self.0.current_head.read().await;
        let revisions = self.0.revisions.read().await;
        current
            .iter()
            .filter_map(|(pr, head)| revisions.get(&(pr.clone(), head.clone())))
            .map(|e| e.pr_ref.clone())
            .collect()
    }

    /// Whether `err` is about the connection itself (shown by a banner),
    /// rather than about one request.
    pub(crate) fn is_connection_error(err: &theodore_ports::HostError) -> bool {
        use theodore_ports::HostError;
        matches!(
            err,
            HostError::Auth
                | HostError::RateLimited { .. }
                | HostError::Network(_)
                | HostError::Server(_)
        )
    }

    /// Whether the host answered the last read (host health's `online`).
    pub(crate) fn host_online(&self) -> bool {
        self.0
            .host_health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .0
    }

    /// The PR the user is looking at (opened, or any action on it): polled
    /// every 15 s from now on, and at once if it had been left alone.
    pub(crate) fn touch_pr(&self, pr: &PrId) {
        let now = self.0.deps.clock.now();
        self.0
            .poll_plan
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .touch(pr, now);
    }

    /// The shell's word that the window is in front (`true`) or not. Coming
    /// to the front refreshes the PR on screen once and has the inbox look
    /// again if its last look is old; going to the background slows every
    /// poll down (docs/plan.md §6.6.1).
    pub fn set_window_focused(&self, focused: bool) {
        let was = self
            .0
            .window_focused
            .swap(focused, std::sync::atomic::Ordering::SeqCst);
        if focused && !was {
            let now = self.0.deps.clock.now();
            self.0
                .poll_plan
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .refocused(now);
            self.0
                .inbox_kick
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    pub(crate) fn window_focused(&self) -> bool {
        self.0
            .window_focused
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// What the host's API quota allows background reads right now: the
    /// rate-limit reset the host last answered with, else its quota
    /// headers (`HostAdapter::rate_status`).
    pub(crate) fn poll_budget(&self) -> crate::poll_plan::Budget {
        use crate::poll_plan::Budget;
        let now = self.0.deps.clock.now();
        let limited = self
            .0
            .host_health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .filter(|until| *until > now);
        if let Some(until) = limited {
            return Budget::Paused { until };
        }
        // A reading from a window that has since reset says nothing.
        match self.0.deps.host.rate_status().filter(|s| s.reset_at > now) {
            Some(s) if s.remaining == 0 => Budget::Paused { until: s.reset_at },
            Some(s) if s.is_low() => Budget::Low,
            _ => Budget::Normal,
        }
    }

    /// The first rate-limit answer of an episode: one warning (docs/telemetry.md
    /// `host.rate_limited`) saying which limit, when it resets and which call
    /// sites spent the last ten minutes.
    fn log_rate_limit_episode(&self, reset_at: i64) {
        if self
            .0
            .rate_episode
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        let host = &self.0.deps.host;
        let limit = match host.rate_status() {
            Some(s) if s.remaining == 0 => "primary",
            Some(_) => "secondary",
            None => "unknown",
        };
        let top: Vec<String> = host
            .call_sites(Some(10 * 60_000))
            .iter()
            .take(5)
            .map(|s| {
                format!(
                    "{} x{} ({} not modified) {}pt",
                    s.site, s.requests, s.not_modified, s.points
                )
            })
            .collect();
        tracing::warn!(
            error.code = "host.rate_limited",
            limit,
            reset_at,
            top_call_sites = %top.join("; "),
            "host rate limit reached; background refresh paused until the reset"
        );
    }

    /// Reports a host read's outcome as host health, so the UI's offline,
    /// token and rate-limit banners reflect reads (inbox, polling, opening
    /// a PR) and not only outbox writes. Emits only when health changes.
    pub(crate) fn note_host<T>(&self, result: &theodore_ports::HostResult<T>) {
        use theodore_ports::HostError;
        let next = match result {
            Ok(_) => {
                self.0
                    .rate_episode
                    .store(false, std::sync::atomic::Ordering::SeqCst);
                (true, None, true, false)
            }
            Err(HostError::Auth) => (true, None, false, false),
            Err(HostError::RateLimited { reset_at }) => {
                self.log_rate_limit_episode(*reset_at);
                (true, Some(*reset_at), true, false)
            }
            Err(HostError::Network(_)) => (false, None, true, false),
            // It answered: up, but in trouble — not offline.
            Err(HostError::Server(_)) => (true, None, true, true),
            // A 404, a validation error, … says nothing about the connection.
            Err(_) => return,
        };
        let (changed, went_offline) = {
            let mut health = self.0.host_health.lock().unwrap_or_else(|p| p.into_inner());
            let changed = *health != next;
            let went_offline = health.0 && !next.0;
            *health = next;
            (changed, went_offline)
        };
        {
            let now = self.0.deps.clock.now();
            let mut probe = self.0.host_probe.lock().unwrap_or_else(|p| p.into_inner());
            if went_offline {
                probe.arm(now);
            } else if next.0 {
                probe.reset();
            }
        }
        // Every failure is re-sent (a window that opened after the first one
        // must still learn of it); recovery only once.
        if changed || result.is_err() {
            self.emit(Ephemeral::HostStatus {
                online: next.0,
                rate_limited_until: next.1,
                auth_ok: next.2,
                server_trouble: next.3,
            });
        }
    }

    pub fn emit(&self, event: Ephemeral) {
        let _ = self.0.ephemeral_tx.send(event);
    }

    /// Applies a batch through `Store::apply` on `spawn_blocking`, then
    /// broadcasts one contiguous `SyncFrame`. The single `apply_lock` keeps
    /// concurrent writers (transactions, the outbox, the poller, agent
    /// runs) from interleaving sync ids out of order.
    pub(crate) async fn apply(&self, actions: Vec<NewAction>) -> StoreResult<Vec<SyncAction>> {
        if actions.is_empty() {
            return Ok(Vec::new());
        }
        let _guard = self.0.apply_lock.lock().await;
        let store = self.0.deps.store.clone();
        let applied = tokio::task::spawn_blocking(move || {
            let actions = drop_unchanged_prs(store.as_ref(), actions)?;
            if actions.is_empty() {
                return Ok(Vec::new());
            }
            store.apply(actions)
        })
        .await
        .map_err(|e| theodore_ports::StoreError::Db(e.to_string()))??;
        if applied.is_empty() {
            return Ok(applied);
        }
        self.publish(&applied);
        Ok(applied)
    }

    /// Queues an outbox item and wakes the worker immediately (it would
    /// otherwise only notice on its next, `Clock`-paced idle poll).
    pub(crate) async fn enqueue_outbox(
        &self,
        op: &'static str,
        payload: serde_json::Value,
    ) -> theodore_ports::StoreResult<u64> {
        let store = self.0.deps.store.clone();
        let id = tokio::task::spawn_blocking(move || store.outbox_push(op, payload))
            .await
            .map_err(|e| theodore_ports::StoreError::Db(e.to_string()))??;
        self.0.outbox_notify.notify_one();
        Ok(id)
    }

    /// `enqueue_outbox`, then waits up to `wait` for the item's outcome:
    /// `Ok` once it landed — or if it's still going (offline, backing
    /// off), where the outbox carries on as usual — `Err` with the host's
    /// words if it refused, which the caller reports instead of a toast.
    pub(crate) async fn enqueue_and_wait(
        &self,
        op: &'static str,
        payload: serde_json::Value,
        wait: std::time::Duration,
    ) -> Result<(), crate::error::AppError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let id = {
            // Held across the push: the worker can't settle the item
            // before its waiter is in place.
            let mut waiters = self.0.outbox_waiters.lock().await;
            let id = self.enqueue_outbox(op, payload).await?;
            waiters.insert(id, tx);
            id
        };
        match tokio::time::timeout(wait, rx).await {
            Ok(Ok(Some(message))) => Err(crate::error::AppError::Refused(message)),
            Ok(_) => Ok(()),
            Err(_) => {
                self.0.outbox_waiters.lock().await.remove(&id);
                Ok(())
            }
        }
    }

    /// `apply` plus `enqueue_outbox`, atomically (plan "Fix target" accept
    /// flow): a caller that both changes a model row and enqueues a host
    /// write for it must not land one half without the other.
    pub(crate) async fn apply_with_outbox(
        &self,
        actions: Vec<NewAction>,
        op: &'static str,
        payload: serde_json::Value,
    ) -> theodore_ports::StoreResult<Vec<SyncAction>> {
        let _guard = self.0.apply_lock.lock().await;
        let store = self.0.deps.store.clone();
        let (applied, _outbox_id) =
            tokio::task::spawn_blocking(move || store.apply_with_outbox(actions, op, payload))
                .await
                .map_err(|e| theodore_ports::StoreError::Db(e.to_string()))??;
        self.publish(&applied);
        self.0.outbox_notify.notify_one();
        Ok(applied)
    }

    /// Looks up the host-side `PrRef` for a locally known PR (outbox calls
    /// need it; the UI only ever deals in `PrId`).
    pub(crate) async fn pr_ref(&self, pr: &PrId) -> Option<PrRef> {
        if let Some(entry) = self
            .0
            .revisions
            .read()
            .await
            .values()
            .find(|e| &e.pr_ref.id() == pr)
        {
            return Some(entry.pr_ref.clone());
        }
        let store = self.0.deps.store.clone();
        let id = pr.0.clone();
        let row = tokio::task::spawn_blocking(move || store.get(models::PR, &id))
            .await
            .ok()?
            .ok()??;
        let summary: PrSummary = serde_json::from_value(row.data).ok()?;
        Some(summary.pr)
    }

    /// A search result older than the stored row (its `updated_at` is
    /// behind): the search started before a write the core already applied
    /// — a merge, a fresh `get_pr` — and must not roll the row back.
    pub(crate) async fn is_stale_summary(&self, pr_id: &str, incoming_updated_at: i64) -> bool {
        let store = self.0.deps.store.clone();
        let id = pr_id.to_string();
        let stored = tokio::task::spawn_blocking(move || store.get(models::PR, &id))
            .await
            .ok()
            .and_then(|r| r.ok())
            .flatten();
        stored
            .and_then(|r| r.data.get("updated_at").and_then(|v| v.as_i64()))
            .is_some_and(|stored_at| stored_at > incoming_updated_at)
    }

    /// `reasons` comes from the inbox searches, not from fetching one PR or
    /// a project's PR list: those carry none, and writing them as-is drops
    /// a PR out of the inbox. Keep what the inbox last said.
    pub(crate) async fn keep_inbox_reasons(&self, pr_id: &str, summary: &mut serde_json::Value) {
        let empty = summary
            .get("reasons")
            .and_then(|v| v.as_array())
            .is_none_or(|a| a.is_empty());
        if !empty {
            return;
        }
        let store = self.0.deps.store.clone();
        let id = pr_id.to_string();
        let stored = tokio::task::spawn_blocking(move || store.get(models::PR, &id))
            .await
            .ok()
            .and_then(|r| r.ok())
            .flatten();
        if let Some(reasons) = stored
            .as_ref()
            .and_then(|r| r.data.get("reasons"))
            .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
        {
            summary["reasons"] = reasons.clone();
        }
    }

    /// Writes `pr` + `pr_detail` from an already-fetched `PrDetail` (plan
    /// §3/§6): the one place every path that has a fresh `PrDetail` —
    /// opening a PR, a push, a host-write follow-up refresh — turns it
    /// into sync actions, so the shape can't drift between them.
    pub(crate) async fn apply_pr_detail(
        &self,
        detail: &theodore_domain::PrDetail,
    ) -> crate::error::AppResult<()> {
        let pr_s = detail.summary.pr.id().0.clone();
        crate::poller::wake_if_pushed(self, &detail.summary.pr.id(), &detail.summary.head_sha)
            .await;
        let mut summary_data = serde_json::to_value(&detail.summary)
            .map_err(|e| crate::error::AppError::Invalid(e.to_string()))?;
        self.keep_inbox_reasons(&pr_s, &mut summary_data).await;
        let detail_data = serde_json::to_value(detail)
            .map_err(|e| crate::error::AppError::Invalid(e.to_string()))?;
        let viewed =
            crate::reading::host_viewed_actions(self, &detail.summary.pr.id(), &detail.viewed)
                .await;
        let mut actions = vec![
            NewAction {
                model: models::PR.into(),
                model_id: pr_s.clone(),
                action: theodore_ports::SyncActionCode::U,
                data: Some(summary_data),
            },
            NewAction {
                model: models::PR_DETAIL.into(),
                model_id: pr_s,
                action: theodore_ports::SyncActionCode::U,
                data: Some(detail_data),
            },
        ];
        actions.extend(viewed);
        self.apply(actions).await?;
        Ok(())
    }

    /// Conditionally fetches `pr` by its etag and, if the host reports it
    /// modified, applies the fresh `pr_detail` — regardless of whether the
    /// head moved (plan §6.6): comments, threads, checks and labels can all
    /// change without a push, and must not be silently dropped. Returns the
    /// detail so a caller (the poller) can keep using it without fetching
    /// twice.
    pub(crate) async fn refresh_pr(
        &self,
        pr: &PrId,
        pr_ref: &PrRef,
    ) -> Option<theodore_domain::PrDetail> {
        let etag = self.0.etags.read().await.get(pr).cloned();
        let fetched = self.0.deps.host.get_pr(pr_ref, etag.as_deref()).await;
        // A local branch review's "host" is this machine: it says nothing
        // about the network.
        if pr_ref.repo.host != theodore_domain::HostKind::Local {
            self.note_host(&fetched);
        }
        let theodore_ports::Fetched::Modified { etag, value } = fetched.ok()? else {
            return None;
        };
        if let Some(etag) = etag {
            self.0.etags.write().await.insert(pr.clone(), etag);
        }
        self.apply_pr_detail(&value).await.ok()?;
        Some(value)
    }

    fn publish(&self, actions: &[SyncAction]) {
        if actions.is_empty() {
            return;
        }
        let from = self.0.last_broadcast.load(Ordering::SeqCst);
        let last = actions.last().expect("non-empty").id;
        let frame = SyncFrame {
            from_sync_id: from,
            last_sync_id: last,
            actions: actions.iter().cloned().map(to_wire_action).collect(),
            resync_required: false,
        };
        self.0.last_broadcast.store(last, Ordering::SeqCst);
        let _ = self.0.sync_tx.send(frame);
    }
}
