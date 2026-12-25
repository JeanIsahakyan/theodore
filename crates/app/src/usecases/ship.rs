//! Shipping a space (docs/spaces.md §1, §6, §12): its checkpoints squashed
//! into one commit authored by the user, then
//!
//! ```text
//! host project   Open PR ─▶ push <login>/<slug> ─▶ outbox create_space_pr ─▶ space.pr
//!                Push    ─▶ one more commit on the PR branch (never forced)
//! local folder   Merge locally ─▶ git merge into the checked-out branch
//!                Keep as branch ─▶ refs/heads/<branch> in the folder, nothing else
//! ```
//!
//! and, once the change is done (PR merged, merged locally, kept as a
//! branch), archived after `spaces.auto_archive_days` — unless a merged
//! PR's space continues on a new branch (`space_pr.rs`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use theodore_contract::{
    Ephemeral, Project, ShipAction, ShipKind, ShipSpaceRequest, Space, SpaceShipped, SpaceStatus,
    ToastLevel, models,
};
use theodore_domain::{HostKind, PrRef, PrState, PrSummary, RepoRef, Sha};
use theodore_ports::{
    GitError, Identity, NewAction, NewPr, SpaceCommit, SyncActionCode, shipped_ref,
};

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// Days a done space waits before archiving itself (0 = never). Read per
/// the space's project: a `project:<id>` override, else the `user` value
/// (`settings.rs`); so is `AUTO_ARCHIVE_MERGED_KEY`.
pub(crate) const AUTO_ARCHIVE_KEY: &str = "spaces.auto_archive_days";
pub(crate) const DEFAULT_AUTO_ARCHIVE_DAYS: f64 = 7.0;
/// Whether a space whose PR merged archives itself at all (default on);
/// off keeps it a normal space until you archive it (docs/spaces.md §7).
pub(crate) const AUTO_ARCHIVE_MERGED_KEY: &str = "spaces.auto_archive_merged";
const DAY_MS: f64 = 86_400_000.0;
/// Subject line limit for the squashed commit / PR title.
const TITLE_CHARS: usize = 72;

/// Outbox payload of `create_space_pr`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateSpacePrPayload {
    pub space: String,
    pub repo: RepoRef,
    pub pr: NewPr,
}

impl Core {
    /// Open PR / Push / Merge locally / Keep as branch. Returns the space
    /// as it is now; an opened PR lands on `space.pr` once the outbox item
    /// runs.
    pub async fn ship_space(&self, req: ShipSpaceRequest) -> AppResult<Space> {
        self.ship_space_as(req, None, None).await
    }

    /// `ship_space` asked for by the agent of the turn `turn` (the `ship`
    /// tool): the space is running that very turn, which doesn't block it.
    pub(crate) async fn ship_space_as(
        &self,
        req: ShipSpaceRequest,
        turn: Option<&str>,
        body: Option<String>,
    ) -> AppResult<Space> {
        let how = crate::usecases::telemetry::wire_str(&req.action);
        let space = req.space.clone();
        let result = self.ship_space_inner(req, turn, body).await;
        match &result {
            Ok(shipped) => {
                theodore_telemetry::product(theodore_telemetry::ProductEvent::SpaceShipped { how });
                let pr_url = shipped
                    .pr
                    .as_ref()
                    .and_then(|pr| crate::usecases::team_review::pr_url(&pr.0));
                self.team_audit_space(
                    shipped,
                    theodore_domain::team::AuditKind::Shipped,
                    pr_url,
                    None,
                )
                .await;
            }
            Err(e) => {
                if !e.is_expected() {
                    tracing::warn!(
                        error.code = e.code(),
                        how,
                        error = %e,
                        "shipping a space failed"
                    );
                }
                // Refused or failed alike, the agent hears why next turn —
                // when it wasn't its own `ship` call, whose result says so.
                if turn.is_none() {
                    self.note_space_error_by_id(
                        &space,
                        e.code(),
                        &format!("ship ({how}) failed: {e}"),
                    )
                    .await;
                }
            }
        }
        result
    }

