//! In-memory fakes for every port, plus small fixture builders, so `app`
//! can be tested without any adapter crate.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use theodore_contract::TokenSource;
use theodore_domain::{
    AgentId, Anchor, CheckRollup, FileDiff, FileStatus, Group, GroupId, GroupKind, Grouping,
    HostRepo, Hunk, HunkId, LineKind, Millis, Person, PrDetail, PrRef, PrState, PrSummary, RepoRef,
    Revision, Sha, Side,
};
use theodore_ports::{
    AccountConfig, AccountError, AccountOrganization, AccountPort, AccountProfile, AccountResult,
    AccountSession, AgentError, AgentEvent, AgentInfo, AgentPort, AgentRequest, AgentRun,
    BranchInfo, BrowserSignIn, CallbackListener, CallbackPage, CallbackParams, Capabilities,
    Changes, Clock, CommitLog, ConflictEntry, DeviceCodeStart, DeviceLoginPort, DevicePoll,
    DeviceSignIn, DeviceSignInPoll, DiffOptions, Fetched, GitError, GitPort, GitResult,
    HostAdapter, HostError, HostResult, InboxSection, IncomingCallback, MergeMethod, MergeStatus,
    ModelRow, NewAction, OutboxItem, OutboxStatus, ReviewSubmission, Secrets, SecretsError, Store,
    StoreError, StoreResult, SubmittedReview, SyncAction, SyncActionCode, TrackedIssue, Worktree,
};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::deps::{Deps, Grouper, TokenStatus};
use crate::error::GrouperError;

// ── clock ─────────────────────────────────────────────────────────────────

pub struct FakeClock {
    now: Mutex<Millis>,
    notify: Notify,
}

impl FakeClock {
    pub fn new(start: Millis) -> Arc<Self> {
        Arc::new(Self {
            now: Mutex::new(start),
            notify: Notify::new(),
        })
    }

    pub fn advance(&self, by_ms: i64) {
        {
            let mut g = self.now.lock().unwrap();
            *g += by_ms;
        }
        self.notify.notify_waiters();
    }
}

#[async_trait]
impl Clock for FakeClock {
    fn now(&self) -> Millis {
        *self.now.lock().unwrap()
    }

    async fn sleep(&self, d: Duration) {
        let target = self.now() + d.as_millis() as i64;
        loop {
            // Enabled before the look: `notify_waiters` only wakes futures
            // already registered, so an `advance` between the check and
            // the await would otherwise be missed and the sleep never end.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.now() >= target {
                return;
            }
            notified.await;
        }
    }
}

// ── store ─────────────────────────────────────────────────────────────────

#[derive(Default)]
struct StoreState {
    next_id: u64,
    log: Vec<SyncAction>,
    models: HashMap<(String, String), ModelRow>,
    outbox: Vec<OutboxItem>,
    next_outbox_id: u64,
    kv: HashMap<String, serde_json::Value>,
    /// `(space, parts)` by `(run, call)`.
    tool_payloads: HashMap<(String, String), (String, serde_json::Map<String, serde_json::Value>)>,
    fleet_hosted: Vec<theodore_ports::FleetHostedRow>,
    /// By space: `(seq, event)`, oldest first.
    fleet_journal: HashMap<String, Vec<(u64, serde_json::Value)>>,
    /// `req_id` → `(issued_at, done)`.
    fleet_seen: HashMap<String, (i64, bool)>,
    /// `fleet_seen_put` of a done request fails (a full disk, say).
    fail_seen_done: bool,
}

type ReadHook = Box<dyn FnOnce() + Send>;

pub struct FakeStore(Mutex<StoreState>, Mutex<Option<ReadHook>>);

impl FakeStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self(Mutex::new(StoreState::default()), Mutex::new(None)))
    }

    /// Runs `hook` just before the next `query`: a write racing a read.
    pub fn before_next_read(&self, hook: ReadHook) {
        *self.1.lock().unwrap() = Some(hook);
    }

    /// From now on, recording a fleet request as done fails.
    pub fn fail_fleet_seen_done(&self) {
        self.0.lock().unwrap().fail_seen_done = true;
    }

    /// Test-only inspection, not part of `Store`.
    pub fn outbox_snapshot(&self) -> Vec<OutboxItem> {
        self.0.lock().unwrap().outbox.clone()
    }
}

impl Store for FakeStore {
    fn fleet_hosted_put(&self, row: &theodore_ports::FleetHostedRow) -> StoreResult<()> {
        let mut s = self.0.lock().unwrap();
        s.fleet_hosted.retain(|r| r.space != row.space);
        s.fleet_hosted.push(row.clone());
        Ok(())
    }

    fn fleet_hosted_all(&self) -> StoreResult<Vec<theodore_ports::FleetHostedRow>> {
        Ok(self.0.lock().unwrap().fleet_hosted.clone())
    }

    fn fleet_journal_append(
        &self,
        space: &str,
        seq: u64,
        event: &serde_json::Value,
        keep: usize,
    ) -> StoreResult<()> {
        let mut s = self.0.lock().unwrap();
        let j = s.fleet_journal.entry(space.to_string()).or_default();
        j.retain(|(n, _)| *n != seq);
        j.push((seq, event.clone()));
        j.sort_by_key(|(n, _)| *n);
        let drop = j.len().saturating_sub(keep);
        j.drain(..drop);
        Ok(())
    }

    fn fleet_journal_put_mirror(
        &self,
        space: &str,
        seq: u64,
        event: &serde_json::Value,
        (model, id): (&str, &str),
        keep: usize,
    ) -> StoreResult<()> {
        {
            let mut s = self.0.lock().unwrap();
            if let Some(j) = s.fleet_journal.get_mut(space) {
                j.retain(|(n, e)| {
                    *n >= seq || e["kind"] != "mirror" || e["model"] != model || e["id"] != id
                });
            }
        }
        self.fleet_journal_append(space, seq, event, keep)
    }

    fn fleet_seen_put(
        &self,
        req_id: &str,
        issued_at_ms: i64,
        done: bool,
        forget_before_ms: i64,
    ) -> StoreResult<()> {
        let mut s = self.0.lock().unwrap();
        if done && s.fail_seen_done {
            return Err(theodore_ports::StoreError::Db("disk full".into()));
        }
        s.fleet_seen.retain(|_, (at, _)| *at >= forget_before_ms);
        let e = s
            .fleet_seen
            .entry(req_id.to_string())
            .or_insert((issued_at_ms, false));
        e.1 |= done;
        Ok(())
    }

    fn fleet_seen_all(&self) -> StoreResult<Vec<(String, i64, bool)>> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .fleet_seen
            .iter()
            .map(|(id, (at, done))| (id.clone(), *at, *done))
            .collect())
    }

    fn fleet_journal_since(
        &self,
        space: &str,
        since: u64,
        limit: usize,
    ) -> StoreResult<Vec<(u64, serde_json::Value)>> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .fleet_journal
            .get(space)
            .map(|j| {
                j.iter()
                    .filter(|(n, _)| *n > since)
                    .take(limit)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default())
    }

    fn tool_payload_put(
        &self,
        key: &theodore_ports::ToolCallKey,
        part: &str,
        value: &serde_json::Value,
    ) -> StoreResult<()> {
        let mut s = self.0.lock().unwrap();
        s.tool_payloads
            .entry((key.run.clone(), key.call.clone()))
            .or_insert_with(|| (key.space.clone(), serde_json::Map::new()))
            .1
            .insert(part.to_string(), value.clone());
        Ok(())
    }

    fn tool_payload_get(&self, run: &str, call: &str) -> StoreResult<Option<serde_json::Value>> {
        let s = self.0.lock().unwrap();
        Ok(s.tool_payloads
            .get(&(run.to_string(), call.to_string()))
            .map(|(_, parts)| serde_json::Value::Object(parts.clone())))
    }

    fn apply(&self, actions: Vec<NewAction>) -> StoreResult<Vec<SyncAction>> {
        let mut s = self.0.lock().unwrap();
        let mut out = Vec::new();
        for a in actions {
            let key = (a.model.clone(), a.model_id.clone());
            let logged = match a.action {
                SyncActionCode::I => {
                    if s.models.contains_key(&key) {
                        // Retried create whose first attempt committed.
                        continue;
                    }
                    let data = a.data.unwrap_or(serde_json::Value::Null);
                    s.models.insert(
                        key,
                        ModelRow {
                            model: a.model.clone(),
                            id: a.model_id.clone(),
                            data: data.clone(),
                            archived: false,
                        },
                    );
                    Some(data)
                }
                SyncActionCode::U => {
                    let archived = s.models.get(&key).map(|r| r.archived).unwrap_or(false);
                    let data = a.data.unwrap_or(serde_json::Value::Null);
                    s.models.insert(
                        key,
                        ModelRow {
                            model: a.model.clone(),
                            id: a.model_id.clone(),
                            data: data.clone(),
                            archived,
                        },
                    );
                    Some(data)
                }
                SyncActionCode::C => {
                    let Some(existing) = s.models.get(&key).cloned() else {
                        return Err(StoreError::Db(format!(
                            "{}/{} not found",
                            a.model, a.model_id
                        )));
                    };
                    let mut merged = existing.data;
                    if let Some(patch) = a.data.as_ref().and_then(|d| d.as_object()) {
                        if let Some(obj) = merged.as_object_mut() {
                            for (k, v) in patch {
                                obj.insert(k.clone(), v.clone());
                            }
                        } else {
                            merged = a.data.clone().unwrap_or(serde_json::Value::Null);
                        }
                    }
                    s.models.insert(
                        key,
                        ModelRow {
                            model: a.model.clone(),
                            id: a.model_id.clone(),
                            data: merged.clone(),
                            archived: existing.archived,
                        },
                    );
                    Some(merged)
                }
                SyncActionCode::A => {
                    let Some(existing) = s.models.get_mut(&key) else {
                        continue;
                    };
                    existing.archived = true;
                    None
                }
                SyncActionCode::D => {
                    if s.models.remove(&key).is_none() {
                        continue;
                    }
                    None
                }
            };
            s.next_id += 1;
            let action = SyncAction {
                id: s.next_id,
                model: a.model,
                model_id: a.model_id,
                action: a.action,
                data: logged,
            };
            s.log.push(action.clone());
            out.push(action);
        }
        Ok(out)
    }

    fn last_sync_id(&self) -> StoreResult<u64> {
        Ok(self.0.lock().unwrap().next_id)
    }

    fn since(&self, sync_id: u64, limit: u32) -> StoreResult<Vec<SyncAction>> {
        let s = self.0.lock().unwrap();
        Ok(s.log
            .iter()
            .filter(|a| a.id > sync_id)
            .take(limit as usize)
            .cloned()
            .collect())
    }

    fn get(&self, model: &str, id: &str) -> StoreResult<Option<ModelRow>> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .models
            .get(&(model.to_string(), id.to_string()))
            .cloned())
    }

    fn query(&self, model: &str, field: &str, value: &str) -> StoreResult<Vec<ModelRow>> {
        let hook = self.1.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
        let s = self.0.lock().unwrap();
        Ok(s.models
            .values()
            .filter(|r| {
                r.model == model && r.data.get(field).and_then(|v| v.as_str()) == Some(value)
            })
            .cloned()
            .collect())
    }

    fn all(&self, model: &str) -> StoreResult<Vec<ModelRow>> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .models
            .values()
            .filter(|r| r.model == model)
            .cloned()
            .collect())
    }

    fn outbox_push(&self, op: &str, payload: serde_json::Value) -> StoreResult<u64> {
        let mut s = self.0.lock().unwrap();
        s.next_outbox_id += 1;
        let id = s.next_outbox_id;
        s.outbox.push(OutboxItem {
            id,
            op: op.to_string(),
            payload,
            attempts: 0,
            status: OutboxStatus::Pending,
            not_before: 0,
            last_error: None,
        });
        Ok(id)
    }

    fn outbox_take(&self, now: i64) -> StoreResult<Option<OutboxItem>> {
        let mut s = self.0.lock().unwrap();
        if let Some(item) = s
            .outbox
            .iter_mut()
            .find(|i| i.status == OutboxStatus::Pending && i.not_before <= now)
        {
            item.status = OutboxStatus::InFlight;
            return Ok(Some(item.clone()));
        }
        Ok(None)
    }

    fn outbox_done(&self, id: u64) -> StoreResult<()> {
        let mut s = self.0.lock().unwrap();
        if let Some(item) = s.outbox.iter_mut().find(|i| i.id == id) {
            item.status = OutboxStatus::Done;
        }
        Ok(())
    }

    fn outbox_retry(&self, id: u64, not_before: i64, error: &str) -> StoreResult<()> {
        let mut s = self.0.lock().unwrap();
        if let Some(item) = s.outbox.iter_mut().find(|i| i.id == id) {
            item.last_error = Some(error.to_string());
            item.attempts += 1;
            item.not_before = not_before;
            item.status = OutboxStatus::Pending;
        }
        Ok(())
    }

    fn outbox_fail(&self, id: u64, error: &str) -> StoreResult<()> {
        let mut s = self.0.lock().unwrap();
        if let Some(item) = s.outbox.iter_mut().find(|i| i.id == id) {
            item.last_error = Some(error.to_string());
            item.status = OutboxStatus::Failed;
        }
        Ok(())
    }

    fn kv_get(&self, key: &str) -> StoreResult<Option<serde_json::Value>> {
        Ok(self.0.lock().unwrap().kv.get(key).cloned())
    }

    fn kv_set(&self, key: &str, value: &serde_json::Value) -> StoreResult<()> {
        self.0
            .lock()
            .unwrap()
            .kv
            .insert(key.to_string(), value.clone());
        Ok(())
    }

    fn outbox_has_pending(&self, op: &str, payload: &serde_json::Value) -> StoreResult<bool> {
        let s = self.0.lock().unwrap();
        Ok(s.outbox
            .iter()
            .any(|i| i.status == OutboxStatus::Pending && i.op == op && &i.payload == payload))
    }

    fn outbox_pending_count(&self) -> StoreResult<u64> {
        let s = self.0.lock().unwrap();
        Ok(s.outbox
            .iter()
            .filter(|i| matches!(i.status, OutboxStatus::Pending | OutboxStatus::InFlight))
            .count() as u64)
    }
}

// ── secrets ───────────────────────────────────────────────────────────────

pub struct FakeSecrets(Mutex<HashMap<String, String>>);

impl FakeSecrets {
    pub fn new() -> Arc<Self> {
        Arc::new(Self(Mutex::new(HashMap::new())))
    }
}

impl Secrets for FakeSecrets {
    fn get(&self, key: &str) -> Result<Option<String>, SecretsError> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn set(&self, key: &str, value: &str) -> Result<(), SecretsError> {
        self.0
            .lock()
            .unwrap()
            .insert(key.to_string(), value.to_string());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), SecretsError> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

// ── git ───────────────────────────────────────────────────────────────────

/// `(folder, space, to, from)`.
pub type MirrorSyncCall = (PathBuf, String, Sha, Sha);
/// `(folder, space, to, paths)`.
pub type MirrorEditedCall = (PathBuf, String, Sha, Vec<String>);
/// `(folder, from, paths)`.
pub type MirrorRestoreCall = (PathBuf, Sha, Vec<String>);

/// One `space_apply`: into which worktree, the change `from..to`, and the
/// sides' labels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyCall {
    pub worktree: PathBuf,
    pub from: Sha,
    pub to: Sha,
    pub ours: String,
    pub theirs: String,
}

/// A bundle `FakeGit` made or took in (docs/spaces.md "Sub-spaces on other
/// devices"): its bytes are `BUNDLE <name> <tip> <exclude…>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleCall {
    pub import: bool,
    /// The ref the bundle carries (`create`) or lands on (`import`).
    pub name: String,
    pub tip: Sha,
    pub exclude: Vec<Sha>,
}

pub struct FakeGit {
    pub repo_path: PathBuf,
    /// Every `bundle_create` and `bundle_import`, in order.
    pub bundles: Mutex<Vec<BundleCall>>,
    /// `bundle_create` / `bundle_import` errors, consumed before succeeding.
    pub bundle_errors: Mutex<VecDeque<GitError>>,
    /// What `grep` returns for any pattern; `None`: `Unsupported`, like
    /// the trait's default.
    pub grep_hits: Mutex<Option<Vec<theodore_ports::GrepHit>>>,
    /// Parent of every PR worktree `worktree()` hands out: private to this
    /// fake, so files a test plants (or an earlier run left) never leak
    /// into another test.
    worktree_root: tempfile::TempDir,
    head: Mutex<Sha>,
    revision: Mutex<Revision>,
    files: Mutex<HashMap<(String, String), Vec<u8>>>,
    /// `diff_file`'s answers, by `(from, to, path)`; anything else: no change.
    file_diffs: Mutex<HashMap<(String, String, String), theodore_domain::FileDiff>>,
    /// `(from, to, path)` of every `diff_file`.
    pub diff_file_calls: Mutex<Vec<(Sha, Sha, String)>>,
    /// Last `(branch, message)` passed to `commit_and_push`, for assertions.
    pub last_push: Mutex<Option<(String, String)>>,
    /// The author of that last `commit_and_push`.
    pub last_push_author: Mutex<Option<theodore_ports::Identity>>,
    push_responses: Mutex<VecDeque<GitResult<Sha>>>,

    // ── projects (plan "projects") ───────────────────────────────────────
    mirror_path: PathBuf,
    mirror_calls: Mutex<Vec<(PathBuf, RepoRef)>>,
    is_repo_value: Mutex<bool>,
    /// Paths `is_tracked` says git has.
    pub tracked: Mutex<Vec<String>>,
    /// What `exclude_locally` was asked to ignore.
    pub excluded: Mutex<Vec<String>>,
    default_branch_value: Mutex<Option<String>>,
    branches_value: Mutex<Vec<BranchInfo>>,
    resolve_refs: Mutex<HashMap<String, Sha>>,
    commits: Mutex<HashMap<String, CommitLog>>,
    commit_log_value: Mutex<Vec<CommitLog>>,
    /// Full file lists of past commits, newest first, for
    /// `co_change_commits` (which filters them like the real one).
    history: Mutex<Vec<Vec<String>>>,
    removed_repos: Mutex<Vec<RepoRef>>,
    conflicts_value: Mutex<GitResult<Vec<ConflictEntry>>>,
    /// `None`: `working_state` is `Unsupported`, like the trait default.
    working_state_value: Mutex<Option<theodore_ports::WorkingState>>,
    working_state_calls: Mutex<Vec<PathBuf>>,
    removed_worktrees: Mutex<Vec<PrRef>>,
    // ── spaces (docs/spaces.md) ────────────────────────────────────────
    /// Heads the next `space_checkpoint` calls return, in order; when empty
    /// a checkpoint leaves the space where it was (nothing changed).
    checkpoint_heads: Mutex<VecDeque<Sha>>,
    /// Errors the next `space_checkpoint` calls fail with, before any head.
    checkpoint_errors: Mutex<VecDeque<GitError>>,
    /// `(space, message)` of every `space_checkpoint`.
    pub checkpoints: Mutex<Vec<(String, String)>>,
    /// The next `space_checkpoint` waits for this once it is recorded.
    checkpoint_gate: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    /// The next `space_worktree` waits for this (a turn preparing).
    worktree_gate: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    /// Errors the next `space_worktree` calls fail with.
    worktree_errors: Mutex<VecDeque<GitError>>,
    /// What `numstat` answers; none: it fails.
    numstats: Mutex<Option<Vec<theodore_ports::FileStat>>>,
    /// `(from, to)` of every `numstat`.
    pub numstat_calls: Mutex<Vec<(Sha, Sha)>>,
    removed_spaces: Mutex<Vec<String>>,
    /// Where space worktrees are created as real directories (tests that
    /// copy files or run commands in them); `None`: a fake path.
    space_root: Mutex<Option<PathBuf>>,
    /// `(space, to)` of every `space_reset`.
    pub resets: Mutex<Vec<(String, Sha)>>,
    /// Update from base: what the next `space_merge` / `space_merge_finish`
    /// calls return, in order (empty: `Merged("merged-<tip>")`), and
    /// `(call, space, sha)` of each — `merge` / `finish` with the tip,
    /// `abort` with the checkpoint.
    merge_results: Mutex<VecDeque<theodore_ports::SpaceMerge>>,
    pub merge_calls: Mutex<Vec<(&'static str, String, Sha)>>,
    /// `merge_base`'s answers by `(a, b)` (either order); unset: `a`, as
    /// if `b` had `a` in its history (the base merged in).
    merge_bases: Mutex<HashMap<(String, String), Sha>>,
    /// `space_merge` (a sub-space into its parent): what the next
    /// `space_apply` calls return, in order (empty: one file `merged.txt`,
    /// +1 −0, no conflicts), and every call.
    apply_results: Mutex<VecDeque<GitResult<theodore_ports::SpaceApply>>>,
    pub apply_calls: Mutex<Vec<ApplyCall>>,
    /// The `HEAD` every `space_reset` moved the worktree to.
    pub reset_heads: Mutex<Vec<Sha>>,
    /// A space worktree's own `HEAD` (`SpaceCheckpoint::head`); unset: the
    /// checkpoint itself, as before snapshots.
    pub space_heads: Mutex<HashMap<String, Sha>>,
    /// `(paths, from)` of every `space_restore_paths`.
    pub restored: Mutex<Vec<(Vec<String>, Sha)>>,
    /// `space_fingerprint`'s answer.
    pub fingerprint: Mutex<String>,
    /// Shipping a space: identity, squashed commits, pushes, folder ops.
    pub ship: Mutex<FakeShip>,
    /// `observe_worktree`'s answer (what the agent's git left); `None`:
    /// `Unsupported`.
    pub observation: Mutex<Option<theodore_ports::WorktreeObservation>>,
    /// How many times `remote_tip` was asked.
    pub remote_tip_calls: std::sync::atomic::AtomicUsize,
    // ── mirroring a space into a local folder (docs/spaces.md) ──────────
    /// `(folder, space, to, from)` of every `mirror_sync`; empty queue: it
    /// answers `Ok(vec![])` (nothing changed).
    pub mirror_syncs: Mutex<Vec<MirrorSyncCall>>,
    mirror_sync_responses: Mutex<VecDeque<GitResult<Vec<String>>>>,
    /// `(folder, space, to, paths)` of every `mirror_edited`.
    pub mirror_edited_calls: Mutex<Vec<MirrorEditedCall>>,
    mirror_edited_value: Mutex<GitResult<Vec<String>>>,
    /// `(folder, from, paths)` of every `mirror_restore`.
    pub mirror_restores: Mutex<Vec<MirrorRestoreCall>>,
    mirror_restore_value: Mutex<GitResult<Vec<String>>>,
    // ── offline (a PR opened from its local copy) ──────────────────────
    /// `cached_repo` finds the clone on disk (default `true`).
    cached: Mutex<bool>,
    /// Commits `has_commit` says were never downloaded.
    missing_commits: Mutex<std::collections::HashSet<String>>,
    /// Every call that would go to the network (`ensure_repo`, `fetch_pr`).
    network_calls: Mutex<Vec<&'static str>>,
    /// The remote can't be reached: every network call fails with
    /// `GitError::Network`, the way `GitCli` classifies git's stderr.
    offline: Mutex<bool>,
    /// Every sha `worktree` checked the PR worktree out at, in order.
    worktree_calls: Mutex<Vec<Sha>>,
    /// How long `ensure_repo` / `fetch_pr` / `worktree` take, so calls
    /// from two places can overlap (default: no wait).
    git_delay: Mutex<Option<std::time::Duration>>,
}

/// The stderr git prints with no network.
pub const OFFLINE_STDERR: &str = "fatal: unable to access 'https://github.com/acme/widgets.git/': Could not resolve host: github.com";

/// `FakeGit`'s state for shipping a space (docs/spaces.md §6).
#[derive(Default)]
pub struct FakeShip {
    /// `user_identity`'s answer.
    pub identity: Option<theodore_ports::Identity>,
    /// `(space, commit)` of every `space_commit`; the n-th returns `squash<n>`.
    pub commits: Vec<(String, theodore_ports::SpaceCommit)>,
    /// `space_commit` errors, consumed before succeeding.
    pub commit_errors: VecDeque<GitError>,
    /// The remote's branches: branch → tip.
    pub remote: HashMap<String, Sha>,
    /// `(branch, sha)` of every successful `push_branch`.
    pub pushes: Vec<(String, Sha)>,
    /// `push_branch` errors, consumed before succeeding.
    pub push_errors: VecDeque<GitError>,
    /// `(folder, space, message)` of every `merge_into_folder`.
    pub merges: Vec<(PathBuf, String, String)>,
    pub merge_errors: VecDeque<GitError>,
    /// `(folder, space, branch)` of every `write_folder_branch`.
    pub branches: Vec<(PathBuf, String, String)>,
    pub branch_errors: VecDeque<GitError>,
    /// `(parent, path, content, message, author)` of every `commit_file`;
    /// the n-th returns `cfg<n>`, which then `show`s the parent's files
    /// plus this one.
    pub file_commits: Vec<(Sha, String, String, String, theodore_ports::Identity)>,
    /// `dirty_paths`' answer; `None`: unsupported.
    pub dirty: Option<Vec<String>>,
    /// `(folder, paths, message)` of every `commit_paths`.
    pub folder_commits: Vec<(PathBuf, Vec<String>, String)>,
    /// `space_snapshot`'s answer (uncommitted edits); `None`: the space's
    /// checkpoint, as with a clean worktree.
    pub snapshot: Option<Sha>,
    /// `(base, head)` of every `diff`.
    pub diff_calls: Vec<(Sha, Sha)>,
}

/// `GitResult` isn't `Clone` (`GitError` holds a `std::io::Error`); a fake
/// field that stores one still needs to be read more than once, so this
/// clones the `Ok` case and rebuilds a fresh `Unsupported`/`Command` error
/// otherwise (as good as any other canned error for a test).
fn clone_git_result<T: Clone>(r: &GitResult<T>) -> GitResult<T> {
    match r {
        Ok(v) => Ok(v.clone()),
        Err(GitError::Unsupported(s)) => Err(GitError::Unsupported(s)),
        Err(e) => Err(GitError::Command {
            args: "fake".into(),
            code: 1,
            stderr: e.to_string(),
        }),
    }
}

impl FakeGit {
    /// Where `worktree()` puts the PR worktree at `head`.
    pub fn worktree_path(&self, head: &Sha) -> PathBuf {
        self.worktree_root.path().join(format!("wt-{}", head.0))
    }

