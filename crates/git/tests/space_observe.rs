//! What the agent's own git leaves in a space worktree (docs/spaces.md
//! "Agents run any git command"), on real git: observation reads it, Undo
//! never rewinds the agent's branch, and the cache's refresh leaves a
//! checked-out branch alone.

use std::path::{Path, PathBuf};
mod support;
use std::sync::Arc;

use tempfile::TempDir;
use theodore_domain::{HostKind, RepoRef, Sha};
use theodore_git::GitCli;
use theodore_ports::{CredentialSource, GitPort};

struct NoAuth;
impl CredentialSource for NoAuth {
    fn token_for(&self, _repo: &RepoRef) -> Option<String> {
        None
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = support::git_cmd(dir).args(args).output().expect("git");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(dir: &Path, file: &str, text: &str) -> String {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", "-A"]);
    git(
        dir,
        &[
            "-c",
            "user.name=agent",
            "-c",
            "user.email=agent@x",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "-m",
            file,
        ],
    );
    git(dir, &["rev-parse", "HEAD"])
}

struct S {
    _tmp: TempDir,
    git: GitCli,
    repo: RepoRef,
    cache: PathBuf,
    remote: PathBuf,
    work: PathBuf,
    wt: PathBuf,
}

async fn space() -> S {
    let tmp = TempDir::new().unwrap();
    let work = tmp.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    git(&work, &["init", "-q", "-b", "main"]);
    commit(&work, "a.txt", "one\n");
    let remote = tmp.path().join("remote.git");
    git(
        tmp.path(),
        &["clone", "-q", "--bare", "work", remote.to_str().unwrap()],
    );
    let url = format!("file://{}", remote.display());
    let cli = GitCli::new(tmp.path().join("root"), Arc::new(NoAuth))
        .with_remote_urls(Arc::new(move |_r: &RepoRef| Some(url.clone())));
    let repo = RepoRef {
        host: HostKind::Github,
        owner: "acme".into(),
        name: "widget".into(),
    };
    let cache = cli.ensure_repo(&repo).await.unwrap();
    let base = cli.resolve_ref(&cache, "main").await.unwrap();
    let wt = cli.space_worktree(&cache, "s1", &base).await.unwrap().path;
    S {
        _tmp: tmp,
        git: cli,
        repo,
        cache,
        remote,
        work,
        wt,
    }
}

#[tokio::test]
async fn observation_follows_switch_commit_and_push() {
    let s = space().await;
    let o = s.git.observe_worktree(&s.wt).await.unwrap();
    assert_eq!(o.branch, None, "a new space is detached");
    assert_eq!((o.upstream, o.ahead), (None, None));

    git(&s.wt, &["switch", "-q", "-c", "fix"]);
    let head = commit(&s.wt, "b.txt", "bee\n");
    let o = s.git.observe_worktree(&s.wt).await.unwrap();
    assert_eq!(o.branch.as_deref(), Some("fix"));
    assert_eq!(o.head, Sha::new(head.clone()));
    assert_eq!(o.upstream, None);
    assert_eq!(
        s.git.remote_tip(&s.cache, &s.repo, "fix").await.unwrap(),
        None,
        "not on the remote yet"
    );

    git(&s.wt, &["push", "-q", "-u", "origin", "fix"]);
    let o = s.git.observe_worktree(&s.wt).await.unwrap();
    assert_eq!(o.upstream.as_deref(), Some("origin/fix"));
    assert_eq!(
        s.git.remote_tip(&s.cache, &s.repo, "fix").await.unwrap(),
        Some(Sha::new(head))
    );

    // Back to detached (`git switch --detach`): observed as such.
    git(&s.wt, &["switch", "-q", "--detach"]);
    assert_eq!(s.git.observe_worktree(&s.wt).await.unwrap().branch, None);
}

#[tokio::test]
async fn undo_never_rewinds_the_agents_branch() {
    let s = space().await;
    git(&s.wt, &["switch", "-q", "-c", "fix"]);
    let c1 = s.git.space_checkpoint(&s.wt, "s1", "turn 1").await.unwrap();
    let h1 = commit(&s.wt, "b.txt", "bee\n");
    let c2 = s.git.space_checkpoint(&s.wt, "s1", "turn 2").await.unwrap();
    assert_eq!(c2.head, Sha::new(h1.clone()));

    s.git.space_reset(&s.wt, "s1", &c1).await.unwrap();
    assert_eq!(
        git(&s.cache, &["rev-parse", "refs/heads/fix"]),
        h1,
        "the branch stays where the agent left it"
    );
    assert!(
        s.git
            .observe_worktree(&s.wt)
            .await
            .unwrap()
            .branch
            .is_none(),
        "Undo detached first"
    );
    assert!(!s.wt.join("b.txt").exists(), "the files went back");
}

#[tokio::test]
async fn a_refresh_leaves_a_checked_out_branch_alone() {
    let s = space().await;
    git(&s.wt, &["switch", "-q", "-c", "work-b"]);
    let mine = commit(&s.wt, "b.txt", "mine\n");
    // The remote grows a branch of the same name elsewhere.
    commit(&s.work, "c.txt", "theirs\n");
    git(
        &s.work,
        &["push", "-q", s.remote.to_str().unwrap(), "main:work-b"],
    );
    s.git
        .ensure_repo(&s.repo)
        .await
        .expect("the refresh doesn't fail on the checked-out branch");
    assert_eq!(git(&s.cache, &["rev-parse", "refs/heads/work-b"]), mine);
    // Another branch is still fetched.
    git(
        &s.work,
        &["push", "-q", s.remote.to_str().unwrap(), "main:other"],
    );
    s.git.ensure_repo(&s.repo).await.unwrap();
    git(&s.cache, &["rev-parse", "refs/heads/other"]);
}