    async fn ship_space_inner(
        &self,
        req: ShipSpaceRequest,
        turn: Option<&str>,
        body_override: Option<String>,
    ) -> AppResult<Space> {
        let guard = self.0.ship_lock.lock().await;
        let mut space = self.space_row(&req.space).await?;
        let own_turn = turn.is_some() && space.run.as_deref() == turn;
        match space.status {
            SpaceStatus::Running if own_turn => {}
            SpaceStatus::Running => {
                return Err(AppError::Invalid(
                    "the agent is still working; stop it or wait for the turn to end".into(),
                ));
            }
            SpaceStatus::Archived => {
                return Err(AppError::Invalid("this space is archived".into()));
            }
            SpaceStatus::Idle | SpaceStatus::Failed => {}
        }
        if space.updating.is_some() {
            return Err(AppError::Invalid(
                "finish or abort the update from base first; nothing half-merged ships".into(),
            ));
        }
        let project = self
            .project_row(&space.project)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("project {}", space.project)))?;
        let folder = project.path.clone().map(PathBuf::from);
        match (req.action, &folder) {
            (ShipAction::OpenPr | ShipAction::OpenDraftPr | ShipAction::Push, Some(_)) => {
                return Err(AppError::Invalid(
                    "a local folder has no host to open a PR on; merge locally or keep it as a branch"
                        .into(),
                ));
            }
            (ShipAction::MergeLocally | ShipAction::KeepBranch, None) => {
                return Err(AppError::Invalid(
                    "a host project ships as a pull request".into(),
                ));
            }
            _ => {}
        }

        let repo_path = self.ensure_project_cache(&project).await?;
        // Edits made by hand in the worktree since the last turn ship too.
        // A checkpoint is a snapshot (docs/spaces.md §6): its tree is what
        // ships, whatever the agent committed itself or left uncommitted.
        let mut worktree_head = space.worktree_head.clone();
        let head = if Path::new(&space.worktree).exists() {
            let saved = self
                .0
                .deps
                .git
                .space_checkpoint(
                    Path::new(&space.worktree),
                    &space.id,
                    &format!("{}: edits before shipping", space.name),
                )
                .await;
            match saved {
                Ok(cp) => {
                    self.note_checkpoint(&space.id);
                    worktree_head = Some(cp.head);
                    cp.sha
                }
                // Its `.git` is gone: the last checkpoint is what ships.
                Err(GitError::NotAWorktree(_)) => space.head_sha.clone(),
                // A rebase or conflict mid-way: nothing half-done ships.
                Err(e) => return Err(e.into()),
            }
        } else {
            space.head_sha.clone()
        };
        // The agent (or you) may have merged the base into the worktree
        // since `base_sha` was recorded, with no Update to tell Theodore:
        // the squash then sits on that merge-base, not on the stale one,
        // or the host sees the base's own commits as this change's and
        // reports conflicts (docs/spaces.md §6 "The agent merged the base
        // in").
        let base_moved = self.base_merged_in(&space, &repo_path, &head).await;
        let mut patch = serde_json::Map::new();
        if head != space.head_sha {
            patch.insert("head_sha".into(), serde_json::json!(head));
            patch.insert("worktree_head".into(), serde_json::json!(worktree_head));
        }
        if let Some(base) = &base_moved {
            tracing::info!(
                space = %space.id,
                base = %space.base,
                from = %space.base_sha,
                to = %base,
                "the worktree has the base's newer commits: shipping onto them"
            );
            patch.insert("base_sha".into(), serde_json::json!(base));
            space.base_sha = base.clone();
        }
        if !patch.is_empty() {
            self.apply(vec![
                self.patch(&space.id, serde_json::Value::Object(patch)),
            ])
            .await?;
        }
        if head == space.base_sha {
            return Err(AppError::Invalid(
                "nothing to ship yet: the space has no changes".into(),
            ));
        }
        let author = self.ship_author(&repo_path, &project).await?;

        match req.action {
            ShipAction::OpenPr | ShipAction::OpenDraftPr => {
                if space.pr.is_some() {
                    return Err(AppError::Invalid(
                        "this space already has a PR; Push sends new turns to it".into(),
                    ));
                }
                // After a Continue, what the turns since changed; else the goal.
                let about = self.round_about(&space, &project, &repo_path, &head).await;
                let title = title_or(req.title.as_deref(), &about);
                let message = commit_message(&title, &about.goal);
                let shipped = self
                    .push_squashed(&space, &project, &repo_path, &head, &message, &author)
                    .await?;
                // On record before the fill, which can take a minute: quit
                // now and a retry finds its own push, not a branch name taken.
                self.apply(vec![
                    self.patch(&space.id, serde_json::json!({ "shipped": shipped })),
                ])
                .await?;
                // The repo's PR template when it has one, and a link back.
                let closes = self.issue_to_close(&space, &project.repo).await;
                let body = self
                    .space_pr_body(
                        &about,
                        &repo_path,
                        &head,
                        pr_body(&title, &about.goal),
                        closes,
                        body_override,
                    )
                    .await;
                let payload = CreateSpacePrPayload {
                    space: space.id.clone(),
                    repo: project.repo.clone(),
                    pr: NewPr {
                        head: space.branch.clone(),
                        base: space.base.clone(),
                        title,
                        body,
                        draft: req.action == ShipAction::OpenDraftPr,
                    },
                };
                self.apply_with_outbox(vec![], "create_space_pr", to_json(&payload)?)
                    .await?;
            }
            ShipAction::Push => {
                // Automation's `push` pushes to the branch with no PR
                // (docs/spaces.md "Started by automation").
                let pr = space.pr.clone();
                if pr.is_none() && !crate::usecases::space_source::pushes_without_pr(&space) {
                    return Err(AppError::Invalid("open a PR before pushing".into()));
                }
                if space.shipped.as_ref().is_some_and(|s| s.head == head) {
                    return Err(AppError::Invalid("nothing new to push".into()));
                }
                let title = match req.title.as_deref().map(str::trim) {
                    Some(t) if !t.is_empty() => t.to_string(),
                    _ => self.push_title(&space, &project, &repo_path, &head).await,
                };
                let shipped = self
                    .push_squashed(&space, &project, &repo_path, &head, &title, &author)
                    .await?;
                self.apply(vec![
                    self.patch(&space.id, serde_json::json!({ "shipped": shipped })),
                ])
                .await?;
                if let Some(pr) = pr
                    && let Some(pr_ref) = self.pr_ref(&pr).await
                {
                    self.refresh_pr(&pr, &pr_ref).await;
                }
            }
            ShipAction::MergeLocally | ShipAction::KeepBranch => {
                let folder = folder.expect("checked above");
                let title = title_or(req.title.as_deref(), &space);
                self.ship_locally(
                    &space,
                    &folder,
                    &repo_path,
                    &head,
                    &commit_message(&title, &space.goal),
                    &author,
                    req.action,
                )
                .await?;
            }
        }
        let shipped = self.space_row(&space.id).await?;
        if base_moved.is_some() {
            // The space's diff follows the new base: the base's commits
            // stop showing as this change's.
            drop(guard);
            if let Err(e) = self
                .space_review(theodore_contract::SpaceReviewRequest {
                    space: space.id.clone(),
                    group: false,
                })
                .await
            {
                tracing::warn!(space = %space.id, error = %e, "diff refresh after the ship failed");
            }
        }
        Ok(shipped)
    }

    /// The squashed commit pushed to `space.branch`, never forced:
    ///
    /// | last ship | remote branch | new commit |
    /// | --- | --- | --- |
    /// | none | absent | `base` + head's tree |
    /// | none | exists, at the space's own last squash | as `s` = that squash |
    /// | none | exists | refused: the name is taken |
    /// | `s` | at `s.sha` or absent | `s.sha` + head's tree |
    /// | `s` | moved to `t` | `t` + the turns since `s.head` (3-way) |
    ///
    /// Nothing new since `s` (a retried Open PR) pushes nothing.
    /// `space.base_sha` is the base as this ship moved it
    /// (`base_merged_in`): when the worktree merged the base's newer
    /// commits in, the new commit gets that merge-base as a second parent
    /// (`merge_parent`), so the push stays a fast-forward of `s` and the
    /// host's merge-base moves with it.
    ///
    /// A space adopted from an existing branch or PR (`Space::fork_sha`,
    /// docs/spaces.md §3 "New space from an issue/branch/PR") never has a
    /// `none`: its fork point stands in for `s` from the very first ship,
    /// so the squash lands on top of it (or 3-ways past it, if the branch
    /// moved on since) instead of being refused as "already exists".
    async fn push_squashed(
        &self,
        space: &Space,
        project: &Project,
        repo_path: &Path,
        head: &Sha,
        message: &str,
        author: &Identity,
    ) -> AppResult<SpaceShipped> {
        let git = &self.0.deps.git;
        let tip = git
            .remote_branch(repo_path, &project.repo, &space.branch)
            .await?;
        let synthetic = space.fork_sha.as_ref().map(|fork_sha| SpaceShipped {
            how: ShipKind::Pr,
            branch: space.branch.clone(),
            sha: fork_sha.clone(),
            head: fork_sha.clone(),
            pushes: 0,
            at: space.created_at,
        });
        let last = space
            .shipped
            .as_ref()
            .filter(|s| s.how == ShipKind::Pr)
            .or(synthetic.as_ref());
        // Quit between a push and writing `shipped`: the tip is this space's
        // own squash, and new turns go on top of it.
        let interrupted = match (last, &tip) {
            (None, Some(t))
                if git
                    .resolve_ref(repo_path, &shipped_ref(&space.id))
                    .await
                    .is_ok_and(|own| &own == t) =>
            {
                let same = git.same_tree(repo_path, t, head).await.unwrap_or(false);
                Some(SpaceShipped {
                    how: ShipKind::Pr,
                    branch: space.branch.clone(),
                    sha: t.clone(),
                    head: if same { head.clone() } else { t.clone() },
                    pushes: 1,
                    at: space.created_at,
                })
            }
            _ => None,
        };
        let last = last.or(interrupted.as_ref());
        let commit = |parent: &Sha, replay_from: Option<Sha>| SpaceCommit {
            head: head.clone(),
            parent: parent.clone(),
            replay_from,
            merge_parent: merge_parent(parent, space),
            message: message.to_string(),
            author: author.clone(),
        };
        let (sha, push) = match (last, &tip) {
            (None, Some(_)) => {
                return Err(AppError::Invalid(format!(
                    "a branch named {} already exists on the host; nothing was pushed",
                    space.branch
                )));
            }
            (None, None) => (
                git.space_commit(repo_path, &space.id, &commit(&space.base_sha, None))
                    .await?,
                true,
            ),
            (Some(s), tip) if &s.head == head => (s.sha.clone(), tip.as_ref() != Some(&s.sha)),
            (Some(s), None) => (
                git.space_commit(repo_path, &space.id, &commit(&s.sha, None))
                    .await?,
                true,
            ),
            (Some(s), Some(t)) if t == &s.sha => (
                git.space_commit(repo_path, &space.id, &commit(&s.sha, None))
                    .await?,
                true,
            ),
            (Some(s), Some(t)) => (
                git.space_commit(repo_path, &space.id, &commit(t, Some(s.head.clone())))
                    .await
                    .map_err(refused)?,
                true,
            ),
        };
        if push {
            git.push_branch(repo_path, &project.repo, &sha, &space.branch)
                .await
                .map_err(refused)?;
        }
        Ok(SpaceShipped {
            how: ShipKind::Pr,
            branch: space.branch.clone(),
            sha,
            head: head.clone(),
            pushes: last.map_or(0, |s| s.pushes) + u32::from(push),
            at: self.0.deps.clock.now(),
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn ship_locally(
        &self,
        space: &Space,
        folder: &Path,
        repo_path: &Path,
        head: &Sha,
        message: &str,
        author: &Identity,
        action: ShipAction,
    ) -> AppResult<SpaceShipped> {
        let git = &self.0.deps.git;
        // A merge into the parent space wrote no commit to build on.
        let last = space
            .shipped
            .as_ref()
            .filter(|s| s.how != ShipKind::MergedIntoParent);
        if last.is_some_and(|s| &s.head == head) {
            return Err(AppError::Invalid(
                "this space was already shipped; there are no new turns".into(),
            ));
        }
        // After an earlier ship the next commit builds on it, so a second
        // merge only brings the turns since.
        let parent = last.map_or(&space.base_sha, |s| &s.sha);
        let sha = git
            .space_commit(
                repo_path,
                &space.id,
                &SpaceCommit {
                    head: head.clone(),
                    parent: parent.clone(),
                    replay_from: None,
                    merge_parent: merge_parent(parent, space),
                    message: message.to_string(),
                    author: author.clone(),
                },
            )
            .await?;
        let (how, branch) = if action == ShipAction::MergeLocally {
            git.merge_into_folder(
                folder,
                repo_path,
                &space.id,
                &format!("Merge space {}", space.name),
            )
            .await
            .map_err(refused)?;
            let branch = git
                .working_state(folder)
                .await
                .ok()
                .and_then(|w| w.current_branch)
                .unwrap_or_default();
            (ShipKind::MergedLocally, branch)
        } else {
            git.write_folder_branch(folder, repo_path, &space.id, &space.branch)
                .await
                .map_err(refused)?;
            (ShipKind::Branch, space.branch.clone())
        };
        let now = self.0.deps.clock.now();
        let shipped = SpaceShipped {
            how,
            branch,
            sha,
            head: head.clone(),
            pushes: last.map_or(0, |s| s.pushes) + 1,
            at: now,
        };
        self.apply(vec![self.patch(
            &space.id,
            serde_json::json!({ "shipped": shipped, "done_at": now }),
        )])
        .await?;
        Ok(shipped)
    }

    /// The user's git identity; for GitHub, failing that, the signed-in
    /// account with its noreply address.
    pub(crate) async fn ship_author(
        &self,
        repo_path: &Path,
        project: &Project,
    ) -> AppResult<Identity> {
        // A local folder's own config (a per-repo identity) counts first.
        let config_from = project.path.as_deref().map_or(repo_path, Path::new);
        self.author_identity(config_from, project.repo.host).await
    }

    /// `ship_author` for a commit pushed to an open PR (a committed
    /// suggestion, an applied fix): the PR's project's folder config when
    /// there is one, else the PR's clone.
    pub(crate) async fn pr_commit_author(
        &self,
        pr: &theodore_domain::PrId,
        repo: &RepoRef,
    ) -> AppResult<Identity> {
        let store = self.0.deps.store.clone();
        let project = tokio::task::spawn_blocking(move || store.all(models::PROJECT))
            .await
            .map_err(AppError::join)??
            .into_iter()
            .filter_map(|r| serde_json::from_value::<Project>(r.data).ok())
            .find(|p| &p.repo == repo);
        let clone = {
            let head = self.0.current_head.read().await.get(pr).cloned();
            let revisions = self.0.revisions.read().await;
            head.and_then(|h| revisions.get(&(pr.clone(), h)).map(|e| e.repo_path.clone()))
        };
        let config_from = project
            .as_ref()
            .and_then(|p| p.path.clone())
            .map(PathBuf::from)
            .or(clone)
            .ok_or_else(|| AppError::Invalid("pr is not open".into()))?;
        self.author_identity(&config_from, repo.host).await
    }

    async fn author_identity(&self, config_from: &Path, host: HostKind) -> AppResult<Identity> {
        if let Some(id) = self.0.deps.git.user_identity(config_from).await? {
            return Ok(id);
        }
        if host == HostKind::Github
            && let Ok(me) = self.0.deps.host.viewer_for(HostKind::Github).await
        {
            return Ok(Identity {
                name: me.name.clone().unwrap_or_else(|| me.login.clone()),
                email: format!("{}@users.noreply.github.com", me.login),
            });
        }
        Err(AppError::Invalid(
            "set git's user.name and user.email so the commit can be authored by you".into(),
        ))
    }

    /// The space as this round's PR is about: its goal is what the change
    /// does (`change_summary`, in English): the title, then whole
    /// sentences under it. The first round keeps its own goal when no
    /// proposal holds; after a Continue, the round's net change.
    pub(crate) async fn round_about(
        &self,
        space: &Space,
        project: &Project,
        repo_path: &Path,
        head: &Sha,
    ) -> Space {
        let Some(round) = space.rounds.last() else {
            // The first PR: what the change does, in English (the goal may
            // be in any language); the goal itself when no proposal holds.
            let summary = self
                .change_summary(space, project, repo_path, &space.base_sha, head, 0)
                .await;
            if !summary.proposed {
                return space.clone();
            }
            return Space {
                goal: summary.message(),
                ..space.clone()
            };
        };
        let summary = self
            .change_summary(space, project, repo_path, &space.base_sha, head, round.at)
            .await;
        Space {
            goal: summary.message(),
            ..space.clone()
        }
    }

    /// The default Push message: what the turns since the last push changed,
    /// net (`change_summary`) — the title, then whole sentences under it.
    async fn push_title(
        &self,
        space: &Space,
        project: &Project,
        repo_path: &Path,
        head: &Sha,
    ) -> String {
        let last = space.shipped.as_ref().filter(|s| s.how == ShipKind::Pr);
        let since = last.map_or(0, |s| s.at);
        let from = last
            .map(|s| &s.head)
            .or(space.fork_sha.as_ref())
            .unwrap_or(&space.base_sha);
        self.change_summary(space, project, repo_path, from, head, since)
            .await
            .message()
    }

    /// The issue this PR closes (`Space::issue`), unless it's closed
    /// already: the host says so, or — when the host can't say — an
    /// earlier round's PR of this space closed it as it merged.
    async fn issue_to_close(&self, space: &Space, repo: &RepoRef) -> Option<u64> {
        let n = space.issue?;
        match self.0.deps.host.get_issue(repo, n).await {
            Ok(issue) => (!issue.closed).then_some(n),
            Err(_) => space.rounds.is_empty().then_some(n),
        }
    }

    /// The outbox opened (or found) the space's PR: fetch it so it shows in
    /// Pull requests and the Inbox right away, then link it. Fetched first:
    /// a linked `space.pr` shows Merge, and Merge needs the PR's row. A
    /// failed fetch still links; `merge_space` and the sweep fetch it then.
    pub(crate) async fn space_pr_opened(&self, space: &str, pr_ref: &PrRef) {
        let pr = pr_ref.id();
        self.refresh_pr(&pr, pr_ref).await;
        let pr_url = self.pr_web_url(&pr).await;
        let _ = self
            .apply(vec![self.patch(
                space,
                serde_json::json!({
                    "pr": pr,
                    "pr_url": pr_url,
                    "updated_at": self.0.deps.clock.now(),
                }),
            )])
            .await;
        self.emit(Ephemeral::Toast {
            level: ToastLevel::Info,
            text: format!("Opened PR #{}", pr_ref.number),
        });
    }

    /// The PR's web URL, as its stored row has it (`None` until fetched).
    pub(crate) async fn pr_web_url(&self, pr: &theodore_domain::PrId) -> Option<String> {
        let data = self.get_row(models::PR, &pr.0).await.ok()??;
        data.get("url")
            .and_then(serde_json::Value::as_str)
            .filter(|u| !u.is_empty())
            .map(str::to_string)
    }

    /// `Space::pr_url` from the PR's stored row, once it's there.
    pub(crate) async fn link_pr_url(&self, space: &str, pr: &theodore_domain::PrId) {
        if let Some(url) = self.pr_web_url(pr).await {
            let _ = self
                .apply(vec![
                    self.patch(space, serde_json::json!({ "pr_url": url })),
                ])
                .await;
        }
    }

    /// Marks spaces done once their PR merged, and archives done spaces
    /// after `spaces.auto_archive_days` (0 = never) — once nothing is
    /// left in them: not while a turn runs, a message waits in the queue,
    /// a sub-space is still live or turns or edits aren't shipped
    /// (docs/spaces.md §7 "Merged is not archived"). A space whose PR
    /// merged also keeps `spaces.auto_archive_merged` on. Run by the
    /// poller.
    pub(crate) async fn sweep_spaces(&self) {
        // What the agents did with git since the last sweep, seen before the
        // PR states below are read (a PR an agent opened is linked here).
        self.observe_spaces_git().await;
        let Ok(spaces) = self.local_spaces(None).await else {
            return;
        };
        // Both settings are per project (Project settings → Spaces, else
        // the user's value): resolved once per project in this sweep.
        let mut per_project: std::collections::HashMap<String, (f64, bool)> =
            std::collections::HashMap::new();
        let now = self.0.deps.clock.now();
        for space in &spaces {
            if matches!(space.status, SpaceStatus::Archived | SpaceStatus::Running) {
                continue;
            }
            let (days, archive_merged) = match per_project.get(&space.project) {
                Some(v) => *v,
                None => {
                    let v = self.auto_archive_settings(&space.project).await;
                    per_project.insert(space.project.clone(), v);
                    v
                }
            };
            let mut done_at = space.done_at;
            if done_at.is_none()
                && let Some(pr) = &space.pr
            {
                // Offline, only the host's answer would tell; the poller's
                // probe notices it's back, and the next sweep asks then.
                if let Some(pr_ref) = self.space_pr_ref(space, pr).await
                    && (self.host_online() || pr_ref.repo.host == HostKind::Local)
                    && self.pr_state(pr).await != Some(PrState::Merged)
                {
                    self.refresh_pr(pr, &pr_ref).await;
                }
                // Not if Continue moved the space to a new branch meanwhile.
                if self.pr_state(pr).await == Some(PrState::Merged)
                    && self.mark_space_done(&space.id, pr, now).await
                {
                    done_at = Some(now);
                }
            }
            let Some(done) = done_at else {
                continue;
            };
            if days <= 0.0 || ((now - done) as f64) < days * DAY_MS {
                continue;
            }
            if space.pr.is_some() && !archive_merged {
                continue;
            }
            if self.space_unsettled(space, &spaces, true).await.is_some() {
                continue;
            }
            if let Err(e) = self.archive_space(&space.id).await {
                self.note_space_error(
                    space,
                    "space.auto_archive_failed",
                    &format!("auto-archive failed: {e}"),
                );
                self.emit(Ephemeral::Toast {
                    level: ToastLevel::Warn,
                    text: format!("{}: auto-archive failed: {e}", space.name),
                });
            }
        }
    }

    /// `spaces.auto_archive_days` and `spaces.auto_archive_merged` as they
    /// apply to a project: its override, else the user's value, else the
    /// defaults (7 days, on).
    pub(crate) async fn auto_archive_settings(&self, project: &str) -> (f64, bool) {
        let days = self
            .setting_value_for_project(AUTO_ARCHIVE_KEY, project)
            .await
            .and_then(|v| v.as_f64())
            .unwrap_or(DEFAULT_AUTO_ARCHIVE_DAYS);
        let archive_merged = self
            .setting_value_for_project(AUTO_ARCHIVE_MERGED_KEY, project)
            .await
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        (days, archive_merged)
    }

    /// Why a done space isn't finished with yet, or `None` when it is
    /// (docs/spaces.md §7 "Merged is not archived"): a turn running, a
    /// message in its queue, a sub-space of it not archived, turns after
    /// the last ship, or (`edits`: a snapshot of the worktree) edits since
    /// the last checkpoint. `all` is every local space (for the children).
    pub(crate) async fn space_unsettled(
        &self,
        space: &Space,
        all: &[Space],
        edits: bool,
    ) -> Option<&'static str> {
        if space.status == SpaceStatus::Running {
            return Some("a turn is running");
        }
        if self
            .queued_messages(&space.id)
            .await
            .is_ok_and(|q| !q.is_empty())
        {
            return Some("messages wait in its queue");
        }
        if all.iter().any(|s| {
            s.status != SpaceStatus::Archived
                && s.parent.as_ref().is_some_and(|p| p.space == space.id)
        }) {
            return Some("it has live sub-spaces");
        }
        if space
            .shipped
            .as_ref()
            .is_some_and(|shipped| shipped.head != space.head_sha)
        {
            return Some("turns since the last ship aren't shipped");
        }
        if edits
            && self
                .worktree_edited_since(space, &space.head_sha)
                .await
                .unwrap_or(false)
        {
            return Some("the worktree has edits since the last checkpoint");
        }
        None
    }

    /// The host ref of a space's PR: the stored row's, else rebuilt from
    /// the project and the number (the first fetch after opening it may
    /// have failed).
    pub(crate) async fn space_pr_ref(
        &self,
        space: &Space,
        pr: &theodore_domain::PrId,
    ) -> Option<PrRef> {
        if let Some(r) = self.pr_ref(pr).await {
            return Some(r);
        }
        let number = pr.0.rsplit_once('#')?.1.parse().ok()?;
        let project = self.project_row(&space.project).await.ok()??;
        Some(PrRef {
            repo: project.repo,
            number,
            host_id: None,
        })
    }

    pub(crate) async fn pr_state(&self, pr: &theodore_domain::PrId) -> Option<PrState> {
        let data = self.get_row(models::PR, &pr.0).await.ok()??;
        serde_json::from_value::<PrSummary>(data)
            .ok()
            .map(|s| s.state)
    }

    fn patch(&self, space: &str, data: serde_json::Value) -> NewAction {
        NewAction {
            model: models::SPACE.into(),
            model_id: space.to_string(),
            action: SyncActionCode::C,
            data: Some(data),
        }
    }
}

/// After the first ship, the space's base (moved on by Update from base,
/// or by a merge the worktree made itself) as the new commit's second
/// parent: the git port leaves it out when the shipped history already has
/// it, or when the head never merged it.
fn merge_parent(parent: &Sha, space: &Space) -> Option<Sha> {
    (parent != &space.base_sha).then(|| space.base_sha.clone())
}

/// A safety refusal reads as the user's mistake to fix, not a git failure.
fn refused(e: GitError) -> AppError {
    match e {
        GitError::Refused(m) => AppError::Invalid(m),
        other => AppError::Git(other),
    }
}

fn to_json<T: Serialize>(v: &T) -> AppResult<serde_json::Value> {
    serde_json::to_value(v).map_err(|e| AppError::Invalid(e.to_string()))
}

/// `<login>/<slug>` (docs/spaces.md §12), `space/<slug>` without a usable
/// login. Logins keep `[A-Za-z0-9._-]`; anything else becomes `-`.
pub(crate) fn branch_for(login: Option<&str>, slug: &str) -> String {
    let branch = match login_segment(login) {
        Some(l) => format!("{l}/{slug}"),
        None => format!("space/{slug}"),
    };
    if crate::usecases::spaces::is_valid_branch(&branch) {
        branch
    } else {
        format!("space/{slug}")
    }
}

/// A login as a branch name segment: `[A-Za-z0-9._-]` kept, anything else
/// `-`; `None` when nothing usable is left.
pub(crate) fn login_segment(login: Option<&str>) -> Option<String> {
    login
        .map(|l| {
            l.chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                        c
                    } else {
                        '-'
                    }
                })
                .collect::<String>()
                .trim_matches(['-', '.'])
                .to_string()
        })
        .filter(|l| !l.is_empty())
}