    pub fn new(head: Sha, revision: Revision) -> Arc<Self> {
        Arc::new(Self {
            repo_path: PathBuf::from("/tmp/theodore-fake-repo"),
            worktree_root: tempfile::tempdir().expect("tempdir"),
            head: Mutex::new(head),
            revision: Mutex::new(revision),
            files: Mutex::new(HashMap::new()),
            file_diffs: Mutex::new(HashMap::new()),
            diff_file_calls: Mutex::new(Vec::new()),
            last_push: Mutex::new(None),
            last_push_author: Mutex::new(None),
            push_responses: Mutex::new(VecDeque::new()),
            mirror_path: PathBuf::from("/tmp/theodore-fake-mirror"),
            mirror_calls: Mutex::new(Vec::new()),
            is_repo_value: Mutex::new(true),
            tracked: Mutex::new(Vec::new()),
            excluded: Mutex::new(Vec::new()),
            default_branch_value: Mutex::new(Some("main".into())),
            branches_value: Mutex::new(Vec::new()),
            resolve_refs: Mutex::new(HashMap::new()),
            commits: Mutex::new(HashMap::new()),
            commit_log_value: Mutex::new(Vec::new()),
            history: Mutex::new(Vec::new()),
            removed_repos: Mutex::new(Vec::new()),
            conflicts_value: Mutex::new(Ok(Vec::new())),
            working_state_value: Mutex::new(None),
            working_state_calls: Mutex::new(Vec::new()),
            removed_worktrees: Mutex::new(Vec::new()),
            checkpoint_heads: Mutex::new(VecDeque::new()),
            checkpoint_errors: Mutex::new(VecDeque::new()),
            checkpoint_gate: Mutex::new(None),
            worktree_gate: Mutex::new(None),
            worktree_errors: Mutex::new(VecDeque::new()),
            checkpoints: Mutex::new(Vec::new()),
            numstats: Mutex::new(None),
            numstat_calls: Mutex::new(Vec::new()),
            removed_spaces: Mutex::new(Vec::new()),
            space_root: Mutex::new(None),
            grep_hits: Mutex::new(None),
            resets: Mutex::new(Vec::new()),
            merge_results: Mutex::new(VecDeque::new()),
            merge_calls: Mutex::new(Vec::new()),
            merge_bases: Mutex::new(HashMap::new()),
            apply_results: Mutex::new(VecDeque::new()),
            apply_calls: Mutex::new(Vec::new()),
            bundles: Mutex::new(Vec::new()),
            bundle_errors: Mutex::new(VecDeque::new()),
            reset_heads: Mutex::new(Vec::new()),
            space_heads: Mutex::new(HashMap::new()),
            restored: Mutex::new(Vec::new()),
            fingerprint: Mutex::new(String::new()),
            observation: Mutex::new(None),
            remote_tip_calls: std::sync::atomic::AtomicUsize::new(0),
            ship: Mutex::new(FakeShip {
                identity: Some(theodore_ports::Identity {
                    name: "Ada Lovelace".into(),
                    email: "ada@example.com".into(),
                }),
                ..FakeShip::default()
            }),
            mirror_syncs: Mutex::new(Vec::new()),
            mirror_sync_responses: Mutex::new(VecDeque::new()),
            mirror_edited_calls: Mutex::new(Vec::new()),
            mirror_edited_value: Mutex::new(Ok(Vec::new())),
            mirror_restores: Mutex::new(Vec::new()),
            mirror_restore_value: Mutex::new(Ok(Vec::new())),
            cached: Mutex::new(true),
            missing_commits: Mutex::new(std::collections::HashSet::new()),
            network_calls: Mutex::new(Vec::new()),
            offline: Mutex::new(false),
            worktree_calls: Mutex::new(Vec::new()),
            git_delay: Mutex::new(None),
        })
    }

    /// The git remote can't (or can again) be reached.
    pub fn set_offline(&self, value: bool) {
        *self.offline.lock().unwrap() = value;
    }

    /// Every sha the PR worktree was checked out at, in order.
    pub fn worktree_calls(&self) -> Vec<Sha> {
        self.worktree_calls.lock().unwrap().clone()
    }

    /// `ensure_repo`, `fetch_pr` and `worktree` each take `d`.
    pub fn set_git_delay(&self, d: std::time::Duration) {
        *self.git_delay.lock().unwrap() = Some(d);
    }

    async fn network(&self, call: &'static str) -> GitResult<()> {
        self.network_calls.lock().unwrap().push(call);
        self.pause().await;
        if *self.offline.lock().unwrap() {
            return Err(GitError::Network(OFFLINE_STDERR.into()));
        }
        Ok(())
    }

    async fn pause(&self) {
        let delay = *self.git_delay.lock().unwrap();
        if let Some(d) = delay {
            tokio::time::sleep(d).await;
        }
    }

    /// Whether `cached_repo` finds a clone on disk.
    pub fn set_cached(&self, value: bool) {
        *self.cached.lock().unwrap() = value;
    }

    /// `has_commit(_, sha)` says no: it was never downloaded.
    pub fn set_missing_commit(&self, sha: &Sha) {
        self.missing_commits.lock().unwrap().insert(sha.0.clone());
    }

    /// Every `ensure_repo` / `fetch_pr` call so far, in order.
    pub fn network_calls(&self) -> Vec<&'static str> {
        self.network_calls.lock().unwrap().clone()
    }

    pub fn set_working_state(&self, value: theodore_ports::WorkingState) {
        *self.working_state_value.lock().unwrap() = Some(value);
    }

    /// Every folder `working_state` was read from.
    pub fn working_state_calls(&self) -> Vec<PathBuf> {
        self.working_state_calls.lock().unwrap().clone()
    }

    /// Every PR `remove_worktree` was called for.
    pub fn removed_worktrees(&self) -> Vec<PrRef> {
        self.removed_worktrees.lock().unwrap().clone()
    }

    /// Makes `merge_tree_conflicts` return `value` (`Ok(vec![...])`,
    /// `Ok(vec![])`, or `Err(GitError::Unsupported(...))` for an old-`git`
    /// test), instead of the default empty-conflicts `Ok`.
    pub fn set_conflicts(&self, value: GitResult<Vec<ConflictEntry>>) {
        *self.conflicts_value.lock().unwrap() = value;
    }

    pub fn push_commit_and_push(&self, r: GitResult<Sha>) {
        self.push_responses.lock().unwrap().push_back(r);
    }

    /// The next `mirror_sync` answers `r` instead of `Ok(vec![])`.
    pub fn push_mirror_sync(&self, r: GitResult<Vec<String>>) {
        self.mirror_sync_responses.lock().unwrap().push_back(r);
    }

    /// Every `mirror_sync` call so far, oldest first.
    pub fn mirror_syncs(&self) -> Vec<MirrorSyncCall> {
        self.mirror_syncs.lock().unwrap().clone()
    }

    /// Makes `mirror_edited` answer `value` instead of the default `Ok(vec![])`.
    pub fn set_mirror_edited(&self, value: GitResult<Vec<String>>) {
        *self.mirror_edited_value.lock().unwrap() = value;
    }

    /// Makes `mirror_restore` answer `value` instead of the default `Ok(vec![])`.
    pub fn set_mirror_restore(&self, value: GitResult<Vec<String>>) {
        *self.mirror_restore_value.lock().unwrap() = value;
    }

    pub fn set_head(&self, head: Sha) {
        *self.head.lock().unwrap() = head;
    }

    pub fn set_revision(&self, revision: Revision) {
        *self.revision.lock().unwrap() = revision;
    }

    pub fn put_file_diff(&self, from: &Sha, to: &Sha, file: theodore_domain::FileDiff) {
        self.file_diffs
            .lock()
            .unwrap()
            .insert((from.0.clone(), to.0.clone(), file.path.clone()), file);
    }

    pub fn put_file(&self, rev: &Sha, path: &str, content: &[u8]) {
        self.files
            .lock()
            .unwrap()
            .insert((rev.0.clone(), path.to_string()), content.to_vec());
    }

    pub fn set_is_repo(&self, value: bool) {
        *self.is_repo_value.lock().unwrap() = value;
    }

    pub fn set_default_branch(&self, value: Option<&str>) {
        *self.default_branch_value.lock().unwrap() = value.map(str::to_string);
    }

    pub fn set_branches(&self, branches: Vec<BranchInfo>) {
        *self.branches_value.lock().unwrap() = branches;
    }

    /// Makes `resolve_ref(_, name)` return `sha` (branch names and base refs
    /// alike — a local branch review resolves both through the same call).
    pub fn set_resolve(&self, name: &str, sha: Sha) {
        self.resolve_refs
            .lock()
            .unwrap()
            .insert(name.to_string(), sha);
    }

    /// What `name` resolves to now (a space's checkpoint ref, say).
    pub fn resolve_ref_of(&self, name: &str) -> Option<Sha> {
        self.resolve_refs.lock().unwrap().get(name).cloned()
    }

    pub fn set_commit(&self, sha: Sha, commit: CommitLog) {
        self.commits.lock().unwrap().insert(sha.0.clone(), commit);
    }

    pub fn set_commit_log(&self, commits: Vec<CommitLog>) {
        *self.commit_log_value.lock().unwrap() = commits;
    }

    /// Past commits (each a list of touched paths, newest first) that
    /// `co_change_commits` reports from.
    pub fn set_history(&self, commits: Vec<Vec<String>>) {
        *self.history.lock().unwrap() = commits;
    }

    pub fn mirror_calls(&self) -> Vec<(PathBuf, RepoRef)> {
        self.mirror_calls.lock().unwrap().clone()
    }

    pub fn removed_repos(&self) -> Vec<RepoRef> {
        self.removed_repos.lock().unwrap().clone()
    }

    /// `numstat` answers `stats` from now on.
    pub fn set_numstat(&self, stats: Vec<theodore_ports::FileStat>) {
        *self.numstats.lock().unwrap() = Some(stats);
    }

    /// The next `space_checkpoint` moves the space to `head`.
    pub fn push_checkpoint(&self, head: Sha) {
        self.checkpoint_heads.lock().unwrap().push_back(head);
    }

    /// The next `space_checkpoint` is seen in `checkpoints`, then waits for
    /// the returned sender: a checkpoint in flight for as long as a test needs.
    pub fn pause_next_checkpoint(&self) -> tokio::sync::oneshot::Sender<()> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        *self.checkpoint_gate.lock().unwrap() = Some(rx);
        tx
    }

    /// The next `space_checkpoint` fails with `e`.
    pub fn push_checkpoint_error(&self, e: GitError) {
        self.checkpoint_errors.lock().unwrap().push_back(e);
    }

    /// The next `space_worktree` (a turn preparing) waits until the
    /// returned sender fires.
    pub fn pause_next_worktree(&self) -> tokio::sync::oneshot::Sender<()> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        *self.worktree_gate.lock().unwrap() = Some(rx);
        tx
    }

    /// The next `space_worktree` fails with `e`.
    pub fn push_worktree_error(&self, e: GitError) {
        self.worktree_errors.lock().unwrap().push_back(e);
    }

    /// The next `space_merge` / `space_merge_finish` returns `r`.
    pub fn push_merge_result(&self, r: theodore_ports::SpaceMerge) {
        self.merge_results.lock().unwrap().push_back(r);
    }

    /// `merge_base(a, b)` (and `(b, a)`) answers `mb` from now on: a base
    /// that moved on without the space merging it in answers the old base.
    pub fn set_merge_base(&self, a: &str, b: &str, mb: Sha) {
        self.merge_bases
            .lock()
            .unwrap()
            .insert((a.to_string(), b.to_string()), mb);
    }

    /// The next `space_apply` returns `r`.
    pub fn push_apply_result(&self, r: GitResult<theodore_ports::SpaceApply>) {
        self.apply_results.lock().unwrap().push_back(r);
    }

    fn merge_call(&self, call: &'static str, space: &str, sha: &Sha) -> theodore_ports::SpaceMerge {
        self.merge_calls
            .lock()
            .unwrap()
            .push((call, space.to_string(), sha.clone()));
        let r = self
            .merge_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| {
                theodore_ports::SpaceMerge::Merged(Sha::new(format!("merged-{sha}")))
            });
        if let theodore_ports::SpaceMerge::Merged(head) = &r {
            self.resolve_refs
                .lock()
                .unwrap()
                .insert(theodore_ports::space_ref(space), head.clone());
            self.ensure_commit(head, call);
        }
        r
    }

    /// Space worktrees become real directories under `root`.
    pub fn set_space_root(&self, root: &Path) {
        *self.space_root.lock().unwrap() = Some(root.to_path_buf());
    }

    pub fn removed_spaces(&self) -> Vec<String> {
        self.removed_spaces.lock().unwrap().clone()
    }

    /// A commit fixture for `sha` unless one is set, so `describe_branch`
    /// works on space checkpoints without per-test setup.
    fn ensure_commit(&self, sha: &Sha, title: &str) {
        self.commits
            .lock()
            .unwrap()
            .entry(sha.0.clone())
            .or_insert_with(|| CommitLog {
                sha: sha.clone(),
                title: title.to_string(),
                author_name: "Theodore".into(),
                author_email: "theodore@localhost".into(),
                at: 0,
            });
    }
}

