//! The project's clone and the checkpoint ref against a local bare
//! "origin".

use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::process::Command;

use theodore_host::config::Repo;
use theodore_host::git::{HostGit, cloud_ref};
use theodore_host::secret::Secret;

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(cwd)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A bare origin with one commit on main, filters allowed.
fn origin(root: &Path) -> String {
    let work = root.join("work");
    std::fs::create_dir_all(&work).unwrap();
    git(&work, &["init", "-q", "-b", "main"]);
    std::fs::write(work.join("README.md"), "hello\n").unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "first"]);
    let bare = root.join("origin.git");
    git(
        root,
        &["clone", "-q", "--bare", "work", bare.to_str().unwrap()],
    );
    git(&bare, &["config", "uploadpack.allowFilter", "true"]);
    format!("file://{}", bare.display())
}

fn repo() -> Repo {
    Repo {
        owner: "acme".into(),
        name: "widgets".into(),
    }
}

#[tokio::test]
async fn a_checkpoint_ref_goes_to_origin_and_comes_back_on_a_fresh_disk() {
    let root = tempfile::tempdir().unwrap();
    let remote = origin(root.path());
    let data = root.path().join("data");
    let g = HostGit::new(&data);
    g.write_token(&Secret::new("ghs_SECRET")).unwrap();
    let fresh = g
        .prepare(&repo(), &remote, ("Ada", "ada@example.com"), None)
        .await
        .unwrap();
    assert!(fresh, "cloned from origin");
    let dir = g.repo_dir(&repo());
    assert_eq!(dir, data.join("repos/github/acme/widgets.git"));
    assert_eq!(
        git(&dir, &["config", "--local", "user.email"]),
        "ada@example.com"
    );
    assert_eq!(git(&dir, &["config", "remote.origin.url"]), remote);

    // A checkpoint the core wrote: pushed as the cloud space's ref.
    let head = git(&dir, &["rev-parse", "refs/heads/main"]);
    git(&dir, &["update-ref", "refs/theodore/spaces/sp1", &head]);
    g.push_ref(&dir, "refs/theodore/spaces/sp1", "rs_x")
        .await
        .unwrap();
    let bare = root.path().join("origin.git");
    assert_eq!(git(&bare, &["rev-parse", &cloud_ref("rs_x")]), head);

    // The next container: a fresh disk, the space's ref back from origin.
    let data2 = root.path().join("data2");
    let g2 = HostGit::new(&data2);
    g2.write_token(&Secret::new("ghs_SECRET")).unwrap();
    g2.prepare(&repo(), &remote, ("Ada", "ada@example.com"), None)
        .await
        .unwrap();
    let dir2 = g2.repo_dir(&repo());
    assert!(!g2.has_ref(&dir2, "refs/theodore/spaces/sp1").await);
    assert!(
        g2.fetch_ref(&dir2, "rs_x", "refs/theodore/spaces/sp1")
            .await
            .unwrap()
    );
    assert_eq!(git(&dir2, &["rev-parse", "refs/theodore/spaces/sp1"]), head);
    assert!(
        !g2.fetch_ref(&dir2, "rs_none", "refs/theodore/spaces/sp2")
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn the_git_token_lives_in_a_0600_file_the_helper_reads() {
    let root = tempfile::tempdir().unwrap();
    let g = HostGit::new(root.path());
    g.write_token(&Secret::new("ghs_first")).unwrap();
    g.write_token(&Secret::new("ghs_second")).unwrap();
    let mode = std::fs::metadata(g.token_file())
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
    assert_eq!(
        std::fs::read_to_string(g.token_file()).unwrap(),
        "ghs_second"
    );
    let helper = std::fs::read_to_string(g.helper_path()).unwrap();
    assert!(!helper.contains("ghs_"), "the helper holds no secret");
    let out = Command::new(g.helper_path()).arg("get").output().unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    assert_eq!(text, "username=x-access-token\npassword=ghs_second\n");
    // `store` / `erase` say nothing.
    let out = Command::new(g.helper_path()).arg("store").output().unwrap();
    assert!(out.stdout.is_empty());
}

#[tokio::test]
async fn a_clone_from_the_cache_bundle_gets_the_rest_from_origin() {
    let root = tempfile::tempdir().unwrap();
    let remote = origin(root.path());
    let g = HostGit::new(&root.path().join("a"));
    g.write_token(&Secret::new("ghs_x")).unwrap();
    g.prepare(&repo(), &remote, ("Ada", "ada@example.com"), None)
        .await
        .unwrap();
    let Some(bundle) = g.cache_bundle(&repo()).await else {
        eprintln!("git can't make a filtered bundle here (needs git ≥ 2.40): skipped");
        return;
    };
    let g2 = HostGit::new(&root.path().join("b"));
    g2.write_token(&Secret::new("ghs_x")).unwrap();
    let fresh = g2
        .prepare(&repo(), &remote, ("Ada", "ada@example.com"), Some(bundle))
        .await
        .unwrap();
    assert!(!fresh, "from the cache, not a fresh clone");
    let dir = g2.repo_dir(&repo());
    assert_eq!(git(&dir, &["symbolic-ref", "HEAD"]), "refs/heads/main");
    // A blob the bundle left out comes from origin.
    assert_eq!(git(&dir, &["cat-file", "-p", "main:README.md"]), "hello");
}