/// First non-empty line, trimmed, cut to a subject line's length.
fn first_line(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    if line.chars().count() <= TITLE_CHARS {
        return line.to_string();
    }
    let cut: String = line.chars().take(TITLE_CHARS - 1).collect();
    format!("{}…", cut.trim_end())
}

/// An edited title, else the goal's first line, else the space's name.
fn title_or(edited: Option<&str>, space: &Space) -> String {
    let edited = edited.map(first_line).filter(|t| !t.is_empty());
    edited
        .or_else(|| Some(first_line(&space.goal)).filter(|t| !t.is_empty()))
        .unwrap_or_else(|| space.name.clone())
}

/// Title, then what the goal says beyond it (`pr_body`).
fn commit_message(title: &str, goal: &str) -> String {
    let body = pr_body(title, goal);
    if body.is_empty() || body == title {
        title.to_string()
    } else {
        format!("{title}\n\n{body}")
    }
}

/// What the goal says beyond the title: the paragraphs after it when the
/// goal opens with the title as a paragraph of its own (a round's change
/// summary), else the whole goal when it says more than one short line.
fn pr_body(title: &str, goal: &str) -> String {
    let goal = goal.trim();
    if let Some(rest) = goal
        .strip_prefix(title)
        .and_then(|r| r.strip_prefix("\n\n"))
    {
        return rest.trim().to_string();
    }
    if goal.lines().filter(|l| !l.trim().is_empty()).count() <= 1
        && goal.chars().count() <= TITLE_CHARS
    {
        String::new()
    } else {
        goal.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branches_are_named_after_the_login() {
        assert_eq!(branch_for(Some("ada"), "fix-login"), "ada/fix-login");
        assert_eq!(branch_for(Some("Ada L."), "x"), "Ada-L/x");
        assert_eq!(branch_for(None, "fix-login"), "space/fix-login");
        assert_eq!(branch_for(Some("@@"), "x"), "space/x");
    }

    #[test]
    fn titles_come_from_the_first_line() {
        assert_eq!(first_line("\n  Retry on 429s  \nmore"), "Retry on 429s");
        let long = "a".repeat(100);
        let t = first_line(&long);
        assert_eq!(t.chars().count(), TITLE_CHARS);
        assert!(t.ends_with('…'));
    }

    #[test]
    fn a_short_goal_is_the_whole_message() {
        assert_eq!(commit_message("Retry", "Retry"), "Retry");
        assert_eq!(pr_body("Retry", "Retry"), "");
        assert_eq!(
            commit_message("Retry", "Retry\nwith backoff"),
            "Retry\n\nRetry\nwith backoff"
        );
        // A round's summary: the title once, the sentences under it.
        let round = "Add t3 notes\n\n- Add notes/t3.md.";
        assert_eq!(commit_message("Add t3 notes", round), round);
        assert_eq!(pr_body("Add t3 notes", round), "- Add notes/t3.md.");
    }
}
