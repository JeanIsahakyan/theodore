//! Git bundles between devices (docs/spaces.md "Sub-spaces on other
//! devices"): a space's state (a parent's snapshot, a child's head) travels
//! as one `git bundle` of the commits the other side lacks, tied to one ref
//! under `refs/theodore/`. Nothing here talks to a remote: the bytes go
//! through the fleet's encrypted blobs.
//!
//! ```text
//! create  update-ref <name> <tip> ─▶ bundle create <tmp> <name> ^<exclude>… ─▶ bytes
//! import  bytes ─▶ <tmp> ─▶ bundle list-heads (exactly one ref)
//!         ─▶ fetch <tmp> +<ref>:<into> ─▶ the tip (objects here, ref `into`)
//! ```

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use theodore_domain::Sha;
use theodore_ports::{GitError, GitResult};

use crate::GitCli;
use crate::process::GitProc;
use crate::safety::END_OF_OPTIONS;
use crate::ship::stderr_of;

/// A bundle is at most this big, either way (the fleet's attachment cap).
const MAX_BUNDLE_BYTES: usize = 20 * 1024 * 1024;

static N: AtomicU64 = AtomicU64::new(0);

/// A scratch file inside the repo's own directory, removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new(repo: &Path) -> Scratch {
        let n = N.fetch_add(1, Ordering::Relaxed);
        Scratch(repo.join(format!("theodore-bundle-{}-{n}.tmp", std::process::id())))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// `name` is a ref Theodore may write: `refs/theodore/…`, git-valid.
fn check_name(name: &str) -> GitResult<()> {
    let ok = name.starts_with("refs/theodore/")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-_.".contains(&b))
        && !name.contains("..")
        && !name.ends_with('/')
        && !name.ends_with(".lock");
    if ok {
        Ok(())
    } else {
        Err(GitError::Parse(format!("bad ref name {name:?}")))
    }
}

fn proc<'a>(cwd: &'a Path, askpass: &'a Path, args: &'a [&'a str]) -> GitProc<'a> {
    GitProc {
        cwd,
        askpass,
        args,
        token: None,
        stdin: None,
    }
}

impl GitCli {
    pub(crate) async fn bundle_create_op(
        &self,
        repo: &Path,
        name: &str,
        tip: &Sha,
        exclude: &[Sha],
    ) -> GitResult<Vec<u8>> {
        check_name(name)?;
        let askpass = self.ensure_askpass()?;
        let _repo = crate::locks::lock(repo).await;
        let tip_commit = format!("{}^{{commit}}", tip.as_str());
        let tip = proc(
            repo,
            &askpass,
            &["rev-parse", "--verify", "--end-of-options", &tip_commit],
        )
        .run_text()
        .await
        .map_err(|_| GitError::Refused(format!("{} isn't in this repository", tip.as_str())))?
        .trim()
        .to_string();
        // The ref may exist already (a retry): point it at the tip.
        proc(repo, &askpass, &["update-ref", name, &tip])
            .run()
            .await?;
        let file = Scratch::new(repo);
        let path = file
            .0
            .to_str()
            .ok_or_else(|| GitError::Parse("non-utf8 path".into()))?
            .to_string();
        let negs: Vec<String> = exclude.iter().map(|e| format!("^{}", e.as_str())).collect();
        let mut args: Vec<&str> = vec!["bundle", "create", "-q", &path, name];
        args.extend(negs.iter().map(String::as_str));
        let out = proc(repo, &askpass, &args).run_raw().await?;
        if out.status != 0 {
            return Err(GitError::Refused(format!(
                "couldn't bundle the state: {}",
                stderr_of(&out)
            )));
        }
        let bytes = std::fs::read(&file.0).map_err(|e| GitError::Parse(e.to_string()))?;
        if bytes.len() > MAX_BUNDLE_BYTES {
            return Err(GitError::Refused(format!(
                "the state to send is {} MiB: over the {} MiB a device takes",
                bytes.len() / (1024 * 1024),
                MAX_BUNDLE_BYTES / (1024 * 1024)
            )));
        }
        Ok(bytes)
    }

    pub(crate) async fn bundle_import_op(
        &self,
        repo: &Path,
        bytes: &[u8],
        into: &str,
    ) -> GitResult<Sha> {
        check_name(into)?;
        if bytes.len() > MAX_BUNDLE_BYTES {
            return Err(GitError::Refused("the bundle is too large".into()));
        }
        let askpass = self.ensure_askpass()?;
        let _repo = crate::locks::lock(repo).await;
        let file = Scratch::new(repo);
        std::fs::write(&file.0, bytes).map_err(|e| GitError::Parse(e.to_string()))?;
        let path = file
            .0
            .to_str()
            .ok_or_else(|| GitError::Parse("non-utf8 path".into()))?
            .to_string();
        let listed = proc(repo, &askpass, &["bundle", "list-heads", &path])
            .run_raw()
            .await?;
        if listed.status != 0 {
            return Err(GitError::Refused("not a git bundle".into()));
        }
        let text = String::from_utf8_lossy(&listed.stdout).to_string();
        let heads: Vec<(&str, &str)> = text
            .lines()
            .filter_map(|l| l.split_once(' '))
            .filter(|(_, r)| r.starts_with("refs/theodore/"))
            .collect();
        let [(tip, from)] = heads.as_slice() else {
            return Err(GitError::Refused(
                "the bundle must carry exactly one ref".into(),
            ));
        };
        check_name(from)?;
        let (tip, from) = (tip.to_string(), from.to_string());
        let refspec = format!("+{from}:{into}");
        let fetched = proc(
            repo,
            &askpass,
            &["fetch", "--no-tags", END_OF_OPTIONS, &path, &refspec],
        )
        .run_raw()
        .await?;
        if fetched.status != 0 {
            return Err(GitError::Refused(format!(
                "couldn't take the bundle in (is the base it builds on here?): {}",
                stderr_of(&fetched)
            )));
        }
        Ok(Sha::new(tip))
    }
}
