//! A space's real git state, by observation (docs/spaces.md "Agents run any
//! git command"). The agent may commit, switch branches, rebase, push and
//! open or merge PRs itself; nothing here is told about it. After every turn
//! and on the poller's sweep Theodore reads the worktree (branch, `HEAD`,
//! upstream, ahead/behind), asks the remote and the host only when that
//! changed (or every [`REMOTE_EVERY_MS`]), and derives the phase:
//!
//! ```text
//! observe_worktree ─▶ same as Space.git? ─yes─▶ (remote due? ─no─▶ stop)
//!                          │no                       │yes
//!                          ▼                         ▼
//!              follow a new branch name      remote_tip (ls-remote)
//!                          │                         │
//!                          └──────────┬──────────────┘
//!                      no PR yet & on the remote ─▶ find_open_pr ─▶ link it
//!                                     ▼
//!                      derive_phase ─▶ Space.git (written only when it changed)
//! ```

use std::path::Path;

use theodore_contract::{Space, SpaceGit, SpaceGitPhase, SpaceStatus, models};
use theodore_domain::{HostKind, Millis, PrState};
use theodore_ports::{GitError, NewAction, SyncActionCode, WorktreeObservation};

use crate::core::Core;
use crate::usecases::spaces::is_valid_branch;

/// How often a quiet space's remote (`ls-remote`, PR lookup) is asked again.
pub(crate) const REMOTE_EVERY_MS: i64 = 10 * 60 * 1000;

/// What the remote said about the subject branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Remote {
    /// Asked: the branch is there (`true`) or not (`false`).
    Known(bool),
    /// Not asked, or unreachable (offline, a local folder).
    Unknown,
}

/// The phase of the space's branch. Pure: a PR's state wins, then what the
/// remote says, then what the local config implies.
pub(crate) fn derive_phase(
    pr: Option<PrState>,
    remote: &Remote,
    has_upstream: bool,
    previous: Option<&SpaceGit>,
) -> SpaceGitPhase {
    match pr {
        Some(PrState::Merged) => return SpaceGitPhase::Merged,
        Some(PrState::Closed) => return SpaceGitPhase::Closed,
        Some(PrState::Open | PrState::Draft) => return SpaceGitPhase::PrOpen,
        None => {}
    }
    match remote {
        Remote::Known(true) => SpaceGitPhase::Pushed,
        Remote::Known(false) => SpaceGitPhase::Draft,
        // Nothing fresh: what was known, else what the config implies.
        Remote::Unknown => match previous {
            Some(p) if matches!(p.phase, SpaceGitPhase::Pushed) => SpaceGitPhase::Pushed,
            _ if has_upstream => SpaceGitPhase::Pushed,
            _ => SpaceGitPhase::Draft,
        },
    }
}

/// Everything one observation learned, to fold into [`SpaceGit`].
pub(crate) struct Facts<'a> {
    pub space: &'a Space,
    pub obs: &'a WorktreeObservation,
    pub remote: Remote,
    /// The remote branch's tip when `remote` is `Known(true)`.
    pub remote_tip: Option<theodore_domain::Sha>,
    pub pr: Option<PrState>,
    pub now: Millis,
}

/// The new [`SpaceGit`]. Pure.
pub(crate) fn build_git(facts: &Facts<'_>) -> SpaceGit {
    let Facts {
        space,
        obs,
        remote,
        remote_tip,
        pr,
        now,
    } = facts;
    let previous = space.git.as_ref();
    let on_base = obs.branch.as_deref() == Some(space.base.as_str());
    // Remote facts carry over while the remote isn't asked, but not onto
    // another branch: they were about the old one.
    let same_branch = previous.is_some_and(|p| p.branch == obs.branch);
    let (tip, was_pushed) = match remote {
        Remote::Known(true) => (remote_tip.clone(), true),
        Remote::Known(false) => (None, previous.is_some_and(|p| same_branch && p.was_pushed)),
        Remote::Unknown if same_branch => previous
            .map(|p| (p.remote_tip.clone(), p.was_pushed))
            .unwrap_or((None, false)),
        Remote::Unknown => (None, false),
    };
    let remote_deleted = matches!(remote, Remote::Known(false)) && was_pushed;
    let was_pushed = was_pushed || matches!(remote, Remote::Unknown) && obs.upstream.is_some();
    let mut phase = derive_phase(
        *pr,
        remote,
        obs.upstream.is_some(),
        previous.filter(|_| same_branch || obs.branch.is_none()),
    );
    // A detached HEAD says nothing about the branch: keep its phase.
    if obs.branch.is_none()
        && pr.is_none()
        && matches!(remote, Remote::Unknown)
        && let Some(p) = previous
    {
        phase = p.phase;
    }
    // The counts git couldn't give are 0/0 when the remote's tip is `HEAD`.
    let level = tip.as_ref() == Some(&obs.head);
    let (ahead, behind) = match (obs.ahead, obs.behind) {
        (None, None) if level => (Some(0), Some(0)),
        other => other,
    };
    SpaceGit {
        branch: obs.branch.clone(),
        head: obs.head.clone(),
        upstream: obs.upstream.clone(),
        ahead,
        behind,
        remote_tip: tip,
        was_pushed,
        remote_deleted,
        on_base,
        phase,
        observed_at: *now,
    }
}