#[async_trait]
impl GitPort for FakeGit {
    async fn ensure_repo(&self, _repo: &theodore_domain::RepoRef) -> GitResult<PathBuf> {
        self.network("ensure_repo").await?;
        Ok(self.repo_path.clone())
    }
    async fn fetch_pr(&self, _pr: &PrRef) -> GitResult<Sha> {
        self.network("fetch_pr").await?;
        Ok(self.head.lock().unwrap().clone())
    }
    async fn cached_repo(&self, _repo: &theodore_domain::RepoRef) -> GitResult<Option<PathBuf>> {
        Ok(self.cached.lock().unwrap().then(|| self.repo_path.clone()))
    }
    async fn has_commit(&self, _repo: &Path, sha: &Sha) -> GitResult<bool> {
        Ok(!self.missing_commits.lock().unwrap().contains(&sha.0))
    }
    async fn worktree(&self, _pr: &PrRef, head: &Sha) -> GitResult<Worktree> {
        self.worktree_calls.lock().unwrap().push(head.clone());
        self.pause().await;
        Ok(Worktree {
            path: self.worktree_path(head),
            head: head.clone(),
        })
    }
    async fn remove_worktree(&self, pr: &PrRef) -> GitResult<()> {
        self.removed_worktrees.lock().unwrap().push(pr.clone());
        Ok(())
    }
    async fn grep(
        &self,
        _worktree: &Path,
        _pattern: &str,
    ) -> GitResult<Vec<theodore_ports::GrepHit>> {
        self.grep_hits
            .lock()
            .unwrap()
            .clone()
            .ok_or(GitError::Unsupported("grep"))
    }
    async fn gc_worktrees(&self, _keep: &[PrRef]) -> GitResult<u32> {
        Ok(0)
    }
    async fn merge_base(&self, _repo: &Path, a: &Sha, b: &Sha) -> GitResult<Sha> {
        let set = self.merge_bases.lock().unwrap();
        Ok(set
            .get(&(a.0.clone(), b.0.clone()))
            .or_else(|| set.get(&(b.0.clone(), a.0.clone())))
            .cloned()
            .unwrap_or_else(|| a.clone()))
    }
    async fn diff(
        &self,
        _repo: &Path,
        base: &Sha,
        head: &Sha,
        _opts: &DiffOptions,
    ) -> GitResult<Revision> {
        self.ship
            .lock()
            .unwrap()
            .diff_calls
            .push((base.clone(), head.clone()));
        Ok(self.revision.lock().unwrap().clone())
    }
    async fn show(&self, _repo: &Path, rev: &Sha, path: &str) -> GitResult<Option<Vec<u8>>> {
        Ok(self
            .files
            .lock()
            .unwrap()
            .get(&(rev.0.clone(), path.to_string()))
            .cloned())
    }
    async fn list_dir(&self, _repo: &Path, rev: &Sha, dir: &str) -> GitResult<Vec<String>> {
        let prefix = format!("{}/", dir.trim_end_matches('/'));
        let mut names: Vec<String> = self
            .files
            .lock()
            .unwrap()
            .keys()
            .filter(|(r, _)| r == &rev.0)
            .filter_map(|(_, p)| p.strip_prefix(prefix.as_str()))
            .map(|rest| rest.split('/').next().unwrap_or(rest).to_string())
            .collect();
        names.sort();
        names.dedup();
        Ok(names)
    }
    async fn diff_file(
        &self,
        _repo: &Path,
        from: &Sha,
        to: &Sha,
        path: &str,
        _opts: &DiffOptions,
    ) -> GitResult<Option<theodore_domain::FileDiff>> {
        self.diff_file_calls
            .lock()
            .unwrap()
            .push((from.clone(), to.clone(), path.to_string()));
        Ok(self
            .file_diffs
            .lock()
            .unwrap()
            .get(&(from.0.clone(), to.0.clone(), path.to_string()))
            .cloned())
    }
    async fn blob_size(&self, repo: &Path, rev: &Sha, path: &str) -> GitResult<Option<u64>> {
        Ok(self.show(repo, rev, path).await?.map(|b| b.len() as u64))
    }
    async fn blob_head(
        &self,
        repo: &Path,
        rev: &Sha,
        path: &str,
        max: usize,
    ) -> GitResult<Vec<u8>> {
        let mut bytes = self.show(repo, rev, path).await?.unwrap_or_default();
        bytes.truncate(max);
        Ok(bytes)
    }
    async fn commit_and_push(
        &self,
        _worktree: &Path,
        _repo: &theodore_domain::RepoRef,
        branch: &str,
        message: &str,
        author: &theodore_ports::Identity,
    ) -> GitResult<Sha> {
        *self.last_push.lock().unwrap() = Some((branch.to_string(), message.to_string()));
        *self.last_push_author.lock().unwrap() = Some(author.clone());
        self.push_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(Sha::new("pushed-sha")))
    }

    async fn ensure_local_mirror(&self, source: &Path, repo: &RepoRef) -> GitResult<PathBuf> {
        self.mirror_calls
            .lock()
            .unwrap()
            .push((source.to_path_buf(), repo.clone()));
        Ok(self.mirror_path.clone())
    }

    async fn is_repo(&self, _path: &Path) -> GitResult<bool> {
        Ok(*self.is_repo_value.lock().unwrap())
    }

    async fn is_tracked(&self, _folder: &Path, path: &str) -> GitResult<bool> {
        Ok(self.tracked.lock().unwrap().iter().any(|p| p == path))
    }

    async fn exclude_locally(&self, _folder: &Path, pattern: &str) -> GitResult<()> {
        self.excluded.lock().unwrap().push(pattern.to_string());
        Ok(())
    }

    async fn space_exclude_pattern(&self, worktree: &Path, pattern: &str) -> GitResult<()> {
        self.excluded
            .lock()
            .unwrap()
            .push(format!("{}:{pattern}", worktree.display()));
        Ok(())
    }

    async fn default_branch(&self, _repo: &Path) -> GitResult<Option<String>> {
        Ok(self.default_branch_value.lock().unwrap().clone())
    }

    async fn list_branches(
        &self,
        _repo: &Path,
        _default_branch: &str,
    ) -> GitResult<Vec<BranchInfo>> {
        Ok(self.branches_value.lock().unwrap().clone())
    }

    async fn resolve_ref(&self, _repo: &Path, refname: &str) -> GitResult<Sha> {
        self.resolve_refs
            .lock()
            .unwrap()
            .get(refname)
            .cloned()
            .ok_or_else(|| GitError::Parse(format!("no fixture ref {refname}")))
    }

    async fn commit(&self, _repo: &Path, sha: &Sha) -> GitResult<CommitLog> {
        self.commits
            .lock()
            .unwrap()
            .get(sha.as_str())
            .cloned()
            .ok_or_else(|| GitError::Parse(format!("no fixture commit {sha}")))
    }

    async fn commit_log(
        &self,
        _repo: &Path,
        _base: &Sha,
        _head: &Sha,
    ) -> GitResult<Vec<CommitLog>> {
        Ok(self.commit_log_value.lock().unwrap().clone())
    }

    async fn co_change_commits(
        &self,
        _repo: &Path,
        _rev: &Sha,
        paths: &[String],
        max_commits: usize,
        max_files: usize,
    ) -> GitResult<Vec<Vec<String>>> {
        Ok(self
            .history
            .lock()
            .unwrap()
            .iter()
            .take(max_commits)
            .filter(|c| c.len() <= max_files)
            .map(|c| {
                c.iter()
                    .filter(|p| paths.contains(p))
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .filter(|c| !c.is_empty())
            .collect())
    }

    async fn remove_repo(&self, repo: &RepoRef) -> GitResult<()> {
        self.removed_repos.lock().unwrap().push(repo.clone());
        Ok(())
    }
    async fn merge_tree_conflicts(
        &self,
        _repo: &Path,
        _base: &Sha,
        _head: &Sha,
    ) -> GitResult<Vec<ConflictEntry>> {
        clone_git_result(&self.conflicts_value.lock().unwrap())
    }

    async fn working_state(&self, folder: &Path) -> GitResult<theodore_ports::WorkingState> {
        self.working_state_calls
            .lock()
            .unwrap()
            .push(folder.to_path_buf());
        self.working_state_value
            .lock()
            .unwrap()
            .clone()
            .ok_or(GitError::Unsupported("working_state"))
    }

    async fn space_worktree(&self, _repo: &Path, space: &str, base: &Sha) -> GitResult<Worktree> {
        let gate = self.worktree_gate.lock().unwrap().take();
        if let Some(gate) = gate {
            let _ = gate.await;
        }
        if let Some(e) = self.worktree_errors.lock().unwrap().pop_front() {
            return Err(e);
        }
        let refname = theodore_ports::space_ref(space);
        let head = {
            let mut refs = self.resolve_refs.lock().unwrap();
            refs.entry(base.0.clone()).or_insert_with(|| base.clone());
            refs.entry(refname).or_insert_with(|| base.clone()).clone()
        };
        self.ensure_commit(base, "base");
        Ok(Worktree {
            path: match self.space_root.lock().unwrap().as_ref() {
                Some(root) => {
                    let path = root.join(space);
                    let _ = std::fs::create_dir_all(&path);
                    path
                }
                None => PathBuf::from(format!("/tmp/theodore-fake-space-{space}")),
            },
            head,
        })
    }

    async fn numstat(
        &self,
        _repo: &Path,
        from: &Sha,
        to: &Sha,
    ) -> GitResult<Vec<theodore_ports::FileStat>> {
        self.numstat_calls
            .lock()
            .unwrap()
            .push((from.clone(), to.clone()));
        self.numstats
            .lock()
            .unwrap()
            .clone()
            .ok_or(GitError::Unsupported("numstat"))
    }

    async fn space_checkpoint(
        &self,
        _worktree: &Path,
        space: &str,
        message: &str,
    ) -> GitResult<theodore_ports::SpaceCheckpoint> {
        self.checkpoints
            .lock()
            .unwrap()
            .push((space.to_string(), message.to_string()));
        let gate = self.checkpoint_gate.lock().unwrap().take();
        if let Some(gate) = gate {
            let _ = gate.await;
        }
        if let Some(e) = self.checkpoint_errors.lock().unwrap().pop_front() {
            return Err(e);
        }
        let refname = theodore_ports::space_ref(space);
        let next = self.checkpoint_heads.lock().unwrap().pop_front();
        let mut refs = self.resolve_refs.lock().unwrap();
        if let Some(head) = next {
            refs.insert(refname.clone(), head);
        }
        let head = refs
            .get(&refname)
            .cloned()
            .ok_or_else(|| GitError::Parse(format!("no space {space}")))?;
        drop(refs);
        self.ensure_commit(&head, message);
        let wt_head = self
            .space_heads
            .lock()
            .unwrap()
            .get(space)
            .cloned()
            .unwrap_or_else(|| head.clone());
        Ok(theodore_ports::SpaceCheckpoint {
            sha: head,
            head: wt_head,
        })
    }

    async fn worktree_busy(
        &self,
        _worktree: &Path,
    ) -> GitResult<Option<theodore_ports::WorktreeBusy>> {
        // What the next checkpoint would be refused for.
        Ok(match self.checkpoint_errors.lock().unwrap().front() {
            Some(GitError::Busy(busy)) => Some(*busy),
            _ => None,
        })
    }

    async fn space_restore_paths(
        &self,
        _worktree: &Path,
        paths: &[String],
        from: &Sha,
    ) -> GitResult<()> {
        self.restored
            .lock()
            .unwrap()
            .push((paths.to_vec(), from.clone()));
        Ok(())
    }

    async fn space_fingerprint(&self, worktree: &Path) -> GitResult<String> {
        let _ = worktree;
        Ok(self.fingerprint.lock().unwrap().clone())
    }

    async fn space_snapshot(&self, worktree: &Path) -> GitResult<Sha> {
        if let Some(sha) = self.ship.lock().unwrap().snapshot.clone() {
            // Resolvable by its sha, as git would, for a live diff.
            self.resolve_refs
                .lock()
                .unwrap()
                .insert(sha.0.clone(), sha.clone());
            self.ensure_commit(&sha, "snapshot of the worktree");
            return Ok(sha);
        }
        // The space is the worktree's last path component (`space_worktree`).
        let name = worktree
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        let space = name.strip_prefix("theodore-fake-space-").unwrap_or(name);
        self.resolve_refs
            .lock()
            .unwrap()
            .get(&theodore_ports::space_ref(space))
            .cloned()
            .ok_or_else(|| GitError::Parse(format!("no space {space}")))
    }

    async fn space_reset(
        &self,
        _worktree: &Path,
        space: &str,
        to: &theodore_ports::SpaceCheckpoint,
    ) -> GitResult<()> {
        if let Some(e) = self.checkpoint_errors.lock().unwrap().pop_front() {
            return Err(e);
        }
        self.resets
            .lock()
            .unwrap()
            .push((space.to_string(), to.sha.clone()));
        self.reset_heads.lock().unwrap().push(to.head.clone());
        self.space_heads
            .lock()
            .unwrap()
            .insert(space.to_string(), to.head.clone());
        self.resolve_refs
            .lock()
            .unwrap()
            .insert(theodore_ports::space_ref(space), to.sha.clone());
        // A reset can land on a commit no checkpoint made (Continue's new
        // base): `describe_branch` still finds it.
        self.ensure_commit(&to.sha, "reset");
        Ok(())
    }

    async fn space_merge(
        &self,
        _worktree: &Path,
        space: &str,
        tip: &Sha,
        _message: &str,
    ) -> GitResult<theodore_ports::SpaceMerge> {
        Ok(self.merge_call("merge", space, tip))
    }

    async fn space_merge_finish(
        &self,
        _worktree: &Path,
        space: &str,
        tip: &Sha,
        _conflicts: &[String],
        _message: &str,
    ) -> GitResult<theodore_ports::SpaceMerge> {
        Ok(self.merge_call("finish", space, tip))
    }

    async fn bundle_create(
        &self,
        _repo: &Path,
        name: &str,
        tip: &Sha,
        exclude: &[Sha],
    ) -> GitResult<Vec<u8>> {
        if let Some(e) = self.bundle_errors.lock().unwrap().pop_front() {
            return Err(e);
        }
        self.bundles.lock().unwrap().push(BundleCall {
            import: false,
            name: name.to_string(),
            tip: tip.clone(),
            exclude: exclude.to_vec(),
        });
        let ex: Vec<&str> = exclude.iter().map(|e| e.as_str()).collect();
        Ok(format!("BUNDLE {name} {} {}", tip.as_str(), ex.join(" ")).into_bytes())
    }

    async fn bundle_import(&self, _repo: &Path, bytes: &[u8], into: &str) -> GitResult<Sha> {
        if let Some(e) = self.bundle_errors.lock().unwrap().pop_front() {
            return Err(e);
        }
        let text = String::from_utf8_lossy(bytes).to_string();
        let mut words = text.split_whitespace();
        let (Some("BUNDLE"), Some(_), Some(tip)) = (words.next(), words.next(), words.next())
        else {
            return Err(GitError::Refused("not a git bundle".into()));
        };
        let tip = Sha::new(tip);
        let exclude: Vec<Sha> = words.map(Sha::new).collect();
        self.bundles.lock().unwrap().push(BundleCall {
            import: true,
            name: into.to_string(),
            tip: tip.clone(),
            exclude,
        });
        // Resolvable by its sha and the ref, as git would after a fetch.
        {
            let mut refs = self.resolve_refs.lock().unwrap();
            refs.insert(tip.0.clone(), tip.clone());
            refs.insert(into.to_string(), tip.clone());
        }
        self.ensure_commit(&tip, "bundled");
        Ok(tip)
    }

    async fn space_apply(
        &self,
        worktree: &Path,
        from: &Sha,
        to: &Sha,
        ours: &str,
        theirs: &str,
    ) -> GitResult<theodore_ports::SpaceApply> {
        self.apply_calls.lock().unwrap().push(ApplyCall {
            worktree: worktree.to_path_buf(),
            from: from.clone(),
            to: to.clone(),
            ours: ours.to_string(),
            theirs: theirs.to_string(),
        });
        self.apply_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| {
                Ok(theodore_ports::SpaceApply {
                    files: vec![theodore_ports::FileStat {
                        path: "merged.txt".into(),
                        additions: 1,
                        deletions: 0,
                    }],
                    conflicts: Vec::new(),
                })
            })
    }

    async fn space_merge_abort(&self, _worktree: &Path, space: &str, to: &Sha) -> GitResult<()> {
        self.merge_calls
            .lock()
            .unwrap()
            .push(("abort", space.to_string(), to.clone()));
        self.resolve_refs
            .lock()
            .unwrap()
            .insert(theodore_ports::space_ref(space), to.clone());
        Ok(())
    }

    async fn remove_space_worktree(&self, _repo: &Path, space: &str) -> GitResult<()> {
        self.removed_spaces.lock().unwrap().push(space.to_string());
        Ok(())
    }

    async fn user_identity(&self, _repo: &Path) -> GitResult<Option<theodore_ports::Identity>> {
        Ok(self.ship.lock().unwrap().identity.clone())
    }

    async fn space_commit(
        &self,
        _repo: &Path,
        space: &str,
        c: &theodore_ports::SpaceCommit,
    ) -> GitResult<Sha> {
        let mut ship = self.ship.lock().unwrap();
        if let Some(e) = ship.commit_errors.pop_front() {
            return Err(e);
        }
        ship.commits.push((space.to_string(), c.clone()));
        Ok(Sha::new(format!("squash{}", ship.commits.len())))
    }

    async fn observe_worktree(
        &self,
        _worktree: &Path,
    ) -> GitResult<theodore_ports::WorktreeObservation> {
        self.observation
            .lock()
            .unwrap()
            .clone()
            .ok_or(GitError::Unsupported("observe_worktree"))
    }

    async fn remote_tip(
        &self,
        _repo: &Path,
        _repo_ref: &RepoRef,
        branch: &str,
    ) -> GitResult<Option<Sha>> {
        self.remote_tip_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.network("remote_tip").await?;
        Ok(self.ship.lock().unwrap().remote.get(branch).cloned())
    }

    async fn remote_branch(
        &self,
        _repo: &Path,
        _repo_ref: &RepoRef,
        branch: &str,
    ) -> GitResult<Option<Sha>> {
        self.network("remote_branch").await?;
        Ok(self.ship.lock().unwrap().remote.get(branch).cloned())
    }

    async fn push_branch(
        &self,
        _repo: &Path,
        _repo_ref: &RepoRef,
        sha: &Sha,
        branch: &str,
    ) -> GitResult<()> {
        let mut ship = self.ship.lock().unwrap();
        if let Some(e) = ship.push_errors.pop_front() {
            return Err(e);
        }
        ship.remote.insert(branch.to_string(), sha.clone());
        ship.pushes.push((branch.to_string(), sha.clone()));
        Ok(())
    }

    async fn merge_into_folder(
        &self,
        folder: &Path,
        _repo: &Path,
        space: &str,
        message: &str,
    ) -> GitResult<Sha> {
        let mut ship = self.ship.lock().unwrap();
        if let Some(e) = ship.merge_errors.pop_front() {
            return Err(e);
        }
        ship.merges
            .push((folder.to_path_buf(), space.to_string(), message.to_string()));
        Ok(Sha::new("merged000"))
    }

    async fn write_folder_branch(
        &self,
        folder: &Path,
        _repo: &Path,
        space: &str,
        branch: &str,
    ) -> GitResult<()> {
        let mut ship = self.ship.lock().unwrap();
        if let Some(e) = ship.branch_errors.pop_front() {
            return Err(e);
        }
        ship.branches
            .push((folder.to_path_buf(), space.to_string(), branch.to_string()));
        Ok(())
    }

    async fn mirror_sync(
        &self,
        folder: &Path,
        _repo: &Path,
        space: &str,
        to: &Sha,
        from: &Sha,
    ) -> GitResult<Vec<String>> {
        self.mirror_syncs.lock().unwrap().push((
            folder.to_path_buf(),
            space.to_string(),
            to.clone(),
            from.clone(),
        ));
        self.mirror_sync_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(Vec::new()))
    }

    async fn mirror_edited(
        &self,
        folder: &Path,
        _repo: &Path,
        space: &str,
        to: &Sha,
        paths: &[String],
    ) -> GitResult<Vec<String>> {
        self.mirror_edited_calls.lock().unwrap().push((
            folder.to_path_buf(),
            space.to_string(),
            to.clone(),
            paths.to_vec(),
        ));
        clone_git_result(&self.mirror_edited_value.lock().unwrap())
    }

    async fn mirror_restore(
        &self,
        folder: &Path,
        from: &Sha,
        paths: &[String],
    ) -> GitResult<Vec<String>> {
        self.mirror_restores.lock().unwrap().push((
            folder.to_path_buf(),
            from.clone(),
            paths.to_vec(),
        ));
        // What mirroring wrote is gone: the folder reads clean again.
        if let Some(state) = self.working_state_value.lock().unwrap().as_mut() {
            state.dirty_files = 0;
        }
        clone_git_result(&self.mirror_restore_value.lock().unwrap())
    }

    async fn commit_file(
        &self,
        _repo: &Path,
        parent: &Sha,
        path: &str,
        content: &[u8],
        message: &str,
        author: &theodore_ports::Identity,
    ) -> GitResult<Sha> {
        let sha = {
            let mut ship = self.ship.lock().unwrap();
            ship.file_commits.push((
                parent.clone(),
                path.to_string(),
                String::from_utf8_lossy(content).into_owned(),
                message.to_string(),
                author.clone(),
            ));
            Sha::new(format!("cfg{}", ship.file_commits.len()))
        };
        let mut files = self.files.lock().unwrap();
        let inherited: Vec<(String, Vec<u8>)> = files
            .iter()
            .filter(|((rev, _), _)| rev == &parent.0)
            .map(|((_, p), c)| (p.clone(), c.clone()))
            .collect();
        for (p, c) in inherited {
            files.insert((sha.0.clone(), p), c);
        }
        files.insert((sha.0.clone(), path.to_string()), content.to_vec());
        Ok(sha)
    }

    async fn dirty_paths(&self, _folder: &Path) -> GitResult<Vec<String>> {
        self.ship
            .lock()
            .unwrap()
            .dirty
            .clone()
            .ok_or(GitError::Unsupported("dirty_paths"))
    }

    async fn commit_paths(&self, folder: &Path, paths: &[String], message: &str) -> GitResult<Sha> {
        let mut ship = self.ship.lock().unwrap();
        ship.folder_commits
            .push((folder.to_path_buf(), paths.to_vec(), message.to_string()));
        Ok(Sha::new(format!("folder{}", ship.folder_commits.len())))
    }
}

// ── host ──────────────────────────────────────────────────────────────────

/// `(method, title, body)` of one `FakeHost::merge` call.
pub type MergeCall = (MergeMethod, Option<String>, Option<String>);

#[derive(Default)]
pub struct FakeHost {
    /// How many `get_pr` / `changed_since` calls reached the "host".
    pub get_pr_calls: std::sync::atomic::AtomicUsize,
    pub changed_since_calls: std::sync::atomic::AtomicUsize,
    /// How many `search` / `search_checked` calls reached the "host".
    pub search_calls: std::sync::atomic::AtomicUsize,
    pub get_pr_responses: Mutex<VecDeque<HostResult<Fetched<PrDetail>>>>,
    pub set_viewed_responses: Mutex<VecDeque<HostResult<()>>>,
    /// Every `(path, viewed)` a `set_viewed` call was made with.
    pub set_viewed_calls: Mutex<Vec<(String, bool)>>,
    pub submit_review_responses: Mutex<VecDeque<HostResult<SubmittedReview>>>,
    /// Every review a `submit_review` call reached the "host" with.
    pub submit_review_calls: Mutex<Vec<ReviewSubmission>>,
    pub find_marker_responses: Mutex<VecDeque<HostResult<Option<theodore_domain::CommentId>>>>,
    /// Markers already in a comment on the PR: `find_marker` finds these
    /// before it looks at `find_marker_responses`.
    pub posted_markers: Mutex<std::collections::HashSet<String>>,
    pub changed_since_responses: Mutex<VecDeque<HostResult<Changes>>>,
    pub search_responses: Mutex<VecDeque<HostResult<Vec<PrSummary>>>>,
    /// Searches answer `complete: true`. Off by default: a test seeding a row
    /// shouldn't see the startup inbox pass ask after it, or lose a queued
    /// `get_pr` to it.
    pub search_complete: std::sync::atomic::AtomicBool,
    /// Every PR a `get_pr` call asked for, in order.
    pub get_pr_refs: Mutex<Vec<PrRef>>,
    pub viewer_responses: Mutex<VecDeque<HostResult<Person>>>,
    pub reply_responses: Mutex<VecDeque<HostResult<theodore_domain::CommentId>>>,
    /// Every `(thread, body)` a `reply`/`reply_with_marker` call was made
    /// with, for duplicate-post assertions.
    pub reply_calls: Mutex<Vec<(theodore_domain::ThreadId, String)>>,
    pub resolve_responses: Mutex<VecDeque<HostResult<()>>>,
    pub merge_status_responses: Mutex<VecDeque<HostResult<MergeStatus>>>,
    pub merge_responses: Mutex<VecDeque<HostResult<theodore_domain::Sha>>>,
    pub enable_auto_merge_responses: Mutex<VecDeque<HostResult<()>>>,
    pub enqueue_responses: Mutex<VecDeque<HostResult<()>>>,
    pub assignable_users_responses: Mutex<VecDeque<HostResult<Vec<Person>>>>,
    pub request_reviewers_responses: Mutex<VecDeque<HostResult<()>>>,
    pub remove_reviewer_responses: Mutex<VecDeque<HostResult<()>>>,
    pub mark_ready_responses: Mutex<VecDeque<HostResult<()>>>,
    pub convert_to_draft_responses: Mutex<VecDeque<HostResult<()>>>,
    pub update_branch_responses: Mutex<VecDeque<HostResult<()>>>,
    pub add_reaction_responses: Mutex<VecDeque<HostResult<()>>>,
    pub remove_reaction_responses: Mutex<VecDeque<HostResult<()>>>,
    /// Every `(method, title, body)` a `merge` call was made with, for assertions.
    pub merge_calls: Mutex<Vec<MergeCall>>,
    /// Every `(add, add_teams, remove)` reviewer write, for assertions.
    pub reviewer_calls: Mutex<Vec<(Vec<String>, Vec<String>)>>,
    pub remove_reviewer_calls: Mutex<Vec<String>>,
    pub rerun_check_responses: Mutex<VecDeque<HostResult<()>>>,
    /// Every check id `rerun_check` was called with, for assertions.
    pub rerun_check_calls: Mutex<Vec<String>>,
    pub check_log_responses: Mutex<VecDeque<HostResult<Option<String>>>>,
    /// Every check id `check_log` was called with, for assertions.
    pub check_log_calls: Mutex<Vec<String>>,
    pub repo_info_responses: Mutex<VecDeque<HostResult<HostRepo>>>,
    /// Open PRs `create_pr` made, by head branch.
    pub created_prs: Mutex<HashMap<String, PrRef>>,
    /// Every `create_pr` call that reached the "host".
    pub create_pr_calls: Mutex<Vec<(RepoRef, theodore_ports::NewPr)>>,
    /// `create_pr` errors, consumed before succeeding. A queued error is
    /// returned *after* the PR is recorded when `create_pr_lands` is set
    /// (a timeout after the host did open it).
    pub create_pr_errors: Mutex<VecDeque<HostError>>,
    pub create_pr_lands: Mutex<bool>,
    pub get_issue_responses: Mutex<VecDeque<HostResult<TrackedIssue>>>,
    pub open_issues_responses: Mutex<VecDeque<HostResult<Vec<TrackedIssue>>>>,
    /// What `rate_status` reports: the host's last word on its quota.
    pub rate_status: Mutex<Option<theodore_ports::RateStatus>>,
    /// What `call_sites` reports (the per-site counters of the rate-limit
    /// telemetry).
    pub call_sites: Mutex<Vec<theodore_ports::CallSiteStat>>,
}

