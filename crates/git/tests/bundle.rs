//! `bundle_create` / `bundle_import` on real git: a space's state crosses
//! to another repository as one bundle of the commits it lacks.

use std::path::Path;
mod support;
use std::sync::Arc;

use tempfile::TempDir;
use theodore_domain::{RepoRef, Sha};
use theodore_git::GitCli;
use theodore_ports::{CredentialSource, GitError, GitPort};

struct NoAuth;
impl CredentialSource for NoAuth {
    fn token_for(&self, _repo: &RepoRef) -> Option<String> {
        None
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = support::git_cmd(dir)
        .args(args)
        .output()
        .expect("git installed");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(dir: &Path, file: &str, text: &str) -> Sha {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["-c", "commit.gpgsign=false", "commit", "-qm", text]);
    Sha::new(git(dir, &["rev-parse", "HEAD"]))
}

fn repo(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    git(path, &["init", "-q", "-b", "main"]);
    git(path, &["config", "user.email", "a@b.com"]);
    git(path, &["config", "user.name", "test"]);
}

#[tokio::test]
async fn a_bundle_carries_only_what_the_other_side_lacks_and_lands_on_a_ref() {
    let tmp = TempDir::new().unwrap();
    let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
    repo(&a);
    let base = commit(&a, "f.txt", "base\n");
    // B has the same base (a clone of the shared remote).
    git(tmp.path(), &["clone", "-q", a.to_str().unwrap(), "b"]);
    let work = commit(&a, "g.txt", "parent's work\n");
    let cli = GitCli::new(tmp.path().join("root"), Arc::new(NoAuth));

    let bytes = cli
        .bundle_create(
            &a,
            "refs/theodore/fork/c1",
            &work,
            std::slice::from_ref(&base),
        )
        .await
        .unwrap();
    assert!(bytes.starts_with(b"# v"), "a git bundle");
    assert_eq!(
        git(&a, &["rev-parse", "refs/theodore/fork/c1"]),
        work.as_str()
    );

    let tip = cli
        .bundle_import(&b, &bytes, "refs/theodore/fork/c1")
        .await
        .unwrap();
    assert_eq!(tip, work);
    assert_eq!(
        git(&b, &["rev-parse", "refs/theodore/fork/c1"]),
        work.as_str()
    );
    assert_eq!(
        git(&b, &["show", &format!("{}:g.txt", work.as_str())]),
        "parent's work"
    );
    // Again: the same bundle is no problem.
    cli.bundle_import(&b, &bytes, "refs/theodore/fork/c1")
        .await
        .unwrap();
}

#[tokio::test]
async fn a_bundle_that_builds_on_a_missing_base_is_refused_in_words() {
    let tmp = TempDir::new().unwrap();
    let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
    repo(&a);
    repo(&b);
    commit(&b, "other.txt", "unrelated\n");
    let base = commit(&a, "f.txt", "base\n");
    let work = commit(&a, "g.txt", "work\n");
    let cli = GitCli::new(tmp.path().join("root"), Arc::new(NoAuth));
    let bytes = cli
        .bundle_create(&a, "refs/theodore/fork/c1", &work, &[base])
        .await
        .unwrap();
    let err = cli
        .bundle_import(&b, &bytes, "refs/theodore/fork/c1")
        .await
        .unwrap_err();
    assert!(
        matches!(err, GitError::Refused(ref m) if m.contains("base")),
        "{err:?}"
    );
}

#[tokio::test]
async fn refs_outside_theodore_and_junk_are_refused() {
    let tmp = TempDir::new().unwrap();
    let a = tmp.path().join("a");
    repo(&a);
    let c = commit(&a, "f.txt", "x\n");
    let cli = GitCli::new(tmp.path().join("root"), Arc::new(NoAuth));
    for name in ["refs/heads/main", "refs/theodore/../heads/x", "x"] {
        assert!(
            cli.bundle_create(&a, name, &c, &[]).await.is_err(),
            "{name}"
        );
    }
    assert!(
        cli.bundle_import(&a, b"not a bundle", "refs/theodore/fork/x")
            .await
            .is_err()
    );
    assert!(
        cli.bundle_create(&a, "refs/theodore/fork/x", &Sha::new("0".repeat(40)), &[])
            .await
            .is_err()
    );
}