/// The branch the space's own name should become: the one the agent is on,
/// while Theodore has shipped nothing and no PR is linked (so no name of
/// Theodore's is out there to keep), never the base.
pub(crate) fn followed_branch(space: &Space, obs: &WorktreeObservation) -> Option<String> {
    let branch = obs.branch.as_deref()?;
    (branch != space.branch
        && branch != space.base
        && space.shipped.is_none()
        && space.pr.is_none()
        && space.fork_sha.is_none()
        && is_valid_branch(branch))
    .then(|| branch.to_string())
}

/// The record changed in anything but when it was looked at.
pub(crate) fn same_git(a: &SpaceGit, b: &SpaceGit) -> bool {
    SpaceGit {
        observed_at: b.observed_at,
        ..a.clone()
    } == *b
}

impl Core {
    /// Reads the space's worktree and, when git or the remote changed,
    /// records it (`Space::git`), follows a branch the agent made, and links
    /// a PR it opened. Never writes to the worktree, never pushes. Quiet
    /// (no row write, no network) when nothing changed since the last look.
    /// `force`: the remote is asked now (a turn just ended).
    pub(crate) async fn observe_space_git(&self, id: &str, force: bool) {
        let Ok(space) = self.space_row(id).await else {
            return;
        };
        if matches!(space.status, SpaceStatus::Archived | SpaceStatus::Running) {
            return;
        }
        let wt = Path::new(&space.worktree);
        let obs = match self.0.deps.git.observe_worktree(wt).await {
            Ok(obs) => obs,
            Err(GitError::NotAWorktree(_) | GitError::Unsupported(_)) => return,
            Err(e) => {
                tracing::debug!(space = %space.id, error = %e, "couldn't observe the worktree");
                return;
            }
        };
        let now = self.0.deps.clock.now();
        let prev = space.git.as_ref();
        let local_same = prev.is_some_and(|p| {
            p.branch == obs.branch
                && p.head == obs.head
                && p.upstream == obs.upstream
                // The record may hold 0/0 that git itself couldn't count.
                && (obs.ahead.is_none() || p.ahead == obs.ahead)
                && (obs.behind.is_none() || p.behind == obs.behind)
        });
        let due = {
            let checked = self
                .0
                .git_remote_checked
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            checked
                .get(&space.id)
                .is_none_or(|at| now - at >= REMOTE_EVERY_MS)
        };
        let follow = followed_branch(&space, &obs);
        // The branch the remote is asked about: the checked-out one, else
        // what Theodore shipped or opened under its own name.
        let subject = match &obs.branch {
            Some(b) => Some(b.clone()),
            None => (space.shipped.is_some() || space.pr.is_some()).then(|| space.branch.clone()),
        };
        let ask_remote = subject.is_some() && (force || !local_same || due);
        if local_same && !ask_remote && follow.is_none() {
            return;
        }

        let mut remote = Remote::Unknown;
        let mut remote_tip = None;
        if let (true, Some(branch)) = (ask_remote, &subject)
            && let Ok(project) = self.space_project(&space).await
            && project.repo.host != HostKind::Local
            && self.host_online()
            && let Ok(repo) = self.space_repo_offline(&space).await
        {
            match self
                .0
                .deps
                .git
                .remote_tip(&repo, &project.repo, branch)
                .await
            {
                Ok(tip) => {
                    remote = Remote::Known(tip.is_some());
                    remote_tip = tip;
                    self.0
                        .git_remote_checked
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .insert(space.id.clone(), now);
                }
                Err(e) => {
                    tracing::debug!(space = %space.id, error = %e, "couldn't ask the remote");
                }
            }
        }

        // A PR the agent opened is the space's PR.
        let mut linked = space.pr.clone();
        if linked.is_none()
            && matches!(remote, Remote::Known(true))
            && let Some(branch) = &subject
            && let Ok(project) = self.space_project(&space).await
            && let Ok(Some(pr_ref)) = self.0.deps.host.find_open_pr(&project.repo, branch).await
        {
            self.space_pr_opened(&space.id, &pr_ref).await;
            linked = Some(pr_ref.id());
        }
        let pr = match &linked {
            Some(pr) => self.pr_state(pr).await,
            None => None,
        };

        let mut seen = space.clone();
        seen.pr = linked.clone();
        let git = build_git(&Facts {
            space: &seen,
            obs: &obs,
            remote,
            remote_tip,
            pr,
            now,
        });
        let mut patch = serde_json::Map::new();
        if prev.is_none_or(|p| !same_git(p, &git)) {
            patch.insert("git".into(), serde_json::json!(git));
        }
        if let Some(branch) = &follow {
            tracing::info!(
                space = %space.id,
                from = %space.branch,
                to = %branch,
                "the agent works on a branch of its own: the space follows it"
            );
            patch.insert("branch".into(), serde_json::json!(branch));
        }
        if patch.is_empty() {
            return;
        }
        patch.insert("updated_at".into(), serde_json::json!(now));
        let _ = self
            .apply(vec![NewAction {
                model: models::SPACE.into(),
                model_id: space.id.clone(),
                action: SyncActionCode::C,
                data: Some(serde_json::Value::Object(patch)),
            }])
            .await;
    }

    /// The poller's pass: every live local space, the cheap local read each
    /// (docs/spaces.md "Agents run any git command").
    pub(crate) async fn observe_spaces_git(&self) {
        let Ok(spaces) = self.local_spaces(None).await else {
            return;
        };
        for space in spaces {
            if !matches!(space.status, SpaceStatus::Archived | SpaceStatus::Running) {
                self.observe_space_git(&space.id, false).await;
            }
        }
    }
}