impl FakeHost {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
    pub fn push_get_pr(&self, r: HostResult<Fetched<PrDetail>>) {
        self.get_pr_responses.lock().unwrap().push_back(r);
    }
    pub fn push_set_viewed(&self, r: HostResult<()>) {
        self.set_viewed_responses.lock().unwrap().push_back(r);
    }
    pub fn push_submit_review(&self, r: HostResult<SubmittedReview>) {
        self.submit_review_responses.lock().unwrap().push_back(r);
    }
    pub fn push_find_marker(&self, r: HostResult<Option<theodore_domain::CommentId>>) {
        self.find_marker_responses.lock().unwrap().push_back(r);
    }
    pub fn push_changed_since(&self, r: HostResult<Changes>) {
        self.changed_since_responses.lock().unwrap().push_back(r);
    }
    pub fn push_search(&self, r: HostResult<Vec<PrSummary>>) {
        self.search_responses.lock().unwrap().push_back(r);
    }
    pub fn push_viewer(&self, r: HostResult<Person>) {
        self.viewer_responses.lock().unwrap().push_back(r);
    }
    pub fn push_reply(&self, r: HostResult<theodore_domain::CommentId>) {
        self.reply_responses.lock().unwrap().push_back(r);
    }
    pub fn push_resolve(&self, r: HostResult<()>) {
        self.resolve_responses.lock().unwrap().push_back(r);
    }
    pub fn push_merge_status(&self, r: HostResult<MergeStatus>) {
        self.merge_status_responses.lock().unwrap().push_back(r);
    }
    pub fn push_merge(&self, r: HostResult<theodore_domain::Sha>) {
        self.merge_responses.lock().unwrap().push_back(r);
    }
    pub fn push_enable_auto_merge(&self, r: HostResult<()>) {
        self.enable_auto_merge_responses
            .lock()
            .unwrap()
            .push_back(r);
    }
    pub fn push_enqueue(&self, r: HostResult<()>) {
        self.enqueue_responses.lock().unwrap().push_back(r);
    }
    pub fn push_assignable_users(&self, r: HostResult<Vec<Person>>) {
        self.assignable_users_responses.lock().unwrap().push_back(r);
    }
    pub fn push_request_reviewers(&self, r: HostResult<()>) {
        self.request_reviewers_responses
            .lock()
            .unwrap()
            .push_back(r);
    }
    pub fn push_remove_reviewer(&self, r: HostResult<()>) {
        self.remove_reviewer_responses.lock().unwrap().push_back(r);
    }
    pub fn push_mark_ready(&self, r: HostResult<()>) {
        self.mark_ready_responses.lock().unwrap().push_back(r);
    }
    pub fn push_convert_to_draft(&self, r: HostResult<()>) {
        self.convert_to_draft_responses.lock().unwrap().push_back(r);
    }
    pub fn push_update_branch(&self, r: HostResult<()>) {
        self.update_branch_responses.lock().unwrap().push_back(r);
    }
    pub fn push_add_reaction(&self, r: HostResult<()>) {
        self.add_reaction_responses.lock().unwrap().push_back(r);
    }
    pub fn push_remove_reaction(&self, r: HostResult<()>) {
        self.remove_reaction_responses.lock().unwrap().push_back(r);
    }
    pub fn merge_calls(&self) -> Vec<MergeCall> {
        self.merge_calls.lock().unwrap().clone()
    }
    pub fn reviewer_calls(&self) -> Vec<(Vec<String>, Vec<String>)> {
        self.reviewer_calls.lock().unwrap().clone()
    }
    pub fn reply_calls(&self) -> Vec<(theodore_domain::ThreadId, String)> {
        self.reply_calls.lock().unwrap().clone()
    }
    pub fn remove_reviewer_calls(&self) -> Vec<String> {
        self.remove_reviewer_calls.lock().unwrap().clone()
    }
    pub fn push_rerun_check(&self, r: HostResult<()>) {
        self.rerun_check_responses.lock().unwrap().push_back(r);
    }
    pub fn rerun_check_calls(&self) -> Vec<String> {
        self.rerun_check_calls.lock().unwrap().clone()
    }
    pub fn push_check_log(&self, r: HostResult<Option<String>>) {
        self.check_log_responses.lock().unwrap().push_back(r);
    }
    pub fn check_log_calls(&self) -> Vec<String> {
        self.check_log_calls.lock().unwrap().clone()
    }
    pub fn push_repo_info(&self, r: HostResult<HostRepo>) {
        self.repo_info_responses.lock().unwrap().push_back(r);
    }
    pub fn push_get_issue(&self, r: HostResult<TrackedIssue>) {
        self.get_issue_responses.lock().unwrap().push_back(r);
    }
    pub fn push_open_issues(&self, r: HostResult<Vec<TrackedIssue>>) {
        self.open_issues_responses.lock().unwrap().push_back(r);
    }
}

