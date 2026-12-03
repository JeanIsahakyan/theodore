//! Agent-review assignments (docs/team.md "Shared inbox"): a PR assigned
//! to "Agent review" runs Theodore's own AI review on the runner's
//! computer only.
//!
//! ```text
//! sync ─▶ open assignments {kind: agent, runner_user_id: me}, not running here
//!   ─▶ open_pr(url)            the PR as any review opens it
//!   ─▶ run_skill(each of review.auto_skills, else `bugs`)
//!        findings stay in the app: nothing is posted (drafts go out only
//!        when you submit a review, as always)
//!   ─▶ every run finished ─▶ POST /v1/team/assignments/done
//!   a failure: logged, the assignment stays open; the next sync tries again
//! ```

use std::time::Duration;

use theodore_contract::{
    OpenPrRequest, RunSkillRequest, TeamAssignee, TeamAssignmentState, models,
};
use theodore_domain::HostKind;

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// How long a review run may take before the assignment is left open.
const RUN_WAIT: Duration = Duration::from_secs(45 * 60);
const DEFAULT_SKILL: &str = "bugs";

/// `github:owner/name#123` ─▶ the PR's web URL, as `open_pr` takes it.
pub(crate) fn pr_url(pr: &str) -> Option<String> {
    let (repo, number) = pr.trim().rsplit_once('#')?;
    let number: u64 = number.parse().ok()?;
    let r = crate::usecases::team::parse_repo(repo)?;
    Some(match r.host {
        HostKind::Github => format!("https://github.com/{}/pull/{number}", r.slug()),
        HostKind::Gitlab => format!("https://gitlab.com/{}/-/merge_requests/{number}", r.slug()),
        HostKind::Bitbucket => {
            format!("https://bitbucket.org/{}/pull-requests/{number}", r.slug())
        }
        HostKind::Local => return None,
    })
}

impl Core {
    /// Starts the agent reviews assigned to this member, once each.
    pub(crate) async fn team_run_assigned_reviews(&self) {
        let Some((state, _)) = self.team_active_state() else {
            return;
        };
        let Some(me) = self.team_view_now().me else {
            return;
        };
        for a in state.assignments {
            if a.state != TeamAssignmentState::Open {
                continue;
            }
            let TeamAssignee::Agent { runner_user_id } = &a.assignee else {
                continue;
            };
            if runner_user_id != &me {
                continue;
            }
            let fresh = self
                .0
                .team
                .reviews
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(a.pr.clone());
            if !fresh {
                continue;
            }
            let core = self.clone();
            tokio::spawn(async move {
                let pr = a.pr.clone();
                match core.team_agent_review(&pr).await {
                    Ok(()) => tracing::info!("agent review of an assigned PR done"),
                    Err(e) => {
                        tracing::warn!(
                            error.code = e.code(),
                            "agent review of an assigned PR failed: {e}"
                        );
                    }
                }
                core.0
                    .team
                    .reviews
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&pr);
            });
        }
    }

    /// One agent review: open, run the review skills, wait, mark done.
    pub(crate) async fn team_agent_review(&self, pr: &str) -> AppResult<()> {
        let url = pr_url(pr).ok_or_else(|| AppError::Invalid(format!("{pr:?} isn't a PR")))?;
        let opened = self.open_pr(OpenPrRequest { url }).await?;
        let skills = {
            let entry = self.current_revision_entry(&opened.pr).await;
            match entry {
                Some(e) => self.auto_skills_of(e.config_source()).await,
                None => Vec::new(),
            }
        };
        let skills = if skills.is_empty() {
            vec![DEFAULT_SKILL.to_string()]
        } else {
            skills
        };
        let mut runs = Vec::new();
        for skill in skills {
            runs.push(
                self.run_skill(RunSkillRequest {
                    pr: opened.pr.clone(),
                    skill,
                    agents: Vec::new(),
                })
                .await?,
            );
        }
        for run in &runs {
            self.wait_skill_run(run).await?;
        }
        let ctx = self
            .team_ctx(false)
            .await
            .ok_or_else(|| AppError::Invalid("teams are off".into()))?;
        self.0
            .deps
            .team
            .assignment_done(&ctx.auth, pr)
            .await
            .map_err(AppError::Team)?;
        let _ = self.team_sync().await;
        Ok(())
    }

    /// The open revision of `pr`, if it's open in this session.
    async fn current_revision_entry(
        &self,
        pr: &theodore_domain::PrId,
    ) -> Option<std::sync::Arc<crate::core::RevisionEntry>> {
        let head = self.0.current_head.read().await.get(pr).cloned()?;
        self.0
            .revisions
            .read()
            .await
            .get(&(pr.clone(), head))
            .cloned()
    }

    /// Waits for a skill run's row to leave `running`.
    async fn wait_skill_run(&self, run: &str) -> AppResult<()> {
        let deadline = tokio::time::Instant::now() + RUN_WAIT;
        loop {
            let store = self.0.deps.store.clone();
            let id = run.to_string();
            let row = tokio::task::spawn_blocking(move || store.get(models::SKILL_RUN, &id))
                .await
                .map_err(AppError::join)??;
            let status = row.as_ref().and_then(|r| {
                r.data
                    .get("status")
                    .and_then(|s| s.as_str())
                    .map(str::to_string)
            });
            match status.as_deref() {
                Some("running") | None => {}
                Some("failed") => {
                    let why = row
                        .and_then(|r| {
                            r.data
                                .get("error")
                                .and_then(|e| e.as_str())
                                .map(str::to_string)
                        })
                        .unwrap_or_default();
                    return Err(AppError::Invalid(format!("the review run failed: {why}")));
                }
                Some(_) => return Ok(()),
            }
            if tokio::time::Instant::now() > deadline {
                return Err(AppError::Invalid("the review run took too long".into()));
            }
            tokio::select! {
                _ = self.0.shutdown.cancelled() => {
                    return Err(AppError::Invalid("Theodore is closing".into()));
                }
                _ = tokio::time::sleep(Duration::from_millis(500)) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr_refs_become_web_urls() {
        assert_eq!(
            pr_url("github:acme/web#12").as_deref(),
            Some("https://github.com/acme/web/pull/12")
        );
        assert_eq!(
            pr_url("gitlab:g/sub/p#3").as_deref(),
            Some("https://gitlab.com/g/sub/p/-/merge_requests/3")
        );
        for bad in ["github:acme/web", "github:acme/web#x", "local:a/b#1", "x"] {
            assert!(pr_url(bad).is_none(), "{bad}");
        }
    }
}
