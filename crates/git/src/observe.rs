//! Reading a space worktree's branch state, whoever changed it (docs/spaces.md
//! "Agents run any git command"): local facts only, read only.

use std::path::Path;

use theodore_domain::{RepoRef, Sha};
use theodore_ports::{GitError, GitResult, WorktreeObservation};

use crate::GitCli;
use crate::process::GitProc;

impl GitCli {
    pub(crate) async fn observe_worktree_op(
        &self,
        worktree: &Path,
    ) -> GitResult<WorktreeObservation> {
        let askpass = self.ensure_askpass()?;
        let git = self.space_git(worktree, &askpass);
        git.verify_root().await?;
        let head = git.run_text(&["rev-parse", "HEAD"]).await?;
        let head = Sha::new(head.trim().to_string());
        // `symbolic-ref` exits 1 on a detached HEAD.
        let sym = git
            .run_raw(&["symbolic-ref", "-q", "--short", "HEAD"])
            .await?;
        let branch = (sym.status == 0)
            .then(|| String::from_utf8_lossy(&sym.stdout).trim().to_string())
            .filter(|b| !b.is_empty());
        let Some(branch) = branch else {
            return Ok(WorktreeObservation {
                head,
                branch: None,
                upstream: None,
                ahead: None,
                behind: None,
            });
        };
        let config = |key: String| {
            let git = &git;
            async move {
                let out = git.run_raw(&["config", "--get", &key]).await?;
                Ok::<_, GitError>(
                    (out.status == 0)
                        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
                        .filter(|v| !v.is_empty()),
                )
            }
        };
        let remote = config(format!("branch.{branch}.remote")).await?;
        let merge = config(format!("branch.{branch}.merge")).await?;
        let upstream = match (&remote, &merge) {
            (Some(r), Some(m)) => Some(format!(
                "{r}/{}",
                m.strip_prefix("refs/heads/").unwrap_or(m)
            )),
            _ => None,
        };
        // `@{u}` resolves only when the cache has a remote-tracking ref for
        // it, which a bare clone rarely does: then there is no count (the
        // caller knows 0/0 when the remote's tip is `HEAD`).
        let (mut ahead, mut behind) = (None, None);
        if merge.is_some() {
            let out = git
                .run_raw(&["rev-list", "--left-right", "--count", "HEAD...@{u}"])
                .await?;
            if out.status == 0
                && let Some((a, b)) = parse_counts(&String::from_utf8_lossy(&out.stdout))
            {
                (ahead, behind) = (Some(a), Some(b));
            }
        }
        Ok(WorktreeObservation {
            head,
            branch: Some(branch),
            upstream,
            ahead,
            behind,
        })
    }

    pub(crate) async fn remote_tip_op(
        &self,
        repo: &Path,
        repo_ref: &RepoRef,
        branch: &str,
    ) -> GitResult<Option<Sha>> {
        let full = self.check_branch(repo, branch).await?;
        let askpass = self.ensure_askpass()?;
        let token = self.token_for(repo_ref);
        let remote = self.remote_override(repo_ref)?;
        let remote = remote.as_deref().unwrap_or("origin");
        let listed = GitProc {
            cwd: repo,
            askpass: &askpass,
            args: &["ls-remote", remote, &full],
            token: token.as_deref(),
            stdin: None,
        }
        .run_text()
        .await?;
        Ok(listed
            .lines()
            .find(|l| l.split_whitespace().nth(1) == Some(full.as_str()))
            .and_then(|l| l.split_whitespace().next())
            .map(|s| Sha::new(s.to_string())))
    }
}

/// `"<ahead>\t<behind>"` from `rev-list --left-right --count`.
fn parse_counts(text: &str) -> Option<(u32, u32)> {
    let mut it = text.split_whitespace();
    let a = it.next()?.parse().ok()?;
    let b = it.next()?.parse().ok()?;
    Some((a, b))
}

#[cfg(test)]
mod tests {
    use super::parse_counts;

    #[test]
    fn counts_parse() {
        assert_eq!(parse_counts("3\t1\n"), Some((3, 1)));
        assert_eq!(parse_counts(""), None);
        assert_eq!(parse_counts("x y"), None);
    }
}