#[async_trait]
impl HostAdapter for FakeHost {
    fn kind(&self) -> theodore_domain::HostKind {
        theodore_domain::HostKind::Github
    }
    fn rate_status(&self) -> Option<theodore_ports::RateStatus> {
        *self.rate_status.lock().unwrap()
    }
    fn call_sites(&self, _window_ms: Option<i64>) -> Vec<theodore_ports::CallSiteStat> {
        self.call_sites.lock().unwrap().clone()
    }
    async fn find_open_pr(&self, _repo: &RepoRef, head: &str) -> HostResult<Option<PrRef>> {
        Ok(self.created_prs.lock().unwrap().get(head).cloned())
    }
    async fn create_pr(&self, repo: &RepoRef, pr: &theodore_ports::NewPr) -> HostResult<PrRef> {
        let error = self.create_pr_errors.lock().unwrap().pop_front();
        let lands = *self.create_pr_lands.lock().unwrap();
        let error = match error {
            Some(e) if !lands => return Err(e),
            other => other,
        };
        let mut prs = self.created_prs.lock().unwrap();
        if prs.contains_key(&pr.head) {
            return Err(HostError::Conflict("a PR for this branch exists".into()));
        }
        self.create_pr_calls
            .lock()
            .unwrap()
            .push((repo.clone(), pr.clone()));
        let pr_ref = PrRef {
            repo: repo.clone(),
            number: 100 + prs.len() as u64,
            host_id: None,
        };
        prs.insert(pr.head.clone(), pr_ref.clone());
        match error {
            Some(e) => Err(e),
            None => Ok(pr_ref),
        }
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            viewed: true,
            pending_review: true,
            suggestions: true,
            resolve_threads: true,
            merge_queue: false,
            auto_merge: false,
            reactions: true,
            issues: true,
        }
    }
    async fn changed_since(&self, _cursor: Option<&str>) -> HostResult<Changes> {
        self.changed_since_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.changed_since_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(Changes {
                prs: vec![],
                cursor: "0".into(),
                poll_after_ms: Some(60_000),
            }))
    }
    async fn viewer(&self) -> HostResult<Person> {
        self.viewer_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(sample_person("me")))
    }
    async fn search(&self, _section: &InboxSection) -> HostResult<Vec<PrSummary>> {
        self.search_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.search_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(vec![]))
    }
    async fn search_checked(
        &self,
        _repo: Option<&RepoRef>,
        section: &InboxSection,
    ) -> HostResult<theodore_ports::Searched> {
        let prs = self.search(section).await?;
        let complete = self
            .search_complete
            .load(std::sync::atomic::Ordering::SeqCst);
        Ok(theodore_ports::Searched { prs, complete })
    }
    async fn list_repos(&self) -> HostResult<Vec<theodore_domain::HostRepo>> {
        Ok(vec![])
    }
    async fn get_issue(&self, _repo: &RepoRef, _number: u64) -> HostResult<TrackedIssue> {
        self.get_issue_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(HostError::NotFound("no fixture queued".into())))
    }
    async fn open_issues(&self, _repo: &RepoRef) -> HostResult<Vec<TrackedIssue>> {
        self.open_issues_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(vec![]))
    }
    async fn get_pr(&self, pr: &PrRef, _etag: Option<&str>) -> HostResult<Fetched<PrDetail>> {
        self.get_pr_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.get_pr_refs.lock().unwrap().push(pr.clone());
        self.get_pr_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(HostError::NotFound("no fixture queued".into())))
    }
    async fn set_viewed(&self, _pr: &PrRef, path: &str, viewed: bool) -> HostResult<()> {
        self.set_viewed_calls
            .lock()
            .unwrap()
            .push((path.to_string(), viewed));
        self.set_viewed_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn submit_review(
        &self,
        _pr: &PrRef,
        review: &ReviewSubmission,
    ) -> HostResult<SubmittedReview> {
        self.submit_review_calls
            .lock()
            .unwrap()
            .push(review.clone());
        self.submit_review_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(SubmittedReview {
                review_id: "r1".into(),
                threads: vec![],
            }))
    }
    async fn find_marker(
        &self,
        _pr: &PrRef,
        marker: &str,
    ) -> HostResult<Option<theodore_domain::CommentId>> {
        if self.posted_markers.lock().unwrap().contains(marker) {
            return Ok(Some(theodore_domain::CommentId::new(format!(
                "posted-{marker}"
            ))));
        }
        self.find_marker_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(None))
    }
    async fn reply(
        &self,
        _pr: &PrRef,
        thread: &theodore_domain::ThreadId,
        body: &str,
    ) -> HostResult<theodore_domain::CommentId> {
        self.reply_calls
            .lock()
            .unwrap()
            .push((thread.clone(), body.to_string()));
        self.reply_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(theodore_domain::CommentId::new("c1")))
    }
    async fn resolve(
        &self,
        _pr: &PrRef,
        _thread: &theodore_domain::ThreadId,
        _resolved: bool,
    ) -> HostResult<()> {
        self.resolve_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn edit_comment(
        &self,
        _pr: &PrRef,
        _comment: &theodore_domain::CommentId,
        _body: &str,
    ) -> HostResult<()> {
        Ok(())
    }
    async fn delete_comment(
        &self,
        _pr: &PrRef,
        _comment: &theodore_domain::CommentId,
    ) -> HostResult<()> {
        Ok(())
    }
    async fn add_reaction(
        &self,
        _pr: &PrRef,
        _comment: &theodore_domain::CommentId,
        _emoji: &str,
    ) -> HostResult<()> {
        self.add_reaction_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn remove_reaction(
        &self,
        _pr: &PrRef,
        _comment: &theodore_domain::CommentId,
        _emoji: &str,
    ) -> HostResult<()> {
        self.remove_reaction_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn assignable_users(&self, _repo: &RepoRef) -> HostResult<Vec<Person>> {
        self.assignable_users_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(vec![]))
    }
    async fn request_reviewers(
        &self,
        _pr: &PrRef,
        users: &[String],
        teams: &[String],
    ) -> HostResult<()> {
        self.reviewer_calls
            .lock()
            .unwrap()
            .push((users.to_vec(), teams.to_vec()));
        self.request_reviewers_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn remove_reviewer(&self, _pr: &PrRef, user: &str) -> HostResult<()> {
        self.remove_reviewer_calls
            .lock()
            .unwrap()
            .push(user.to_string());
        self.remove_reviewer_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn mark_ready(&self, _pr: &PrRef) -> HostResult<()> {
        self.mark_ready_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn convert_to_draft(&self, _pr: &PrRef) -> HostResult<()> {
        self.convert_to_draft_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn merge_status(&self, _pr: &PrRef) -> HostResult<MergeStatus> {
        self.merge_status_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(HostError::NotFound("no fixture queued".into())))
    }
    async fn merge(
        &self,
        _pr: &PrRef,
        method: MergeMethod,
        title: Option<String>,
        body: Option<String>,
    ) -> HostResult<theodore_domain::Sha> {
        self.merge_calls
            .lock()
            .unwrap()
            .push((method, title.clone(), body.clone()));
        self.merge_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(theodore_domain::Sha::new("merged-sha")))
    }
    async fn enable_auto_merge(&self, _pr: &PrRef, _method: MergeMethod) -> HostResult<()> {
        self.enable_auto_merge_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn enqueue(&self, _pr: &PrRef) -> HostResult<()> {
        self.enqueue_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn update_branch(&self, _pr: &PrRef) -> HostResult<()> {
        self.update_branch_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn rerun_check(&self, _pr: &PrRef, check: &theodore_domain::Check) -> HostResult<()> {
        self.rerun_check_calls
            .lock()
            .unwrap()
            .push(check.id.clone());
        self.rerun_check_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(()))
    }
    async fn check_log(
        &self,
        _pr: &PrRef,
        check: &theodore_domain::Check,
    ) -> HostResult<Option<String>> {
        self.check_log_calls.lock().unwrap().push(check.id.clone());
        self.check_log_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(None))
    }
    async fn repo_info(&self, repo: &RepoRef) -> HostResult<HostRepo> {
        self.repo_info_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(HostError::Unsupported("repo_info")))
            .map(|r| HostRepo {
                repo: repo.clone(),
                ..r
            })
    }
}

// ── agents ────────────────────────────────────────────────────────────────

/// A `push_tagged` entry: matched against a request, then spent.
type RequestMatch = Box<dyn Fn(&AgentRequest) -> bool + Send>;
type TaggedScript = (RequestMatch, Vec<AgentEvent>);

#[derive(Default)]
pub struct FakeAgent {
    scripts: Mutex<VecDeque<Vec<AgentEvent>>>,
    /// Checked before `scripts`, in push order: a one-shot utility call
    /// (`space_naming`, `space_handoff` — always `stream_text: false`) a
    /// test wants to control without racing a turn's own queued script
    /// (`stream_text: true`, never matched here).
    tagged: Mutex<Vec<TaggedScript>>,
    /// Checked first: the next call whose request matches hangs until it
    /// is cancelled, whatever kind it is (a `space_ask` held open).
    hang_matching: Mutex<Vec<RequestMatch>>,
    hang_next: Mutex<bool>,
    /// The next one-shot utility call (`stream_text: false`) hangs likewise.
    hang_next_utility: Mutex<bool>,
    /// Every `stream_text: true` request `run()` was called with, in
    /// order (assertions on the prompt, mode, or agent a use case
    /// picked): a turn, a skill run, an ask — never a one-shot utility
    /// call, which would otherwise race these with a background task a
    /// test never asked about (`space_naming`, `space_handoff`).
    requests: Mutex<Vec<AgentRequest>>,
    /// The `stream_text: false` calls (`one_shot::run`), separately: a
    /// test that cares inspects these with `utility_requests`.
    utility_requests: Mutex<Vec<AgentRequest>>,
    /// `run_steerable` gives a steer handle (as Claude Code's runner does).
    hang_after_script: Mutex<bool>,
    steerable: std::sync::atomic::AtomicBool,
    /// The next `run_steerable` plays this instead and stays open.
    live_next: Mutex<Option<(Vec<AgentEvent>, Arc<FakeLive>)>>,
    /// Messages steered into runs, in order.
    steered: Arc<Mutex<Vec<String>>>,
    /// The next run waits for this before it plays its script (a dropped
    /// sender: it never does).
    paused: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    /// What `models` lists per agent (`set_models`); none by default.
    models:
        Mutex<std::collections::HashMap<theodore_domain::AgentId, Vec<theodore_ports::ModelInfo>>>,
    /// How many times `detect` ran.
    detects: std::sync::atomic::AtomicUsize,
    /// What `detect` says of each agent's sign-in (`set_signed_in`);
    /// unknown by default.
    signed_in: Mutex<std::collections::HashMap<theodore_domain::AgentId, Option<bool>>>,
    /// How many times `recheck_sign_in` ran.
    rechecks: std::sync::atomic::AtomicUsize,
    /// What each extra account's sign-in says (`set_account_signed_in`),
    /// by `(agent, account id)`; unknown by default.
    account_signed_in:
        Mutex<std::collections::HashMap<(theodore_domain::AgentId, String), Option<bool>>>,
    /// What `carry_session` answers (`set_carry`); `false` by default.
    carry: std::sync::atomic::AtomicBool,
    /// Every `carry_session` call: `(session, from account, to account)`.
    carried: Mutex<Vec<(String, String, String)>>,
}

/// What an untagged, unscripted call gets: one plain, successful turn.
fn default_done() -> Vec<AgentEvent> {
    vec![AgentEvent::Done {
        final_text: "ok".into(),
        usage: theodore_domain::Usage::default(),
    }]
}

impl FakeAgent {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
    pub fn push_script(&self, events: Vec<AgentEvent>) {
        self.scripts.lock().unwrap().push_back(events);
    }
    /// What `models(agent)` lists from now on.
    pub fn set_models(
        &self,
        agent: theodore_domain::AgentId,
        list: Vec<theodore_ports::ModelInfo>,
    ) {
        self.models.lock().unwrap().insert(agent, list);
    }
    /// What `detect` (and `known_sign_in`) says of `agent`'s sign-in.
    pub fn set_signed_in(&self, agent: theodore_domain::AgentId, signed_in: Option<bool>) {
        self.signed_in.lock().unwrap().insert(agent, signed_in);
    }
    /// What an extra account's sign-in says from now on.
    pub fn set_account_signed_in(
        &self,
        agent: theodore_domain::AgentId,
        account: &str,
        signed_in: Option<bool>,
    ) {
        self.account_signed_in
            .lock()
            .unwrap()
            .insert((agent, account.to_string()), signed_in);
    }
    /// Whether `carry_session` succeeds from now on.
    pub fn set_carry(&self, ok: bool) {
        self.carry.store(ok, std::sync::atomic::Ordering::SeqCst);
    }
    /// Every `carry_session` call so far: `(session, from, to)`.
    pub fn carried(&self) -> Vec<(String, String, String)> {
        self.carried.lock().unwrap().clone()
    }
    /// How many times `recheck_sign_in` ran.
    pub fn rechecks(&self) -> usize {
        self.rechecks.load(std::sync::atomic::Ordering::SeqCst)
    }
    /// How many times `detect` ran.
    pub fn detects(&self) -> usize {
        self.detects.load(std::sync::atomic::Ordering::SeqCst)
    }
    /// The next call whose request matches `matches` gets `events`
    /// instead of the next one off the FIFO queue (or the default "ok"),
    /// regardless of when it actually runs.
    pub fn push_tagged(
        &self,
        matches: impl Fn(&AgentRequest) -> bool + Send + 'static,
        events: Vec<AgentEvent>,
    ) {
        self.tagged
            .lock()
            .unwrap()
            .push((Box::new(matches), events));
    }
    /// The next call whose request matches `matches` never emits anything
    /// and only closes once cancelled.
    pub fn hang_matching(&self, matches: impl Fn(&AgentRequest) -> bool + Send + 'static) {
        self.hang_matching.lock().unwrap().push(Box::new(matches));
    }
    /// The next turn / skill / ask `run()` (`stream_text: true`) never
    /// emits anything and only closes once cancelled, as a real agent's
    /// events do when its process is gone.
    pub fn hang_next_run(&self) {
        *self.hang_next.lock().unwrap() = true;
    }
    /// The next one-shot utility call hangs until it is cancelled.
    pub fn hang_next_utility(&self) {
        *self.hang_next_utility.lock().unwrap() = true;
    }
    /// The next turn sends `events`, then hangs: an agent cut off mid-reply.
    pub fn push_script_then_hang(&self, events: Vec<AgentEvent>) {
        *self.hang_after_script.lock().unwrap() = true;
        self.push_script(events);
    }
    pub fn requests(&self) -> Vec<AgentRequest> {
        self.requests.lock().unwrap().clone()
    }
    pub fn last_request(&self) -> Option<AgentRequest> {
        self.requests.lock().unwrap().last().cloned()
    }
    /// The one-shot utility calls (`stream_text: false`), in order.
    pub fn utility_requests(&self) -> Vec<AgentRequest> {
        self.utility_requests.lock().unwrap().clone()
    }
    pub fn last_utility_request(&self) -> Option<AgentRequest> {
        self.utility_requests.lock().unwrap().last().cloned()
    }
    /// The next turn plays its script only once the returned sender fires:
    /// a turn that is "running" for as long as a test needs. Utility
    /// one-shots don't take it.
    pub fn pause_next_run(&self) -> tokio::sync::oneshot::Sender<()> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        *self.paused.lock().unwrap() = Some(rx);
        tx
    }
    /// The next `run_steerable` (a space turn) is a process kept open past
    /// `script`, driven by the returned handle: steering stays on for it.
    pub fn push_live_run(&self, script: Vec<AgentEvent>) -> Arc<FakeLive> {
        self.take_steering();
        let live = Arc::new(FakeLive::default());
        *self.live_next.lock().unwrap() = Some((script, live.clone()));
        live
    }

    /// Runs take steered messages from now on ("Send now").
    pub fn take_steering(&self) {
        self.steerable
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    pub fn steered(&self) -> Vec<String> {
        self.steered.lock().unwrap().clone()
    }
}

#[async_trait]
impl AgentPort for FakeAgent {
    async fn detect(&self) -> Vec<AgentInfo> {
        self.detects
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        theodore_domain::AgentId::ALL
            .into_iter()
            .map(|id| AgentInfo {
                id,
                path: None,
                version: None,
                installed: true,
                signed_in: self.known_sign_in(id),
            })
            .collect()
    }
    async fn recheck_sign_in(&self) {
        self.rechecks
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn known_sign_in(&self, agent: theodore_domain::AgentId) -> Option<bool> {
        self.signed_in
            .lock()
            .unwrap()
            .get(&agent)
            .copied()
            .flatten()
    }
    async fn account_sign_in(
        &self,
        agent: theodore_domain::AgentId,
        account: &theodore_ports::AgentAccountRef,
        _recheck: bool,
    ) -> Option<bool> {
        self.known_account_sign_in(agent, account)
    }
    fn known_account_sign_in(
        &self,
        agent: theodore_domain::AgentId,
        account: &theodore_ports::AgentAccountRef,
    ) -> Option<bool> {
        if account.is_default() {
            return self.known_sign_in(agent);
        }
        self.account_signed_in
            .lock()
            .unwrap()
            .get(&(agent, account.id.clone()))
            .copied()
            .flatten()
    }
    async fn carry_session(
        &self,
        _agent: theodore_domain::AgentId,
        session: &str,
        _cwd: &std::path::Path,
        from: &theodore_ports::AgentAccountRef,
        to: &theodore_ports::AgentAccountRef,
    ) -> bool {
        self.carried
            .lock()
            .unwrap()
            .push((session.to_string(), from.id.clone(), to.id.clone()));
        self.carry.load(std::sync::atomic::Ordering::SeqCst)
    }
    async fn run(&self, req: AgentRequest) -> Result<AgentRun, AgentError> {
        let stream_text = req.stream_text;
        let held = {
            let mut held = self.hang_matching.lock().unwrap();
            held.iter()
                .position(|matches| matches(&req))
                .map(|i| held.remove(i))
                .is_some()
        };
        let tagged = if held {
            None
        } else {
            let mut tagged = self.tagged.lock().unwrap();
            tagged
                .iter()
                .position(|(matches, _)| matches(&req))
                .map(|i| tagged.remove(i).1)
        };
        if stream_text {
            self.requests.lock().unwrap().push(req);
        } else {
            self.utility_requests.lock().unwrap().push(req);
        }
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        // Only a turn / skill / ask hangs: a background one-shot call
        // (naming, handoff) must not take the hang meant for it.
        let hang = if held {
            true
        } else if stream_text {
            std::mem::take(&mut *self.hang_next.lock().unwrap())
        } else {
            std::mem::take(&mut *self.hang_next_utility.lock().unwrap())
        };
        let cancel = CancellationToken::new();
        let cancelled = cancel.clone();
        if hang {
            tokio::spawn(async move {
                let _keep = tx;
                cancelled.cancelled().await;
            });
        } else {
            let events = tagged.unwrap_or_else(|| {
                if stream_text {
                    self.scripts
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or_else(default_done)
                } else {
                    // A one-shot utility call: never steals a turn's
                    // queued script (see `tagged` above).
                    default_done()
                }
            });
            // Like the hang: only a turn waits, never a background call.
            let paused = stream_text
                .then(|| self.paused.lock().unwrap().take())
                .flatten();
            let hang_after =
                stream_text && std::mem::take(&mut *self.hang_after_script.lock().unwrap());
            tokio::spawn(async move {
                if let Some(go) = paused {
                    tokio::select! {
                        // Stopped before it played: as if its process died.
                        _ = cancelled.cancelled() => return,
                        released = go => {
                            if released.is_err() {
                                // Never released: hang like `hang_next_run`.
                                let _keep = tx;
                                cancelled.cancelled().await;
                                return;
                            }
                        }
                    }
                }
                for e in events {
                    if tx.send(e).await.is_err() {
                        break;
                    }
                }
                if hang_after {
                    let _keep = tx;
                    cancelled.cancelled().await;
                }
            });
        }
        Ok(AgentRun { events: rx, cancel })
    }
    async fn run_steerable(
        &self,
        req: AgentRequest,
    ) -> Result<(AgentRun, Option<theodore_ports::Steer>), AgentError> {
        if let Some((script, live)) = self.live_next.lock().unwrap().take() {
            self.requests.lock().unwrap().push(req);
            return Ok(live.start(script));
        }
        let run = self.run(req).await?;
        if !self.steerable.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok((run, None));
        }
        let (steer, mut messages) = theodore_ports::Steer::channel();
        let steered = self.steered.clone();
        tokio::spawn(async move {
            while let Some(m) = messages.recv().await {
                match m {
                    theodore_ports::SteerMessage::Text { text, delivered } => {
                        steered.lock().unwrap().push(text);
                        let _ = delivered.send(());
                    }
                    theodore_ports::SteerMessage::Control { reply, .. } => {
                        let _ = reply.send(Ok(()));
                    }
                }
            }
        });
        Ok((run, Some(steer)))
    }

    async fn models(&self, agent: theodore_domain::AgentId) -> Vec<theodore_ports::ModelInfo> {
        self.models
            .lock()
            .unwrap()
            .get(&agent)
            .cloned()
            .unwrap_or_default()
    }
}

/// A fake CLI process that stays open past its script, for a test to drive
/// (`FakeAgent::push_live_run`): what it was sent, and more events on demand.
#[derive(Default)]
pub struct FakeLive {
    events: Mutex<Option<tokio::sync::mpsc::Sender<AgentEvent>>>,
    steered: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
    interrupts: std::sync::atomic::AtomicUsize,
    /// Played when `interrupt` comes in.
    on_interrupt: Mutex<Vec<AgentEvent>>,
    /// The answer to the next `stop_task`, when set.
    refuse_stop: Mutex<Option<String>>,
    killed: tokio_util::sync::CancellationToken,
    /// Sent before the next message is taken, one by one, as the real
    /// runner does: it takes a message only between two sends.
    backlog: Mutex<Vec<AgentEvent>>,
    /// The next message is never taken (a CLI not reading its stdin).
    hold_next: std::sync::atomic::AtomicBool,
    held: Mutex<Vec<tokio::sync::oneshot::Sender<()>>>,
}

impl FakeLive {
    fn start(
        self: &Arc<Self>,
        script: Vec<AgentEvent>,
    ) -> (AgentRun, Option<theodore_ports::Steer>) {
        let (tx, rx) = tokio::sync::mpsc::channel(256);
        for event in script {
            let _ = tx.try_send(event);
        }
        *self.events.lock().unwrap() = Some(tx);
        let (steer, mut messages) = theodore_ports::Steer::channel();
        let me = self.clone();
        tokio::spawn(async move {
            while let Some(m) = messages.recv().await {
                match m {
                    theodore_ports::SteerMessage::Text { text, delivered } => {
                        let backlog = std::mem::take(&mut *me.backlog.lock().unwrap());
                        for e in backlog {
                            me.emit(e).await;
                        }
                        if me
                            .hold_next
                            .swap(false, std::sync::atomic::Ordering::SeqCst)
                        {
                            me.held.lock().unwrap().push(delivered);
                            continue;
                        }
                        me.steered.lock().unwrap().push(text);
                        let _ = delivered.send(());
                    }
                    theodore_ports::SteerMessage::Control { request, reply } => match request {
                        theodore_ports::ControlRequest::StopTask { task_id } => {
                            me.stopped.lock().unwrap().push(task_id);
                            let answer = me.refuse_stop.lock().unwrap().take();
                            let _ = reply.send(answer.map_or(Ok(()), Err));
                        }
                        theodore_ports::ControlRequest::Interrupt => {
                            me.interrupts
                                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            let _ = reply.send(Ok(()));
                            let events = std::mem::take(&mut *me.on_interrupt.lock().unwrap());
                            for e in events {
                                me.emit(e).await;
                            }
                        }
                    },
                }
            }
        });
        let cancel = tokio_util::sync::CancellationToken::new();
        let me = self.clone();
        let cancelled = cancel.clone();
        tokio::spawn(async move {
            cancelled.cancelled().await;
            me.close();
            me.killed.cancel();
        });
        (AgentRun { events: rx, cancel }, Some(steer))
    }

    /// One more line of the stream.
    pub async fn emit(&self, event: AgentEvent) {
        let tx = self.events.lock().unwrap().clone();
        if let Some(tx) = tx {
            let _ = tx.send(event).await;
        }
    }

    /// The process exited (its events end).
    pub fn close(&self) {
        self.events.lock().unwrap().take();
    }

    /// Sent before the next message is taken, blocking on a full channel
    /// as the real runner does (a background subagent streaming meanwhile).
    pub fn backlog_before_next_message(&self, events: Vec<AgentEvent>) {
        *self.backlog.lock().unwrap() = events;
    }

    /// The next message is never taken: its sender waits for good.
    pub fn hold_next_message(&self) {
        self.hold_next
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Played when the turn is stopped with `interrupt`.
    pub fn on_interrupt(&self, events: Vec<AgentEvent>) {
        *self.on_interrupt.lock().unwrap() = events;
    }

    pub fn refuse_next_stop(&self, why: &str) {
        *self.refuse_stop.lock().unwrap() = Some(why.to_string());
    }

    pub fn steered(&self) -> Vec<String> {
        self.steered.lock().unwrap().clone()
    }

    pub fn stopped_tasks(&self) -> Vec<String> {
        self.stopped.lock().unwrap().clone()
    }

    pub fn interrupts(&self) -> usize {
        self.interrupts.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn was_killed(&self) -> bool {
        self.killed.is_cancelled()
    }

    pub fn is_open(&self) -> bool {
        self.events.lock().unwrap().is_some()
    }
}

// ── updater ───────────────────────────────────────────────────────────────

/// The shell's updater, scripted: its state, and what `update` answers.
pub struct FakeUpdater {
    state: Mutex<theodore_ports::UpdaterState>,
    /// What `update` answers; `None` answers from `state` the way the real
    /// one would (ready → restarting, available → downloading, else up to
    /// date).
    answer: Mutex<Option<theodore_ports::UpdateStart>>,
    updates: std::sync::atomic::AtomicUsize,
}

impl Default for FakeUpdater {
    fn default() -> Self {
        Self {
            state: Mutex::new(theodore_ports::UpdaterState::UpToDate),
            answer: Mutex::new(None),
            updates: std::sync::atomic::AtomicUsize::new(0),
        }
    }
}

impl FakeUpdater {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
    pub fn set_state(&self, state: theodore_ports::UpdaterState) {
        *self.state.lock().unwrap() = state;
    }
    pub fn answer_update(&self, start: theodore_ports::UpdateStart) {
        *self.answer.lock().unwrap() = Some(start);
    }
    /// How many times `update` was called.
    pub fn updates(&self) -> usize {
        self.updates.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[async_trait]
impl theodore_ports::UpdaterPort for FakeUpdater {
    async fn version(&self) -> theodore_ports::TheodoreVersion {
        theodore_ports::TheodoreVersion {
            version: "0.1.0".into(),
            channel: "stable".into(),
            commit: "abc1234".into(),
            build_env: "production".into(),
            updater: self.state.lock().unwrap().clone(),
        }
    }

    async fn update(&self) -> theodore_ports::UpdateStart {
        use theodore_ports::{UpdateStart, UpdaterState};
        self.updates
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Some(a) = self.answer.lock().unwrap().clone() {
            return a;
        }
        match self.state.lock().unwrap().clone() {
            UpdaterState::Ready { version } => UpdateStart::Restarting { version },
            UpdaterState::Available { version } | UpdaterState::Downloading { version, .. } => {
                UpdateStart::Downloading { version }
            }
            UpdaterState::Unavailable { reason } => UpdateStart::Unavailable { reason },
            UpdaterState::Unknown | UpdaterState::UpToDate => UpdateStart::UpToDate,
        }
    }
}

// ── grouper ───────────────────────────────────────────────────────────────

pub struct FakeGrouper {
    grouping: Mutex<Grouping>,
    last_agent: Mutex<Option<AgentId>>,
    last_user_mcp: Mutex<Option<bool>>,
    last_ctx: Mutex<Option<theodore_domain::grouping::RepoContext>>,
    /// How long `group` takes, so a test can act while it runs.
    delay_ms: std::sync::atomic::AtomicU64,
    calls: std::sync::atomic::AtomicUsize,
    /// Published through `on_partial`, in order, before `group` returns.
    partials: Mutex<Vec<Grouping>>,
    /// `group` (after publishing its partials) or `regroup` fails with
    /// this when set.
    fail: Mutex<Option<String>>,
    /// While set (`hold`), each call waits for a permit (`release`) before
    /// it returns: a test acts while a run is in flight, deterministically.
    gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    /// Each call's revision head, and whether it was a `regroup`, in order.
    runs: Mutex<Vec<(Sha, bool)>>,
    /// Calls in flight now, and the most ever in flight at once.
    active: std::sync::atomic::AtomicUsize,
    max_active: std::sync::atomic::AtomicUsize,
}

/// Counts a `FakeGrouper` call in flight until dropped.
struct ActiveRun<'a>(&'a FakeGrouper);

impl<'a> ActiveRun<'a> {
    fn start(g: &'a FakeGrouper, rev: &Revision, regroup: bool) -> Self {
        use std::sync::atomic::Ordering::SeqCst;
        g.calls.fetch_add(1, SeqCst);
        g.runs.lock().unwrap().push((rev.head.clone(), regroup));
        let now = g.active.fetch_add(1, SeqCst) + 1;
        g.max_active.fetch_max(now, SeqCst);
        Self(g)
    }
}

impl Drop for ActiveRun<'_> {
    fn drop(&mut self) {
        self.0
            .active
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

impl FakeGrouper {
    pub fn new(grouping: Grouping) -> Arc<Self> {
        Arc::new(Self {
            grouping: Mutex::new(grouping),
            last_agent: Mutex::new(None),
            last_user_mcp: Mutex::new(None),
            last_ctx: Mutex::new(None),
            delay_ms: std::sync::atomic::AtomicU64::new(0),
            calls: std::sync::atomic::AtomicUsize::new(0),
            partials: Mutex::new(Vec::new()),
            fail: Mutex::new(None),
            gate: Mutex::new(None),
            runs: Mutex::new(Vec::new()),
            active: std::sync::atomic::AtomicUsize::new(0),
            max_active: std::sync::atomic::AtomicUsize::new(0),
        })
    }
    /// From now on each `group`/`regroup` call waits for a `release`.
    pub fn hold(&self) {
        *self.gate.lock().unwrap() = Some(Arc::new(tokio::sync::Semaphore::new(0)));
    }
    /// Lets one held call (the current one, or the next) return.
    pub fn release(&self) {
        if let Some(gate) = &*self.gate.lock().unwrap() {
            gate.add_permits(1);
        }
    }
    /// Each call's revision head and whether it was a `regroup`, in order.
    pub fn runs(&self) -> Vec<(Sha, bool)> {
        self.runs.lock().unwrap().clone()
    }
    /// How many calls were ever in flight at once.
    pub fn max_active(&self) -> usize {
        self.max_active.load(std::sync::atomic::Ordering::SeqCst)
    }
    async fn wait_gate(&self) {
        let gate = self.gate.lock().unwrap().clone();
        if let Some(gate) = gate {
            gate.acquire().await.expect("gate open").forget();
        }
    }
    /// The configured grouping, as a grouping of `rev` (a real grouper's
    /// result is always of the revision it was given).
    fn result_for(&self, rev: &Revision) -> Grouping {
        Grouping {
            rev: rev.head.clone(),
            ..self.grouping.lock().unwrap().clone()
        }
    }
    /// Provisional groupings the next `group` call publishes before it
    /// returns (streamed grouping), `delay_ms` apart.
    pub fn set_partials(&self, partials: Vec<Grouping>) {
        *self.partials.lock().unwrap() = partials;
    }
    /// Makes the next `group` call fail with `message` once its partials
    /// are out.
    pub fn fail_next(&self, message: &str) {
        *self.fail.lock().unwrap() = Some(message.to_string());
    }
    /// How many `group`/`regroup` calls were made.
    pub fn calls(&self) -> usize {
        self.calls.load(std::sync::atomic::Ordering::SeqCst)
    }
    pub fn set_delay_ms(&self, ms: u64) {
        self.delay_ms.store(ms, std::sync::atomic::Ordering::SeqCst);
    }
    pub fn set(&self, grouping: Grouping) {
        *self.grouping.lock().unwrap() = grouping;
    }
    /// The `agent` the last `group`/`regroup` call was made with (plan
    /// §8.5: `agents.grouping` must reach the grouper).
    pub fn last_agent(&self) -> Option<AgentId> {
        *self.last_agent.lock().unwrap()
    }
    /// The `agents.user_mcp` the last `group`/`regroup` call was made with.
    pub fn last_user_mcp(&self) -> Option<bool> {
        *self.last_user_mcp.lock().unwrap()
    }
    /// The repository context the last `group`/`regroup` call received.
    pub fn last_ctx(&self) -> Option<theodore_domain::grouping::RepoContext> {
        self.last_ctx.lock().unwrap().clone()
    }
}

#[async_trait]
impl Grouper for FakeGrouper {
    async fn group(
        &self,
        rev: &Revision,
        _pr: &PrDetail,
        ctx: &theodore_domain::grouping::RepoContext,
        _worktree: &Path,
        agent: crate::deps::GroupingAgent,
        on_partial: crate::deps::OnPartial<'_>,
    ) -> Result<Grouping, GrouperError> {
        let _active = ActiveRun::start(self, rev, false);
        *self.last_agent.lock().unwrap() = Some(agent.id);
        *self.last_user_mcp.lock().unwrap() = Some(agent.user_mcp);
        *self.last_ctx.lock().unwrap() = Some(ctx.clone());
        let delay = self.delay_ms.load(std::sync::atomic::Ordering::SeqCst);
        let partials = std::mem::take(&mut *self.partials.lock().unwrap());
        for p in partials {
            on_partial(p);
            if delay > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            }
        }
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        self.wait_gate().await;
        if let Some(message) = self.fail.lock().unwrap().take() {
            return Err(GrouperError::Agent(message));
        }
        Ok(self.result_for(rev))
    }
    async fn regroup(
        &self,
        prev: &Grouping,
        rev: &Revision,
        _pr: &PrDetail,
        ctx: &theodore_domain::grouping::RepoContext,
        _worktree: &Path,
        agent: crate::deps::GroupingAgent,
        on_partial: crate::deps::OnPartial<'_>,
    ) -> Result<Grouping, GrouperError> {
        let _ = prev;
        let _active = ActiveRun::start(self, rev, true);
        *self.last_agent.lock().unwrap() = Some(agent.id);
        *self.last_user_mcp.lock().unwrap() = Some(agent.user_mcp);
        *self.last_ctx.lock().unwrap() = Some(ctx.clone());
        let partials = std::mem::take(&mut *self.partials.lock().unwrap());
        for p in partials {
            on_partial(p);
        }
        self.wait_gate().await;
        if let Some(message) = self.fail.lock().unwrap().take() {
            return Err(GrouperError::Agent(message));
        }
        Ok(self.result_for(rev))
    }
}

// ── worktree lease ───────────────────────────────────────────────────────

/// Records every `acquire` call (and whether it's still held) so a test can
/// assert a run held its PR's lease for the run's duration, not just at the
/// start.
#[derive(Default)]
pub struct FakeWorktreeLease {
    acquired: Mutex<Vec<PrRef>>,
    held: Arc<Mutex<HashMap<PrRef, u32>>>,
}

struct FakeLeaseGuard {
    held: Arc<Mutex<HashMap<PrRef, u32>>>,
    pr: PrRef,
}

impl Drop for FakeLeaseGuard {
    fn drop(&mut self) {
        let mut held = self.held.lock().unwrap();
        if let Some(n) = held.get_mut(&self.pr) {
            *n -= 1;
            if *n == 0 {
                held.remove(&self.pr);
            }
        }
    }
}

impl FakeWorktreeLease {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Every PR `acquire` was called with, in order.
    pub fn acquired(&self) -> Vec<PrRef> {
        self.acquired.lock().unwrap().clone()
    }

    /// Whether `pr` has at least one outstanding (not yet dropped) guard.
    pub fn is_held(&self, pr: &PrRef) -> bool {
        self.held.lock().unwrap().contains_key(pr)
    }
}

impl theodore_ports::WorktreeLease for FakeWorktreeLease {
    fn acquire(&self, pr: PrRef) -> Box<dyn std::any::Any + Send> {
        self.acquired.lock().unwrap().push(pr.clone());
        *self.held.lock().unwrap().entry(pr.clone()).or_insert(0) += 1;
        Box::new(FakeLeaseGuard {
            held: self.held.clone(),
            pr,
        })
    }
}

// ── token status ────────────────────────────────────────────────────────

pub struct FakeTokenStatus {
    source: Mutex<TokenSource>,
    invalidations: Mutex<u32>,
}

impl FakeTokenStatus {
    pub fn new(source: TokenSource) -> Arc<Self> {
        Arc::new(Self {
            source: Mutex::new(source),
            invalidations: Mutex::new(0),
        })
    }
    pub fn set(&self, source: TokenSource) {
        *self.source.lock().unwrap() = source;
    }
    pub fn invalidations(&self) -> u32 {
        *self.invalidations.lock().unwrap()
    }
}

impl TokenStatus for FakeTokenStatus {
    fn source(&self) -> TokenSource {
        self.source.lock().unwrap().clone()
    }
    fn invalidate(&self) {
        *self.invalidations.lock().unwrap() += 1;
    }
}

// ── device login ────────────────────────────────────────────────────────

/// Controllable fake for GitHub's device flow (plan "login"): a canned
/// `start` response, a queue of `poll` outcomes (defaulting to `Pending`
/// once drained), and an optional one-shot failure for either call.
pub struct FakeDeviceLogin {
    start: Mutex<DeviceCodeStart>,
    polls: Mutex<VecDeque<DevicePoll>>,
    fail_next: Mutex<bool>,
    calls: Mutex<Vec<&'static str>>,
}

impl FakeDeviceLogin {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            start: Mutex::new(DeviceCodeStart {
                device_code: "dc-1".into(),
                user_code: "ABCD-1234".into(),
                verification_uri: "https://github.com/login/device".into(),
                expires_in: 900,
                interval: 5,
            }),
            polls: Mutex::new(VecDeque::new()),
            fail_next: Mutex::new(false),
            calls: Mutex::new(Vec::new()),
        })
    }

    pub fn set_start(&self, start: DeviceCodeStart) {
        *self.start.lock().unwrap() = start;
    }

    pub fn push_poll(&self, outcome: DevicePoll) {
        self.polls.lock().unwrap().push_back(outcome);
    }

    pub fn fail_next_call(&self) {
        *self.fail_next.lock().unwrap() = true;
    }

    pub fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait]
impl DeviceLoginPort for FakeDeviceLogin {
    async fn start(&self, _client_id: &str, _scope: &str) -> HostResult<DeviceCodeStart> {
        self.calls.lock().unwrap().push("start");
        if std::mem::take(&mut *self.fail_next.lock().unwrap()) {
            return Err(HostError::Network("fake device login failure".into()));
        }
        Ok(self.start.lock().unwrap().clone())
    }

    async fn poll(
        &self,
        _client_id: &str,
        _device_code: &str,
        _current_interval: u32,
    ) -> HostResult<DevicePoll> {
        self.calls.lock().unwrap().push("poll");
        if std::mem::take(&mut *self.fail_next.lock().unwrap()) {
            return Err(HostError::Network("fake device login failure".into()));
        }
        Ok(self
            .polls
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(DevicePoll::Pending))
    }
}

// ── account ───────────────────────────────────────────────────────────────

/// A scripted `AccountPort`: queued results for exchange/refresh/device
/// polls, and a channel standing in for the loopback redirect.
pub struct FakeAccount {
    enabled: Mutex<bool>,
    exchanges: Mutex<VecDeque<AccountResult<AccountSession>>>,
    refreshes: Mutex<VecDeque<AccountResult<AccountSession>>>,
    org_selections: Mutex<VecDeque<AccountResult<AccountSession>>>,
    device_polls: Mutex<VecDeque<AccountResult<DeviceSignInPoll>>>,
    ensures: Mutex<VecDeque<AccountResult<String>>>,
    org_lists: Mutex<VecDeque<AccountResult<Vec<AccountOrganization>>>>,
    /// `organizations_always`: what every `organizations` call gets once
    /// the queue is empty.
    org_list_standing: Mutex<Option<AccountResult<Vec<AccountOrganization>>>>,
    /// `push_delete`: the cloud's answers to `delete_account` (default `Ok`).
    deletes: Mutex<VecDeque<AccountResult<()>>>,
    /// `push_plan`: the cloud's answers to `plan` (default `Ok(None)`).
    plans: Mutex<VecDeque<AccountResult<Option<theodore_ports::AccountPlan>>>>,
    /// `push_portal`: the cloud's answers to `billing_portal` (default:
    /// a network error).
    portals: Mutex<VecDeque<AccountResult<String>>>,
    callbacks: Mutex<Option<tokio::sync::mpsc::Sender<IncomingCallback>>>,
    calls: Mutex<Vec<String>>,
    /// `hold`: the next call starting with the prefix waits for a release.
    holds: Mutex<Vec<(String, tokio::sync::oneshot::Receiver<()>)>>,
    /// The cloud's vault: `(agent, kind, value, updated_ms)` per agent.
    vault: Mutex<Vec<(String, String, String, u64)>>,
    /// `push_vault_error`: the next vault call's answer.
    vault_errors: Mutex<VecDeque<AccountError>>,
}

pub const FAKE_ACCOUNT_STATE: &str = "state-1";

struct FakeCallbacks(tokio::sync::mpsc::Receiver<IncomingCallback>);

#[async_trait]
impl CallbackListener for FakeCallbacks {
    async fn next(&mut self) -> AccountResult<IncomingCallback> {
        self.0
            .recv()
            .await
            .ok_or_else(|| AccountError::Protocol("closed".into()))
    }
}

pub fn sample_account_session(refresh: &str, expires_at: Millis) -> AccountSession {
    AccountSession {
        user: AccountProfile {
            id: "user_01".into(),
            email: "ada@example.com".into(),
            first_name: Some("Ada".into()),
            last_name: Some("Lovelace".into()),
            avatar_url: Some("https://img.example/ada.png".into()),
        },
        access_token: format!("at-{refresh}"),
        refresh_token: refresh.into(),
        expires_at,
        session_id: Some("session_01".into()),
        organization_id: None,
        role: None,
        permissions: Vec::new(),
    }
}

impl FakeAccount {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            enabled: Mutex::new(true),
            exchanges: Mutex::new(VecDeque::new()),
            refreshes: Mutex::new(VecDeque::new()),
            org_selections: Mutex::new(VecDeque::new()),
            device_polls: Mutex::new(VecDeque::new()),
            ensures: Mutex::new(VecDeque::new()),
            org_lists: Mutex::new(VecDeque::new()),
            org_list_standing: Mutex::new(None),
            deletes: Mutex::new(VecDeque::new()),
            plans: Mutex::new(VecDeque::new()),
            portals: Mutex::new(VecDeque::new()),
            callbacks: Mutex::new(None),
            calls: Mutex::new(Vec::new()),
            holds: Mutex::new(Vec::new()),
            vault: Mutex::new(Vec::new()),
            vault_errors: Mutex::new(VecDeque::new()),
        })
    }

    /// The value the fake vault holds for `agent` (what the app sent).
    pub fn vault_value(&self, agent: &str) -> Option<String> {
        self.vault
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.0 == agent)
            .map(|e| e.2.clone())
    }

    /// The next vault call (secrets or GitHub) fails with `e`.
    pub fn push_vault_error(&self, e: AccountError) {
        self.vault_errors.lock().unwrap().push_back(e);
    }

    fn vault_error(&self) -> AccountResult<()> {
        match self.vault_errors.lock().unwrap().pop_front() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    /// The cloud's `ensure_personal_organization` answer (default: a
    /// network error).
    pub fn push_ensure(&self, r: AccountResult<String>) {
        self.ensures.lock().unwrap().push_back(r);
    }

    /// The cloud's answer to the next `organizations` call, one per push
    /// (default: a network error). The org step after a sign-in or at
    /// start lists too, in the background, so a test that calls
    /// `account_organizations` itself can't tell which call takes a pushed
    /// answer: it uses `organizations_always` instead.
    pub fn push_organizations(&self, r: AccountResult<Vec<AccountOrganization>>) {
        self.org_lists.lock().unwrap().push_back(r);
    }

    /// The cloud's `organizations` answer for every call once the pushed
    /// ones are used up: the same list however many times, and in whatever
    /// order, the app and the test ask.
    pub fn organizations_always(&self, r: AccountResult<Vec<AccountOrganization>>) {
        *self.org_list_standing.lock().unwrap() = Some(r);
    }

    /// The cloud's answer to the next `delete_account` (default: `Ok`).
    pub fn push_delete(&self, r: AccountResult<()>) {
        self.deletes.lock().unwrap().push_back(r);
    }

    /// The cloud's answer to the next `plan` (default: `Ok(None)`).
    pub fn push_plan(&self, r: AccountResult<Option<theodore_ports::AccountPlan>>) {
        self.plans.lock().unwrap().push_back(r);
    }

    /// The cloud's answer to the next `billing_portal` (default: a network
    /// error).
    pub fn push_portal(&self, r: AccountResult<String>) {
        self.portals.lock().unwrap().push_back(r);
    }

    /// The next call recorded as starting with `prefix` (e.g.
    /// `"refresh:rt_1:org_p"`) is recorded, then waits until the returned
    /// sender fires or is dropped: lets a test act mid-call.
    pub fn hold(&self, prefix: &str) -> tokio::sync::oneshot::Sender<()> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.holds.lock().unwrap().push((prefix.to_string(), rx));
        tx
    }

    async fn wait_if_held(&self, call: &str) {
        let held = {
            let mut holds = self.holds.lock().unwrap();
            holds
                .iter()
                .position(|(p, _)| call.starts_with(p.as_str()))
                .map(|i| holds.remove(i).1)
        };
        if let Some(rx) = held {
            let _ = rx.await;
        }
    }

    pub fn set_enabled(&self, on: bool) {
        *self.enabled.lock().unwrap() = on;
    }

    pub fn push_exchange(&self, r: AccountResult<AccountSession>) {
        self.exchanges.lock().unwrap().push_back(r);
    }

    pub fn push_refresh(&self, r: AccountResult<AccountSession>) {
        self.refreshes.lock().unwrap().push_back(r);
    }

    pub fn push_org_selection(&self, r: AccountResult<AccountSession>) {
        self.org_selections.lock().unwrap().push_back(r);
    }

    pub fn push_device_poll(&self, r: AccountResult<DeviceSignInPoll>) {
        self.device_polls.lock().unwrap().push_back(r);
    }

    /// The browser landing on the loopback redirect with `params`; resolves
    /// to the page the app picked for the tab.
    pub async fn callback(
        &self,
        params: CallbackParams,
    ) -> tokio::sync::oneshot::Receiver<CallbackPage> {
        let tx = self
            .callbacks
            .lock()
            .unwrap()
            .clone()
            .expect("no browser sign-in started");
        let (reply, rx) = tokio::sync::oneshot::channel();
        tx.send(IncomingCallback { params, reply })
            .await
            .expect("listener dropped");
        rx
    }

    /// Whether the last browser sign-in's loopback listener is still alive
    /// (`false` when none was bound: an app URL scheme redirect).
    pub fn listening(&self) -> bool {
        self.callbacks
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|tx| !tx.is_closed())
    }

    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn call(&self, c: impl Into<String>) {
        self.calls.lock().unwrap().push(c.into());
    }
}

#[async_trait]
impl AccountPort for FakeAccount {
    fn enabled(&self) -> bool {
        *self.enabled.lock().unwrap()
    }

    async fn start_browser(
        &self,
        cfg: &AccountConfig,
        login_hint: Option<&str>,
    ) -> AccountResult<BrowserSignIn> {
        self.call(format!("start_browser:{}", login_hint.unwrap_or("")));
        // Like the real adapter: a listener only for a loopback redirect.
        let callbacks: Option<Box<dyn CallbackListener>> =
            if theodore_ports::is_loopback_redirect(&cfg.redirect_uri) {
                let (tx, rx) = tokio::sync::mpsc::channel(4);
                *self.callbacks.lock().unwrap() = Some(tx);
                Some(Box::new(FakeCallbacks(rx)))
            } else {
                *self.callbacks.lock().unwrap() = None;
                None
            };
        Ok(BrowserSignIn {
            url: format!(
                "https://auth.example/authorize?client_id={}&redirect_uri={}",
                cfg.client_id, cfg.redirect_uri
            ),
            state: FAKE_ACCOUNT_STATE.into(),
            code_verifier: "verifier-1".into(),
            callbacks,
        })
    }

    async fn exchange_code(
        &self,
        _cfg: &AccountConfig,
        code: &str,
        code_verifier: &str,
    ) -> AccountResult<AccountSession> {
        self.call(format!("exchange:{code}:{code_verifier}"));
        self.exchanges
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(AccountError::Rejected("no exchange scripted".into())))
    }

    async fn start_device(&self, _cfg: &AccountConfig) -> AccountResult<DeviceSignIn> {
        self.call("start_device");
        Ok(DeviceSignIn {
            device_code: "dc-1".into(),
            user_code: "BCDF-GHJK".into(),
            verification_uri: "https://auth.example/device".into(),
            verification_uri_complete: Some(
                "https://auth.example/device?user_code=BCDF-GHJK".into(),
            ),
            expires_in: 300,
            interval: 5,
        })
    }

    async fn poll_device(
        &self,
        _cfg: &AccountConfig,
        device_code: &str,
        current_interval: u32,
    ) -> AccountResult<DeviceSignInPoll> {
        self.call(format!("poll:{device_code}:{current_interval}"));
        self.device_polls
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(DeviceSignInPoll::Pending))
    }

    async fn refresh(
        &self,
        _cfg: &AccountConfig,
        refresh_token: &str,
        organization_id: Option<&str>,
    ) -> AccountResult<AccountSession> {
        let call = match organization_id {
            Some(org) => format!("refresh:{refresh_token}:{org}"),
            None => format!("refresh:{refresh_token}"),
        };
        self.call(call.clone());
        self.wait_if_held(&call).await;
        self.refreshes
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(AccountError::Network("no refresh scripted".into())))
    }

    async fn select_organization(
        &self,
        _cfg: &AccountConfig,
        pending_authentication_token: &str,
        organization_id: &str,
    ) -> AccountResult<AccountSession> {
        self.call(format!(
            "select_organization:{pending_authentication_token}:{organization_id}"
        ));
        self.org_selections
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(AccountError::Rejected("no org selection scripted".into())))
    }

    async fn ensure_personal_organization(
        &self,
        cfg: &AccountConfig,
        access_token: &str,
    ) -> AccountResult<String> {
        let call = format!("ensure_personal_organization:{access_token}");
        self.call(call.clone());
        // Like the real adapter: nothing to call without a cloud.
        if cfg.cloud_url.is_none() {
            return Err(AccountError::Config("no Theodore cloud configured".into()));
        }
        self.wait_if_held(&call).await;
        self.ensures
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(AccountError::Network("no ensure scripted".into())))
    }

    async fn organizations(
        &self,
        cfg: &AccountConfig,
        access_token: &str,
    ) -> AccountResult<Vec<AccountOrganization>> {
        self.call(format!("organizations:{access_token}"));
        if cfg.cloud_url.is_none() {
            return Err(AccountError::Config("no Theodore cloud configured".into()));
        }
        let queued = self.org_lists.lock().unwrap().pop_front();
        queued
            .or_else(|| self.org_list_standing.lock().unwrap().clone())
            .unwrap_or_else(|| Err(AccountError::Network("no organizations scripted".into())))
    }

    async fn sign_out(&self, _cfg: &AccountConfig, session: &AccountSession) -> AccountResult<()> {
        self.call(format!(
            "sign_out:{}",
            session.session_id.as_deref().unwrap_or("")
        ));
        Ok(())
    }

    async fn delete_account(&self, cfg: &AccountConfig, access_token: &str) -> AccountResult<()> {
        self.call(format!("delete_account:{access_token}"));
        if cfg.cloud_url.is_none() {
            return Err(AccountError::Config("no Theodore cloud configured".into()));
        }
        self.deletes.lock().unwrap().pop_front().unwrap_or(Ok(()))
    }

    async fn plan(
        &self,
        _cfg: &AccountConfig,
        access_token: &str,
    ) -> AccountResult<Option<theodore_ports::AccountPlan>> {
        self.call(format!("plan:{access_token}"));
        self.plans.lock().unwrap().pop_front().unwrap_or(Ok(None))
    }

    async fn billing_portal(
        &self,
        _cfg: &AccountConfig,
        access_token: &str,
    ) -> AccountResult<String> {
        self.call(format!("billing_portal:{access_token}"));
        self.portals
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(AccountError::Network("no portal scripted".into())))
    }

    async fn cloud_secrets(
        &self,
        _cfg: &AccountConfig,
        access_token: &str,
    ) -> AccountResult<Vec<theodore_ports::CloudSecretEntry>> {
        self.call(format!("cloud_secrets:{access_token}"));
        self.vault_error()?;
        Ok(self
            .vault
            .lock()
            .unwrap()
            .iter()
            .map(
                |(agent, kind, _, updated_ms)| theodore_ports::CloudSecretEntry {
                    agent: agent.clone(),
                    kind: kind.clone(),
                    updated_ms: *updated_ms,
                },
            )
            .collect())
    }

    async fn put_cloud_secret(
        &self,
        _cfg: &AccountConfig,
        access_token: &str,
        agent: &str,
        kind: &str,
        value: &str,
    ) -> AccountResult<()> {
        // Recorded without the value, as the real adapter logs it.
        self.call(format!("put_cloud_secret:{access_token}:{agent}:{kind}"));
        self.vault_error()?;
        let mut v = self.vault.lock().unwrap();
        let at = v.len() as u64 + 1_000;
        v.retain(|e| e.0 != agent);
        v.push((agent.into(), kind.into(), value.into(), at));
        Ok(())
    }

    async fn delete_cloud_secret(
        &self,
        _cfg: &AccountConfig,
        access_token: &str,
        agent: &str,
    ) -> AccountResult<()> {
        self.call(format!("delete_cloud_secret:{access_token}:{agent}"));
        self.vault_error()?;
        self.vault.lock().unwrap().retain(|e| e.0 != agent);
        Ok(())
    }

    async fn link_cloud_github(
        &self,
        _cfg: &AccountConfig,
        access_token: &str,
        github_token: &str,
    ) -> AccountResult<String> {
        self.call(format!("link_cloud_github:{access_token}:{github_token}"));
        self.vault_error()?;
        Ok("ada".into())
    }

    async fn unlink_cloud_github(
        &self,
        _cfg: &AccountConfig,
        access_token: &str,
    ) -> AccountResult<()> {
        self.call(format!("unlink_cloud_github:{access_token}"));
        self.vault_error()
    }
}

// ── commands ──────────────────────────────────────────────────────────────

/// What a fake command does once spawned.
#[derive(Debug, Clone)]
pub enum FakeScript {
    /// Prints `lines` (stdout) and exits with `code`.
    Exit { lines: Vec<String>, code: i32 },
    /// Prints `lines`, then runs until cancelled (a dev server).
    Hang { lines: Vec<String> },
    /// Runs until its timeout fires.
    Timeout,
}

/// `CommandPort` fake: records every spec; a script whose text contains a
/// registered needle behaves as registered, anything else exits 0.
#[derive(Default)]
pub struct FakeCommands {
    specs: Mutex<Vec<theodore_ports::CommandSpec>>,
    scripts: Mutex<Vec<(String, FakeScript)>>,
    /// Called with each spec as it is spawned (to observe ordering).
    #[allow(clippy::type_complexity)]
    hook: Mutex<Option<Box<dyn Fn(&theodore_ports::CommandSpec) + Send + Sync>>>,
    /// The next `spawn`'s `CommandRun::pid` (crash-recovery tests).
    next_pid: Mutex<Option<u32>>,
    /// What `group_matches` answers (crash-recovery tests); `false` by
    /// default, as for a pgid nothing ever started.
    matches: Mutex<bool>,
    /// `(pgid, grace)` of every `reap_group` call, in order.
    reaped: Mutex<Vec<(u32, Duration)>>,
}

impl FakeCommands {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn on(&self, needle: &str, script: FakeScript) {
        self.scripts
            .lock()
            .unwrap()
            .insert(0, (needle.to_string(), script));
    }

    pub fn on_spawn(&self, f: impl Fn(&theodore_ports::CommandSpec) + Send + Sync + 'static) {
        *self.hook.lock().unwrap() = Some(Box::new(f));
    }

    pub fn specs(&self) -> Vec<theodore_ports::CommandSpec> {
        self.specs.lock().unwrap().clone()
    }

    /// The scripts run so far, in order.
    pub fn scripts(&self) -> Vec<String> {
        self.specs().into_iter().map(|s| s.script).collect()
    }

    /// The pid the next `spawn` reports on its `CommandRun`.
    pub fn set_next_pid(&self, pid: u32) {
        *self.next_pid.lock().unwrap() = Some(pid);
    }

    /// Whether `group_matches` reports a live, matching group.
    pub fn set_group_matches(&self, matches: bool) {
        *self.matches.lock().unwrap() = matches;
    }

    /// Every `reap_group` call so far, in order.
    pub fn reaped(&self) -> Vec<(u32, Duration)> {
        self.reaped.lock().unwrap().clone()
    }
}

#[async_trait]
impl theodore_ports::CommandPort for FakeCommands {
    async fn spawn(&self, spec: theodore_ports::CommandSpec) -> theodore_ports::CommandRun {
        use theodore_ports::{CommandEvent, CommandExit};
        let behaviour = self
            .scripts
            .lock()
            .unwrap()
            .iter()
            .find(|(n, _)| spec.script.contains(n.as_str()))
            .map(|(_, s)| s.clone())
            .unwrap_or(FakeScript::Exit {
                lines: vec![],
                code: 0,
            });
        let timeout = spec.timeout;
        if let Some(hook) = self.hook.lock().unwrap().as_ref() {
            hook(&spec);
        }
        self.specs.lock().unwrap().push(spec);
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        tokio::spawn(async move {
            let line = |text: &str| CommandEvent::Line {
                stderr: false,
                text: text.to_string(),
            };
            let exit = match behaviour {
                FakeScript::Exit { lines, code } => {
                    for l in &lines {
                        let _ = tx.send(line(l)).await;
                    }
                    CommandExit {
                        code: Some(code),
                        ..CommandExit::default()
                    }
                }
                FakeScript::Hang { lines } => {
                    for l in &lines {
                        let _ = tx.send(line(l)).await;
                    }
                    token.cancelled().await;
                    CommandExit {
                        cancelled: true,
                        ..CommandExit::default()
                    }
                }
                FakeScript::Timeout => {
                    let wait = timeout.unwrap_or(Duration::from_secs(3600));
                    tokio::select! {
                        _ = tokio::time::sleep(wait.min(Duration::from_millis(20))) => CommandExit {
                            timed_out: true,
                            ..CommandExit::default()
                        },
                        _ = token.cancelled() => CommandExit {
                            cancelled: true,
                            ..CommandExit::default()
                        },
                    }
                }
            };
            let _ = tx.send(CommandEvent::Exit(exit)).await;
        });
        theodore_ports::CommandRun {
            events: rx,
            cancel,
            pid: self.next_pid.lock().unwrap().take(),
        }
    }

    async fn group_matches(&self, _pgid: u32, _script: &str) -> bool {
        *self.matches.lock().unwrap()
    }

    async fn reap_group(&self, pgid: u32, grace: Duration) {
        self.reaped.lock().unwrap().push((pgid, grace));
    }
}

// ── terminals ─────────────────────────────────────────────────────────────

/// `TerminalPort` fake: records every spec; a spawned terminal echoes back
/// whatever is written to it (enough to exercise write → output without a
/// real shell) and exits once killed.
#[derive(Default)]
pub struct FakeTerminals {
    specs: Mutex<Vec<theodore_ports::TerminalSpec>>,
    /// The next `spawn`'s `TerminalHandle::pid`.
    next_pid: Mutex<Option<u32>>,
}

impl FakeTerminals {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn specs(&self) -> Vec<theodore_ports::TerminalSpec> {
        self.specs.lock().unwrap().clone()
    }

    pub fn set_next_pid(&self, pid: u32) {
        *self.next_pid.lock().unwrap() = Some(pid);
    }
}

#[async_trait]
impl theodore_ports::TerminalPort for FakeTerminals {
    async fn spawn(&self, spec: theodore_ports::TerminalSpec) -> theodore_ports::TerminalHandle {
        use theodore_ports::{TerminalEvent, TerminalExit};
        self.specs.lock().unwrap().push(spec);
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let (input, mut input_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        let (resize, _resize_rx) = tokio::sync::mpsc::unbounded_channel::<(u16, u16)>();
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    got = input_rx.recv() => {
                        let Some(buf) = got else { return };
                        if tx.send(TerminalEvent::Output(buf)).await.is_err() {
                            return;
                        }
                    }
                    _ = token.cancelled() => {
                        let _ = tx.send(TerminalEvent::Exit(TerminalExit::default())).await;
                        return;
                    }
                }
            }
        });
        theodore_ports::TerminalHandle {
            events: rx,
            input,
            resize,
            kill: cancel,
            pid: self.next_pid.lock().unwrap().take(),
        }
    }
}

// ── run tools ─────────────────────────────────────────────────────────────

/// One `RunTools` registration, as the fake saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolRegistration {
    pub run_id: String,
    /// `review-tools` or `space-tools`.
    pub name: String,
    /// The PR of a review registration.
    pub pr: Option<theodore_domain::PrId>,
    pub space: Option<String>,
    /// The code tools it lists.
    pub code: crate::deps::CodeTools,
    /// A space turn's mode and fleet tools.
    pub mode: Option<theodore_contract::SpaceMode>,
    pub fleet: Option<crate::deps::FleetTools>,
}

/// `RunTools` fake: records registrations, hands out one-off tokens.
#[derive(Default)]
pub struct FakeRunTools {
    registered: Mutex<Vec<ToolRegistration>>,
    unregistered: Mutex<Vec<String>>,
    /// Tokens moved to a later turn, with its run id.
    rebound: Mutex<Vec<(String, String)>>,
}

impl FakeRunTools {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn registered(&self) -> Vec<ToolRegistration> {
        self.registered.lock().unwrap().clone()
    }

    /// Tokens moved to another turn's run id so far.
    pub fn rebound(&self) -> Vec<(String, String)> {
        self.rebound.lock().unwrap().clone()
    }

    /// Tokens revoked so far.
    pub fn unregistered(&self) -> Vec<String> {
        self.unregistered.lock().unwrap().clone()
    }

    fn add(&self, reg: ToolRegistration) -> theodore_ports::McpEndpoint {
        let mut all = self.registered.lock().unwrap();
        let endpoint = theodore_ports::McpEndpoint {
            url: "http://127.0.0.1:1/mcp".into(),
            token: format!("token-{}", all.len() + 1),
            name: reg.name.clone(),
        };
        all.push(reg);
        endpoint
    }
}

impl crate::deps::RunTools for FakeRunTools {
    fn register(
        &self,
        run_id: &str,
        pr: &theodore_domain::PrId,
        _agent: AgentId,
        space: Option<&str>,
        code: crate::deps::CodeTools,
    ) -> theodore_ports::McpEndpoint {
        self.add(ToolRegistration {
            run_id: run_id.into(),
            name: theodore_ports::REVIEW_TOOLS.into(),
            pr: Some(pr.clone()),
            space: space.map(str::to_string),
            code,
            mode: None,
            fleet: None,
        })
    }

    fn register_space(
        &self,
        run_id: &str,
        space: &str,
        _agent: AgentId,
        code: crate::deps::CodeTools,
        mode: theodore_contract::SpaceMode,
        fleet: crate::deps::FleetTools,
    ) -> theodore_ports::McpEndpoint {
        self.add(ToolRegistration {
            run_id: run_id.into(),
            name: theodore_ports::SPACE_TOOLS.into(),
            pr: None,
            space: Some(space.into()),
            code,
            mode: Some(mode),
            fleet: Some(fleet),
        })
    }

    fn rebind(&self, endpoint: &theodore_ports::McpEndpoint, run_id: &str) {
        self.rebound
            .lock()
            .unwrap()
            .push((endpoint.token.clone(), run_id.to_string()));
    }

    fn unregister(&self, endpoint: &theodore_ports::McpEndpoint) {
        self.unregistered
            .lock()
            .unwrap()
            .push(endpoint.token.clone());
    }
}

// ── code intelligence ─────────────────────────────────────────────────────

/// `CodeIntelPort` fake: records every call as one line (`open <root>
/// <trust> [langs]`, `close <root>`, `install <lang>`, `file_changed <root>
/// <path>`, `<query> <path>…`) and answers from what the test set.
#[derive(Default)]
pub struct FakeCodeIntel {
    calls: Mutex<Vec<String>>,
    /// `status()` for every root.
    pub status: Mutex<Vec<theodore_ports::LanguageStatus>>,
    /// `find_symbol` / `file_symbols` items; `symbol_body` picks the one
    /// named in its path.
    pub symbols: Mutex<Vec<theodore_ports::CodeSymbol>>,
    /// `symbol_body`'s text per symbol name.
    pub bodies: Mutex<HashMap<String, String>>,
    /// `definition` / `references` hits.
    pub hits: Mutex<Vec<theodore_ports::CodeHit>>,
    pub diagnostics: Mutex<Vec<theodore_ports::Diagnostic>>,
    pub renames: Mutex<Vec<theodore_ports::TextEdit>>,
    /// `hover`'s answer.
    pub hover: Mutex<Option<theodore_ports::Hover>>,
    /// Sent to `install`'s progress listener, in order.
    pub progress: Mutex<Vec<theodore_ports::InstallProgress>>,
    /// `remove` fails with this, when set.
    pub remove_error: Mutex<Option<theodore_ports::CodeIntelError>>,
    /// Every `set_limits`, in order.
    pub limits: Mutex<Vec<theodore_ports::CodeIntelLimits>>,
    /// Every query fails with this, when set.
    pub fail: Mutex<Option<theodore_ports::CodeIntelError>>,
    /// `Workspace::servers` of the last `open`.
    pub last_servers: Mutex<std::collections::BTreeMap<String, String>>,
}

impl FakeCodeIntel {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn record(&self, call: String) {
        self.calls.lock().unwrap().push(call);
    }

    fn check(&self) -> theodore_ports::CodeIntelResult<()> {
        match self.fail.lock().unwrap().clone() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    fn answer<T>(items: Vec<T>) -> theodore_ports::Answer<T> {
        theodore_ports::Answer {
            items,
            source: theodore_ports::Source::Syntax,
            index_percent: 62,
            note: Some("rust-analyzer warming up".into()),
        }
    }
}

#[async_trait]
impl theodore_ports::CodeIntelPort for FakeCodeIntel {
    async fn open(&self, ws: theodore_ports::Workspace) -> theodore_ports::CodeIntelResult<()> {
        self.last_servers.lock().unwrap().clone_from(&ws.servers);
        let langs: Vec<&str> = ws.languages.iter().map(|l| l.as_str()).collect();
        self.record(format!(
            "open {} {:?} [{}]",
            ws.root.display(),
            ws.trust,
            langs.join(",")
        ));
        Ok(())
    }
    async fn close(&self, root: &Path) {
        self.record(format!("close {}", root.display()));
    }
    async fn find_symbol(
        &self,
        _root: &Path,
        name: &str,
        _kind: Option<theodore_ports::CodeSymbolKind>,
    ) -> theodore_ports::CodeIntelResult<theodore_ports::Answer<theodore_ports::CodeSymbol>> {
        self.record(format!("find_symbol {name}"));
        self.check()?;
        let items = self
            .symbols
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.name == name)
            .cloned()
            .collect();
        Ok(Self::answer(items))
    }
    async fn file_symbols(
        &self,
        _root: &Path,
        path: &str,
    ) -> theodore_ports::CodeIntelResult<theodore_ports::Answer<theodore_ports::CodeSymbol>> {
        self.record(format!("file_symbols {path}"));
        self.check()?;
        let items = self
            .symbols
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.path == path)
            .cloned()
            .collect();
        Ok(Self::answer(items))
    }
    async fn symbol_body(
        &self,
        _root: &Path,
        path: &str,
        name: &str,
    ) -> theodore_ports::CodeIntelResult<(theodore_ports::CodeSymbol, String)> {
        self.record(format!("symbol_body {path} {name}"));
        self.check()?;
        let sym = self
            .symbols
            .lock()
            .unwrap()
            .iter()
            .find(|s| s.path == path && s.name == name)
            .cloned()
            .ok_or_else(|| theodore_ports::CodeIntelError::NoSymbol {
                path: path.into(),
                name: name.into(),
            })?;
        let body = self
            .bodies
            .lock()
            .unwrap()
            .get(name)
            .cloned()
            .unwrap_or_default();
        Ok((sym, body))
    }
    async fn definition(
        &self,
        _root: &Path,
        path: &str,
        at: theodore_ports::Position,
    ) -> theodore_ports::CodeIntelResult<theodore_ports::Answer<theodore_ports::CodeHit>> {
        self.record(format!("definition {path}:{}:{}", at.line, at.col));
        self.check()?;
        let items = self
            .hits
            .lock()
            .unwrap()
            .iter()
            .filter(|h| h.is_definition)
            .cloned()
            .collect();
        Ok(Self::answer(items))
    }
    async fn references(
        &self,
        _root: &Path,
        path: &str,
        at: theodore_ports::Position,
    ) -> theodore_ports::CodeIntelResult<theodore_ports::Answer<theodore_ports::CodeHit>> {
        self.record(format!("references {path}:{}:{}", at.line, at.col));
        self.check()?;
        Ok(Self::answer(self.hits.lock().unwrap().clone()))
    }
    async fn diagnostics(
        &self,
        _root: &Path,
        path: Option<&str>,
    ) -> theodore_ports::CodeIntelResult<theodore_ports::Answer<theodore_ports::Diagnostic>> {
        self.record(format!("diagnostics {}", path.unwrap_or("*")));
        self.check()?;
        Ok(Self::answer(self.diagnostics.lock().unwrap().clone()))
    }
    async fn rename(
        &self,
        _root: &Path,
        path: &str,
        at: theodore_ports::Position,
        new_name: &str,
    ) -> theodore_ports::CodeIntelResult<Vec<theodore_ports::TextEdit>> {
        self.record(format!("rename {path}:{}:{} {new_name}", at.line, at.col));
        self.check()?;
        Ok(self.renames.lock().unwrap().clone())
    }
    async fn hover(
        &self,
        _root: &Path,
        path: &str,
        at: theodore_ports::Position,
    ) -> theodore_ports::CodeIntelResult<Option<theodore_ports::Hover>> {
        self.record(format!("hover {path}:{}:{}", at.line, at.col));
        self.check()?;
        Ok(self.hover.lock().unwrap().clone())
    }
    async fn install(
        &self,
        language: &theodore_ports::LanguageId,
        progress: Option<theodore_ports::InstallProgressFn>,
    ) -> theodore_ports::CodeIntelResult<()> {
        self.record(format!("install {language}"));
        if let Some(sink) = progress {
            for p in self.progress.lock().unwrap().iter() {
                sink(p.clone());
            }
        }
        Ok(())
    }
    async fn remove(
        &self,
        language: &theodore_ports::LanguageId,
    ) -> theodore_ports::CodeIntelResult<()> {
        self.record(format!("remove {language}"));
        match self.remove_error.lock().unwrap().clone() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
    async fn set_limits(&self, limits: theodore_ports::CodeIntelLimits) {
        self.record(format!(
            "set_limits {} {} {} {}",
            limits.max_servers, limits.idle_minutes, limits.max_file_kb, limits.cache_mb
        ));
        self.limits.lock().unwrap().push(limits);
    }
    async fn file_changed(&self, root: &Path, path: &str) {
        self.record(format!("file_changed {} {path}", root.display()));
    }
    async fn warm(&self, root: &Path) {
        self.record(format!("warm {}", root.display()));
    }
    async fn set_lsp(&self, root: &Path, on: bool) {
        self.record(format!("set_lsp {} {on}", root.display()));
    }
    async fn status(
        &self,
        root: &Path,
    ) -> theodore_ports::CodeIntelResult<Vec<theodore_ports::LanguageStatus>> {
        self.record(format!("status {}", root.display()));
        Ok(self.status.lock().unwrap().clone())
    }
}

// ── fleet ─────────────────────────────────────────────────────────────────

/// A command the core sent a [`FakeFleet`] link, as recorded.
#[derive(Debug, Clone, PartialEq)]
pub enum FakeFleetCommand {
    Send(theodore_fleet_protocol::ClientMessage),
    Reauth(String),
    Update {
        info: theodore_fleet_protocol::DeviceInfo,
        spaces: Vec<theodore_fleet_protocol::SpaceCursor>,
    },
    Close,
}

/// What one `FleetPort::start` was given.
#[derive(Debug, Clone)]
pub struct FakeFleetConnect {
    pub cloud_url: String,
    pub access_token: String,
    pub device_id: Option<String>,
    pub public_key: String,
    pub info: theodore_fleet_protocol::DeviceInfo,
    pub spaces: Vec<theodore_fleet_protocol::SpaceCursor>,
}

struct FakeFleetLink {
    connect: FakeFleetConnect,
    tokens: Option<std::sync::Arc<dyn theodore_ports::FleetTokens>>,
    commands: tokio::sync::mpsc::UnboundedReceiver<theodore_ports::FleetCommand>,
    recorded: Vec<FakeFleetCommand>,
    inbound: tokio::sync::mpsc::UnboundedSender<theodore_ports::FleetInbound>,
}

/// One blob in the fake cloud store: its chunks by index, and the chunk
/// count the first `PUT` announced.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FakeBlob {
    pub chunks: u32,
    pub parts: HashMap<u32, Vec<u8>>,
}

/// What the core asked the fake blob store, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FakeBlobCall {
    Put {
        blob_id: String,
        i: u32,
        chunks: u32,
        bytes: usize,
    },
    Get {
        blob_id: String,
        i: u32,
    },
    Delete {
        blob_id: String,
    },
}

/// A scriptable fleet adapter: records every link and the commands sent on
/// it; tests push inbound events into the latest link. Its blob store is
/// in memory: tests seal and `put` what another device would have uploaded,
/// and read what this device uploaded.
#[derive(Default)]
pub struct FakeFleet {
    links: Mutex<Vec<FakeFleetLink>>,
    blobs: Mutex<HashMap<String, FakeBlob>>,
    blob_calls: Mutex<Vec<FakeBlobCall>>,
    /// What every blob call was given (cloud URL, token), last first.
    blob_access: Mutex<Vec<theodore_ports::BlobAccess>>,
    /// The next `get_chunk`s fail with these, in order.
    blob_get_errors: Mutex<VecDeque<theodore_ports::BlobStoreError>>,
    /// Every `put_chunk` fails with this.
    blob_put_error: Mutex<Option<theodore_ports::BlobStoreError>>,
}

impl FakeFleet {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Stores `chunks` under `blob_id`, as another device's `PUT`s would.
    pub fn store_blob(&self, blob_id: &str, chunks: Vec<Vec<u8>>) {
        let n = chunks.len() as u32;
        self.blobs.lock().unwrap().insert(
            blob_id.to_string(),
            FakeBlob {
                chunks: n,
                parts: chunks
                    .into_iter()
                    .enumerate()
                    .map(|(i, c)| (i as u32, c))
                    .collect(),
            },
        );
    }

    /// The blob as stored now (`None` once deleted or never put).
    pub fn blob(&self, blob_id: &str) -> Option<FakeBlob> {
        self.blobs.lock().unwrap().get(blob_id).cloned()
    }

    /// The chunks of `blob_id` in order, as a recipient would `GET` them.
    pub fn blob_chunks(&self, blob_id: &str) -> Option<Vec<Vec<u8>>> {
        let b = self.blob(blob_id)?;
        (0..b.chunks)
            .map(|i| b.parts.get(&i).cloned())
            .collect::<Option<Vec<_>>>()
    }

    pub fn blob_calls(&self) -> Vec<FakeBlobCall> {
        self.blob_calls.lock().unwrap().clone()
    }

    /// The access the last blob call came with.
    pub fn last_blob_access(&self) -> Option<theodore_ports::BlobAccess> {
        self.blob_access.lock().unwrap().last().cloned()
    }

    pub fn fail_next_gets(&self, errors: Vec<theodore_ports::BlobStoreError>) {
        self.blob_get_errors.lock().unwrap().extend(errors);
    }

    pub fn fail_puts(&self, error: Option<theodore_ports::BlobStoreError>) {
        *self.blob_put_error.lock().unwrap() = error;
    }

    fn blob_note(&self, access: &theodore_ports::BlobAccess, call: FakeBlobCall) {
        self.blob_access.lock().unwrap().push(access.clone());
        self.blob_calls.lock().unwrap().push(call);
    }

    /// Links started so far.
    pub fn starts(&self) -> usize {
        self.links.lock().unwrap().len()
    }

    /// The token source link `link` was started with.
    pub fn tokens(&self, link: usize) -> Option<std::sync::Arc<dyn theodore_ports::FleetTokens>> {
        self.links.lock().unwrap()[link].tokens.clone()
    }

    pub fn connect(&self, link: usize) -> FakeFleetConnect {
        self.links.lock().unwrap()[link].connect.clone()
    }

    /// Every command sent on link `link` so far.
    pub fn commands(&self, link: usize) -> Vec<FakeFleetCommand> {
        let mut links = self.links.lock().unwrap();
        let l = &mut links[link];
        while let Ok(c) = l.commands.try_recv() {
            l.recorded.push(match c {
                theodore_ports::FleetCommand::Send(m) => FakeFleetCommand::Send(m),
                theodore_ports::FleetCommand::Reauth(t) => FakeFleetCommand::Reauth(t),
                theodore_ports::FleetCommand::Update { info, spaces } => {
                    FakeFleetCommand::Update { info, spaces }
                }
                theodore_ports::FleetCommand::Close => FakeFleetCommand::Close,
            });
        }
        l.recorded.clone()
    }

    /// The messages sent on the latest link.
    pub fn sent(&self) -> Vec<theodore_fleet_protocol::ClientMessage> {
        let n = self.starts();
        if n == 0 {
            return Vec::new();
        }
        self.commands(n - 1)
            .into_iter()
            .filter_map(|c| match c {
                FakeFleetCommand::Send(m) => Some(m),
                _ => None,
            })
            .collect()
    }

    /// Pushes `ev` into the latest link.
    pub fn push(&self, ev: theodore_ports::FleetInbound) {
        let links = self.links.lock().unwrap();
        let l = links.last().expect("a fleet link");
        let _ = l.inbound.send(ev);
    }
}

#[async_trait::async_trait]
impl theodore_ports::FleetPort for FakeFleet {
    async fn put_chunk(
        &self,
        access: &theodore_ports::BlobAccess,
        blob_id: &str,
        i: u32,
        chunks: u32,
        chunk: Vec<u8>,
    ) -> Result<(), theodore_ports::BlobStoreError> {
        self.blob_note(
            access,
            FakeBlobCall::Put {
                blob_id: blob_id.to_string(),
                i,
                chunks,
                bytes: chunk.len(),
            },
        );
        if let Some(e) = self.blob_put_error.lock().unwrap().clone() {
            return Err(e);
        }
        let mut blobs = self.blobs.lock().unwrap();
        let b = blobs.entry(blob_id.to_string()).or_default();
        b.chunks = chunks;
        b.parts.insert(i, chunk);
        Ok(())
    }

    async fn get_chunk(
        &self,
        access: &theodore_ports::BlobAccess,
        blob_id: &str,
        i: u32,
    ) -> Result<Vec<u8>, theodore_ports::BlobStoreError> {
        self.blob_note(
            access,
            FakeBlobCall::Get {
                blob_id: blob_id.to_string(),
                i,
            },
        );
        if let Some(e) = self.blob_get_errors.lock().unwrap().pop_front() {
            return Err(e);
        }
        self.blobs
            .lock()
            .unwrap()
            .get(blob_id)
            .and_then(|b| b.parts.get(&i).cloned())
            .ok_or(theodore_ports::BlobStoreError::NotFound)
    }

    async fn delete_blob(
        &self,
        access: &theodore_ports::BlobAccess,
        blob_id: &str,
    ) -> Result<(), theodore_ports::BlobStoreError> {
        self.blob_note(
            access,
            FakeBlobCall::Delete {
                blob_id: blob_id.to_string(),
            },
        );
        self.blobs.lock().unwrap().remove(blob_id);
        Ok(())
    }

    fn start(&self, cfg: theodore_ports::FleetConnect) -> theodore_ports::FleetLink {
        let (commands, commands_rx) = tokio::sync::mpsc::unbounded_channel();
        let (inbound_tx, inbound) = tokio::sync::mpsc::unbounded_channel();
        self.links.lock().unwrap().push(FakeFleetLink {
            tokens: cfg.tokens.clone(),
            connect: FakeFleetConnect {
                cloud_url: cfg.cloud_url,
                access_token: cfg.access_token,
                device_id: cfg.device_id,
                public_key: cfg.key.public_key(),
                info: cfg.info,
                spaces: cfg.spaces,
            },
            commands: commands_rx,
            recorded: Vec::new(),
            inbound: inbound_tx,
        });
        theodore_ports::FleetLink { commands, inbound }
    }
}

// ── team ──────────────────────────────────────────────────────────────────

/// The Team plan's cloud (docs/team.md) in memory: one org's state, its
/// members and the audit events posted. Every call is recorded by route
/// (`calls`), with the token it carried (`tokens`); `fail_next` makes the
/// next call fail.
pub struct FakeTeam {
    pub state: Mutex<Option<theodore_domain::team::TeamState>>,
    pub members: Mutex<theodore_domain::team::TeamMembers>,
    pub audit: Mutex<Vec<theodore_domain::team::AuditEvent>>,
    pub created_org: Mutex<Option<String>>,
    calls: Mutex<Vec<String>>,
    tokens: Mutex<Vec<String>>,
    fail: Mutex<VecDeque<theodore_ports::TeamError>>,
    /// `fail_always`: every call fails with it while set (the background
    /// poll can't eat it, as it can a `fail_next`).
    failing: Mutex<Option<theodore_ports::TeamError>>,
}

impl FakeTeam {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(None),
            members: Mutex::new(Default::default()),
            audit: Mutex::new(Vec::new()),
            created_org: Mutex::new(None),
            calls: Mutex::new(Vec::new()),
            tokens: Mutex::new(Vec::new()),
            fail: Mutex::new(VecDeque::new()),
            failing: Mutex::new(None),
        })
    }

    pub fn fail_always(&self, e: Option<theodore_ports::TeamError>) {
        *self.failing.lock().unwrap() = e;
    }

    pub fn set_state(&self, state: Option<theodore_domain::team::TeamState>) {
        *self.state.lock().unwrap() = state;
    }

    /// Changes the state as an admin elsewhere would: `rev` goes up.
    pub fn edit(&self, f: impl FnOnce(&mut theodore_domain::team::TeamState)) {
        let mut s = self.state.lock().unwrap();
        let st = s.as_mut().expect("a team state");
        f(st);
        st.rev += 1;
    }

    pub fn fail_next(&self, e: theodore_ports::TeamError) {
        self.fail.lock().unwrap().push_back(e);
    }

    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    pub fn tokens(&self) -> Vec<String> {
        self.tokens.lock().unwrap().clone()
    }

    pub fn posted(&self) -> Vec<theodore_domain::team::AuditEvent> {
        self.audit.lock().unwrap().clone()
    }

    fn enter(
        &self,
        auth: &theodore_ports::TeamAuth,
        call: String,
    ) -> theodore_ports::TeamResult<()> {
        self.calls.lock().unwrap().push(call);
        self.tokens.lock().unwrap().push(auth.access_token.clone());
        if let Some(e) = self.failing.lock().unwrap().clone() {
            return Err(e);
        }
        match self.fail.lock().unwrap().pop_front() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    fn bump(&self, f: impl FnOnce(&mut theodore_domain::team::TeamState)) -> u64 {
        let mut s = self.state.lock().unwrap();
        match s.as_mut() {
            Some(st) => {
                f(st);
                st.rev += 1;
                st.rev
            }
            None => 0,
        }
    }
}

#[async_trait]
impl theodore_ports::TeamPort for FakeTeam {
    async fn state(
        &self,
        auth: &theodore_ports::TeamAuth,
        etag: Option<&str>,
    ) -> theodore_ports::TeamResult<theodore_ports::TeamFetched> {
        self.enter(auth, format!("state {}", etag.unwrap_or("-")))?;
        let s = self.state.lock().unwrap().clone();
        Ok(match s {
            None => theodore_ports::TeamFetched::NoTeam,
            Some(st) => {
                let tag = format!("\"{}\"", st.rev);
                if etag == Some(tag.as_str()) {
                    theodore_ports::TeamFetched::NotModified
                } else {
                    theodore_ports::TeamFetched::State {
                        state: Box::new(st),
                        etag: Some(tag),
                    }
                }
            }
        })
    }
    async fn create_org(
        &self,
        auth: &theodore_ports::TeamAuth,
        name: &str,
    ) -> theodore_ports::TeamResult<String> {
        self.enter(auth, format!("create_org {name}"))?;
        Ok(self
            .created_org
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(|| "org_team".into()))
    }
    async fn members(
        &self,
        auth: &theodore_ports::TeamAuth,
    ) -> theodore_ports::TeamResult<theodore_domain::team::TeamMembers> {
        self.enter(auth, "members".into())?;
        Ok(self.members.lock().unwrap().clone())
    }
    async fn invite(
        &self,
        auth: &theodore_ports::TeamAuth,
        email: &str,
        role: theodore_domain::team::TeamRole,
    ) -> theodore_ports::TeamResult<theodore_domain::team::TeamInvite> {
        self.enter(auth, format!("invite {email} {}", role.as_str()))?;
        let invite = theodore_domain::team::TeamInvite {
            id: format!("inv_{email}"),
            email: email.into(),
            role,
            invited_by: "me".into(),
            expires_at: 0,
        };
        self.members.lock().unwrap().invites.push(invite.clone());
        Ok(invite)
    }
    async fn revoke_invite(
        &self,
        auth: &theodore_ports::TeamAuth,
        id: &str,
    ) -> theodore_ports::TeamResult<()> {
        self.enter(auth, format!("revoke_invite {id}"))?;
        self.members.lock().unwrap().invites.retain(|i| i.id != id);
        Ok(())
    }
    async fn set_role(
        &self,
        auth: &theodore_ports::TeamAuth,
        user_id: &str,
        role: theodore_domain::team::TeamRole,
    ) -> theodore_ports::TeamResult<theodore_domain::team::TeamMember> {
        self.enter(auth, format!("set_role {user_id} {}", role.as_str()))?;
        let mut m = self.members.lock().unwrap();
        let member = m
            .members
            .iter_mut()
            .find(|m| m.user_id == user_id)
            .ok_or_else(|| theodore_ports::TeamError::Cloud {
                status: 404,
                code: "team.not_found".into(),
                message: "no such member".into(),
            })?;
        member.role = role;
        Ok(member.clone())
    }
    async fn remove_member(
        &self,
        auth: &theodore_ports::TeamAuth,
        user_id: &str,
    ) -> theodore_ports::TeamResult<()> {
        self.enter(auth, format!("remove_member {user_id}"))?;
        self.members
            .lock()
            .unwrap()
            .members
            .retain(|m| m.user_id != user_id);
        Ok(())
    }
    async fn set_repos(
        &self,
        auth: &theodore_ports::TeamAuth,
        repos: &[String],
    ) -> theodore_ports::TeamResult<u64> {
        self.enter(auth, format!("set_repos {}", repos.join(",")))?;
        Ok(self.bump(|s| s.repos = repos.to_vec()))
    }
    async fn assign(
        &self,
        auth: &theodore_ports::TeamAuth,
        pr: &str,
        assignee: Option<&theodore_domain::team::TeamAssignee>,
    ) -> theodore_ports::TeamResult<(Option<theodore_domain::team::TeamAssignment>, u64)> {
        self.enter(auth, format!("assign {pr}"))?;
        let a = assignee.map(|a| theodore_domain::team::TeamAssignment {
            pr: pr.into(),
            assignee: a.clone(),
            assigned_by: "me".into(),
            assigned_at: 1,
            state: theodore_domain::team::TeamAssignmentState::Open,
            done_at: None,
        });
        let rev = self.bump(|s| {
            s.assignments.retain(|x| x.pr != pr);
            s.assignments.extend(a.clone());
        });
        Ok((a, rev))
    }
    async fn assignment_done(
        &self,
        auth: &theodore_ports::TeamAuth,
        pr: &str,
    ) -> theodore_ports::TeamResult<(Option<theodore_domain::team::TeamAssignment>, u64)> {
        self.enter(auth, format!("done {pr}"))?;
        let mut out = None;
        let rev = self.bump(|s| {
            if let Some(a) = s.assignments.iter_mut().find(|a| a.pr == pr) {
                a.state = theodore_domain::team::TeamAssignmentState::Done;
                a.done_at = Some(2);
                out = Some(a.clone());
            }
        });
        Ok((out, rev))
    }
    async fn put_skill(
        &self,
        auth: &theodore_ports::TeamAuth,
        name: &str,
        description: &str,
        body: &str,
    ) -> theodore_ports::TeamResult<u64> {
        self.enter(auth, format!("put_skill {name}"))?;
        Ok(self.bump(|s| {
            s.skills.retain(|k| k.name != name);
            s.skills.push(theodore_domain::team::TeamSkill {
                name: name.into(),
                description: description.into(),
                body: body.into(),
                updated_at: 1,
            });
        }))
    }
    async fn delete_skill(
        &self,
        auth: &theodore_ports::TeamAuth,
        name: &str,
    ) -> theodore_ports::TeamResult<u64> {
        self.enter(auth, format!("delete_skill {name}"))?;
        Ok(self.bump(|s| s.skills.retain(|k| k.name != name)))
    }
    async fn put_config(
        &self,
        auth: &theodore_ports::TeamAuth,
        yaml: Option<&str>,
    ) -> theodore_ports::TeamResult<u64> {
        self.enter(auth, "put_config".into())?;
        Ok(self.bump(|s| s.config_yaml = yaml.map(str::to_string)))
    }
    async fn put_policy(
        &self,
        auth: &theodore_ports::TeamAuth,
        policy: &theodore_domain::team::TeamPolicy,
    ) -> theodore_ports::TeamResult<u64> {
        self.enter(auth, "put_policy".into())?;
        Ok(self.bump(|s| s.policy = policy.clone()))
    }
    async fn post_audit(
        &self,
        auth: &theodore_ports::TeamAuth,
        events: &[theodore_domain::team::AuditEvent],
    ) -> theodore_ports::TeamResult<u32> {
        self.enter(auth, format!("post_audit {}", events.len()))?;
        let mut a = self.audit.lock().unwrap();
        for e in events {
            if !a.iter().any(|x| x.id == e.id) {
                a.push(e.clone());
            }
        }
        Ok(events.len() as u32)
    }
    async fn audit(
        &self,
        auth: &theodore_ports::TeamAuth,
        _query: &theodore_domain::team::AuditQuery,
    ) -> theodore_ports::TeamResult<theodore_domain::team::AuditPage> {
        self.enter(auth, "audit".into())?;
        Ok(Default::default())
    }
    async fn audit_export(
        &self,
        auth: &theodore_ports::TeamAuth,
        _query: &theodore_domain::team::AuditQuery,
        format: theodore_domain::team::AuditFormat,
    ) -> theodore_ports::TeamResult<Vec<u8>> {
        self.enter(auth, format!("audit_export {}", format.as_str()))?;
        Ok(b"id\n".to_vec())
    }
    async fn policy_check(
        &self,
        auth: &theodore_ports::TeamAuth,
        _check: &theodore_ports::PolicyCheck<'_>,
    ) -> theodore_ports::TeamResult<Result<(), theodore_domain::team::TeamBlocked>> {
        self.enter(auth, "policy_check".into())?;
        Ok(Ok(()))
    }
}

// ── fixtures ──────────────────────────────────────────────────────────────

pub struct Fixtures {
    pub clock: Arc<FakeClock>,
    pub store: Arc<FakeStore>,
    pub host: Arc<FakeHost>,
    pub git: Arc<FakeGit>,
    pub agents: Arc<FakeAgent>,
    pub secrets: Arc<FakeSecrets>,
    pub grouper: Arc<FakeGrouper>,
    pub token_status: Arc<FakeTokenStatus>,
    pub device_login: Arc<FakeDeviceLogin>,
    pub worktree_lease: Arc<FakeWorktreeLease>,
    pub account: Arc<FakeAccount>,
    /// A throwaway `~/.claude/skills` stand-in (plan §8.4): kept alive for
    /// the fixture's lifetime, deleted on drop. Never the real home dir.
    pub claude_home: Arc<tempfile::TempDir>,
    pub commands: Arc<FakeCommands>,
    pub terminals: Arc<FakeTerminals>,
    /// A throwaway `~/.theodore` (the global `config.yaml`).
    pub data_dir: Arc<tempfile::TempDir>,
    /// Wired only by [`Fixtures::deps_with_tools`]; `deps` runs agents
    /// without MCP.
    pub tools: Arc<FakeRunTools>,
    /// Wired only by [`Fixtures::deps_with_code`]; `deps` has code
    /// intelligence off.
    pub code_intel: Arc<FakeCodeIntel>,
    /// Wired only by [`Fixtures::deps_with_fleet`]; `deps` has `NoFleet`.
    pub fleet: Arc<FakeFleet>,
    /// Wired only by [`Fixtures::deps_with_team`]; `deps` has `NoTeam`.
    pub team: Arc<FakeTeam>,
}

impl Fixtures {
    /// The fake clock's reading (ms).
    pub fn clock_now(&self) -> i64 {
        theodore_ports::Clock::now(&*self.clock)
    }

    /// Waits until `Core::start`'s one-shot inbox refresh has asked the host
    /// for every section: it shares `FakeHost`'s search queue with a
    /// project's own refresh, so a test that queues searches (or counts
    /// them) must let it go first. Call it right after `Core::start`; a core
    /// whose account gate is closed never refreshes, so don't wait for one.
    pub async fn startup_refresh_done(&self) {
        let want = crate::usecases::inbox::SECTIONS.len();
        let searched = || {
            self.host
                .search_calls
                .load(std::sync::atomic::Ordering::SeqCst)
                >= want
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while std::time::Instant::now() < deadline {
            if searched() {
                // Its rows land right after the last search.
                tokio::task::yield_now().await;
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(searched(), "the startup inbox refresh didn't run in time");
    }

    /// `deps` with the [`FakeRunTools`] wired in.
    pub fn deps_with_tools(&self) -> Deps {
        Deps {
            tools: Some(self.tools.clone()),
            ..self.deps()
        }
    }

    /// `deps_with_tools` with the [`FakeCodeIntel`] wired in.
    pub fn deps_with_code(&self) -> Deps {
        Deps {
            code_intel: Some(self.code_intel.clone()),
            ..self.deps_with_tools()
        }
    }

    /// `deps` with the [`FakeFleet`] wired in.
    pub fn deps_with_fleet(&self) -> Deps {
        Deps {
            fleet: self.fleet.clone(),
            ..self.deps()
        }
    }

    pub fn deps(&self) -> Deps {
        Deps {
            host: self.host.clone(),
            git: self.git.clone(),
            agents: self.agents.clone(),
            store: self.store.clone(),
            secrets: self.secrets.clone(),
            clock: self.clock.clone(),
            grouper: self.grouper.clone(),
            tools: None,
            claude_home: self.claude_home.path().to_path_buf(),
            token_status: Some(self.token_status.clone()),
            device_login: self.device_login.clone(),
            worktree_lease: self.worktree_lease.clone(),
            account: self.account.clone(),
            account_client_id: None,
            account_cloud_url: None,
            commands: self.commands.clone(),
            terminals: self.terminals.clone(),
            data_dir: self.data_dir.path().to_path_buf(),
            code_intel: None,
            fleet: Arc::new(theodore_ports::NoFleet),
            team: Arc::new(theodore_ports::NoTeam),
            automation: Arc::new(theodore_ports::NoAutomation),
        }
    }

    /// `deps` with the [`FakeTeam`] wired in.
    pub fn deps_with_team(&self) -> Deps {
        Deps {
            team: self.team.clone(),
            ..self.deps()
        }
    }
}

/// A fresh set of fakes wired to one sample PR: one file, two hunks (so
/// "viewed" only flips once both are read).
pub fn fixtures() -> Fixtures {
    let base = Sha::new("base000");
    let head = Sha::new("head111");
    let revision = two_hunk_revision(&base, &head, "src/lib.rs");
    Fixtures {
        clock: FakeClock::new(1_000_000),
        store: FakeStore::new(),
        host: FakeHost::new(),
        git: FakeGit::new(head, revision),
        agents: FakeAgent::new(),
        secrets: FakeSecrets::new(),
        grouper: FakeGrouper::new(Grouping {
            rev: Sha::new("head111"),
            groups: vec![],
            in_progress: false,
        }),
        token_status: FakeTokenStatus::new(TokenSource::Keychain),
        device_login: FakeDeviceLogin::new(),
        worktree_lease: FakeWorktreeLease::new(),
        account: FakeAccount::new(),
        claude_home: Arc::new(tempfile::tempdir().expect("tempdir")),
        commands: FakeCommands::new(),
        terminals: FakeTerminals::new(),
        data_dir: Arc::new(tempfile::tempdir().expect("tempdir")),
        tools: FakeRunTools::new(),
        code_intel: FakeCodeIntel::new(),
        fleet: FakeFleet::new(),
        team: FakeTeam::new(),
    }
}

pub fn line_ctx(old_no: u32, new_no: u32, text: &str) -> theodore_domain::DiffLine {
    theodore_domain::DiffLine {
        kind: LineKind::Ctx,
        text: text.into(),
        old_no: Some(old_no),
        new_no: Some(new_no),
    }
}

pub fn line_add(new_no: u32, text: &str) -> theodore_domain::DiffLine {
    theodore_domain::DiffLine {
        kind: LineKind::Add,
        text: text.into(),
        old_no: None,
        new_no: Some(new_no),
    }
}

pub fn make_hunk(
    path: &str,
    old_start: u32,
    old_lines: u32,
    new_start: u32,
    new_lines: u32,
    lines: Vec<theodore_domain::DiffLine>,
) -> Hunk {
    let id = theodore_domain::interdiff::hunk_id(path, &lines);
    Hunk {
        id,
        path: path.into(),
        old_start,
        old_lines,
        new_start,
        new_lines,
        header: String::new(),
        lines,
    }
}

/// One file with two independent hunks.
pub fn two_hunk_revision(base: &Sha, head: &Sha, path: &str) -> Revision {
    let h1 = make_hunk(
        path,
        1,
        1,
        1,
        2,
        vec![line_ctx(1, 1, "a"), line_add(2, "b1")],
    );
    let h2 = make_hunk(
        path,
        10,
        1,
        11,
        2,
        vec![line_ctx(10, 11, "z"), line_add(12, "b2")],
    );
    let file = FileDiff {
        path: path.into(),
        old_path: None,
        status: FileStatus::Modified,
        similarity: None,
        old_mode: None,
        new_mode: None,
        flags: vec![],
        additions: 2,
        deletions: 0,
        hunks: vec![h1, h2],
    };
    Revision {
        base: base.clone(),
        head: head.clone(),
        files: vec![file],
    }
}

pub fn hunk_ids(rev: &Revision) -> Vec<HunkId> {
    rev.hunks().map(|h| h.id.clone()).collect()
}

pub fn sample_pr_ref(owner: &str, repo: &str, number: u64) -> PrRef {
    PrRef {
        repo: theodore_domain::RepoRef {
            host: theodore_domain::HostKind::Github,
            owner: owner.into(),
            name: repo.into(),
        },
        number,
        host_id: Some(format!("node-{number}")),
    }
}

pub fn sample_person(login: &str) -> Person {
    Person {
        login: login.into(),
        name: None,
        avatar_url: None,
    }
}

pub fn sample_pr_summary(pr_ref: &PrRef, head: &Sha) -> PrSummary {
    PrSummary {
        pr: pr_ref.clone(),
        title: "Sample PR".into(),
        author: sample_person("author"),
        state: PrState::Open,
        base_ref: "main".into(),
        head_ref: "feature".into(),
        head_sha: head.clone(),
        additions: 2,
        deletions: 0,
        changed_files: 1,
        reasons: vec![],
        checks: CheckRollup::None,
        approvals: 0,
        required_approvals: Some(1),
        updated_at: 0,
        url: format!(
            "https://github.com/{}/{}/pull/{}",
            pr_ref.repo.owner, pr_ref.repo.name, pr_ref.number
        ),
        review_decision: None,
        conflicts: false,
        created_at: None,
        stack: None,
    }
}

pub fn sample_pr_detail(pr_ref: &PrRef, base: &Sha, head: &Sha) -> PrDetail {
    PrDetail {
        summary: sample_pr_summary(pr_ref, head),
        body: "body".into(),
        base_sha: base.clone(),
        commits: vec![],
        checks: vec![],
        reviewers: vec![],
        assignees: vec![],
        labels: vec![],
        threads: vec![],
        viewed: vec![],
    }
}

pub fn sample_grouping(rev: &Sha, revision: &Revision) -> Grouping {
    Grouping {
        rev: rev.clone(),
        groups: vec![Group {
            id: GroupId::new("g1"),
            title: "All changes".into(),
            why: "sample".into(),
            kind: GroupKind::Normal,
            risk: None,
            check: vec![],
            hunks: hunk_ids(revision),
            outliers: vec![],
        }],
        in_progress: false,
    }
}

pub fn sample_anchor(path: &str, line: u32) -> Anchor {
    Anchor {
        rev: Sha::new("head111"),
        path: path.into(),
        side: Side::New,
        line,
        start_line: None,
        start_side: None,
    }
}

/// The product events emitted on this thread while the guard lives, in
/// order, as (event, properties), and the account changes telemetry was
/// told of as `identity`. `#[tokio::test]` runs the core there.
#[cfg(test)]
#[derive(Clone, Default)]
pub struct ProductLog(Arc<Mutex<Vec<(String, serde_json::Value)>>>);

#[cfg(test)]
impl ProductLog {
    /// The properties of every `event` so far.
    pub fn named(&self, event: &str) -> Vec<serde_json::Value> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == event)
            .map(|(_, props)| props.clone())
            .collect()
    }
}

#[cfg(test)]
impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for ProductLog {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _ctx: tracing_subscriber::layer::Context<'_, S>,
    ) {
        let target = event.metadata().target();
        #[derive(Default)]
        struct Fields {
            event: String,
            props: String,
            signed_in: Option<bool>,
        }
        impl tracing::field::Visit for Fields {
            fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
                if field.name() == "signed_in" {
                    self.signed_in = Some(value);
                }
            }
            fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                if field.name() == "event" {
                    self.event = value.to_string();
                }
            }
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if field.name() == "props" {
                    self.props = format!("{value:?}");
                }
            }
        }
        let mut fields = Fields::default();
        if target == theodore_telemetry::IDENTITY_TARGET {
            event.record(&mut fields);
            let props = serde_json::json!({ "signed_in": fields.signed_in });
            self.0.lock().unwrap().push(("identity".into(), props));
            return;
        }
        if target != theodore_telemetry::product::TARGET {
            return;
        }
        event.record(&mut fields);
        let props = serde_json::from_str(&fields.props).expect("props are json");
        self.0.lock().unwrap().push((fields.event, props));
    }
}

/// `tracing` caches whether anyone wants an event at its call site, and
/// parallel tests' short-lived subscribers race on that cache: a capture
/// could lose an event. One subscriber that always lives keeps it "yes".
#[cfg(test)]
fn keep_call_sites_interested() {
    static ALWAYS_INTERESTED: std::sync::Once = std::sync::Once::new();
    ALWAYS_INTERESTED.call_once(|| {
        let _ = tracing::subscriber::set_global_default(tracing_subscriber::registry());
    });
}

/// Every log line while capturing: `message field=value …`.
#[cfg(test)]
#[derive(Clone, Default)]
pub struct LineLog(Arc<Mutex<Vec<String>>>);

#[cfg(test)]
impl LineLog {
    /// The lines containing `needle`.
    pub fn matching(&self, needle: &str) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|l| l.contains(needle))
            .cloned()
            .collect()
    }
}

#[cfg(test)]
impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for LineLog {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _ctx: tracing_subscriber::layer::Context<'_, S>,
    ) {
        struct Line(String);
        impl tracing::field::Visit for Line {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0 += &format!(" {}={value:?}", field.name());
            }
        }
        let mut line = Line(String::new());
        event.record(&mut line);
        self.0.lock().unwrap().push(line.0);
    }
}

/// Records log lines until the guard drops.
#[cfg(test)]
pub fn capture_lines() -> (LineLog, tracing::subscriber::DefaultGuard) {
    use tracing_subscriber::layer::SubscriberExt as _;
    keep_call_sites_interested();
    let log = LineLog::default();
    let subscriber = tracing_subscriber::registry().with(log.clone());
    (log, tracing::subscriber::set_default(subscriber))
}

/// Records product events until the guard drops.
#[cfg(test)]
pub fn capture_product() -> (ProductLog, tracing::subscriber::DefaultGuard) {
    use tracing_subscriber::layer::SubscriberExt as _;
    keep_call_sites_interested();
    let log = ProductLog::default();
    let subscriber = tracing_subscriber::registry().with(log.clone());
    (log, tracing::subscriber::set_default(subscriber))
}
