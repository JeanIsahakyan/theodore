//! The host's own git: the project's clone before the core opens it, the
//! credential every git process here uses, and the checkpoint ref on
//! origin (docs/cloud-spaces.md "Persistence").
//!
//! ```text
//! credential  <data>/host/git-token (0600, replaced on refresh)
//!             <data>/host/git-credential (0700 script, holds no secret)
//!             credential.https://github.com.helper = that script (in the clone's config)
//! clone       <data>/repos/github/<owner>/<repo>.git (bare, where GitCli looks)
//!   cache bundle? ─yes─▶ init --bare, origin promisor (blob:none), fetch the bundle
//!                └─no──▶ clone --bare --filter=blob:none origin ─▶ PUT bundle (best effort)
//! checkpoint  push --force origin refs/theodore/spaces/<local>:refs/theodore/cloud/<rs_…>
//! restore     fetch origin +refs/theodore/cloud/<rs_…>:refs/theodore/spaces/<local>
//! ```

use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
use std::path::{Path, PathBuf};

use tokio::process::Command;

use crate::config::Repo;
use crate::secret::Secret;

#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("git {what}: {stderr}")]
    Failed { what: String, stderr: String },
    #[error("git: {0}")]
    Io(#[from] std::io::Error),
}

/// The ref a cloud space's checkpoints live on, on origin.
pub fn cloud_ref(space: &str) -> String {
    format!("refs/theodore/cloud/{space}")
}

pub struct HostGit {
    data_dir: PathBuf,
}

impl HostGit {
    pub fn new(data_dir: &Path) -> Self {
        HostGit {
            data_dir: data_dir.to_path_buf(),
        }
    }

    fn host_dir(&self) -> PathBuf {
        self.data_dir.join("host")
    }

    pub fn token_file(&self) -> PathBuf {
        self.host_dir().join("git-token")
    }

    pub fn helper_path(&self) -> PathBuf {
        self.host_dir().join("git-credential")
    }

    /// Where the core's `GitCli` keeps the project (`repos/<host>/<owner>/<repo>.git`).
    pub fn repo_dir(&self, repo: &Repo) -> PathBuf {
        self.data_dir
            .join("repos")
            .join("github")
            .join(&repo.owner)
            .join(format!("{}.git", repo.name))
    }

    /// Writes the current token (0600, atomically) and the helper script.
    pub fn write_token(&self, token: &Secret) -> std::io::Result<()> {
        let dir = self.host_dir();
        std::fs::create_dir_all(&dir)?;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
        let tmp = dir.join(format!(".git-token.{}.tmp", std::process::id()));
        {
            use std::io::Write as _;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp)?;
            f.write_all(token.expose().as_bytes())?;
        }
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        std::fs::rename(&tmp, self.token_file())?;
        let script = format!(
            "#!/bin/sh\n\
             # Written by theodore-host. Holds no secret: reads the current token\n\
             # from a 0600 file the host replaces as it refreshes.\n\
             [ \"$1\" = get ] || exit 0\n\
             printf 'username=x-access-token\\n'\n\
             printf 'password=%s\\n' \"$(cat '{}')\"\n",
            self.token_file().display()
        );
        let helper = self.helper_path();
        if std::fs::read_to_string(&helper).ok().as_deref() != Some(script.as_str()) {
            std::fs::write(&helper, script)?;
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    fn helper_config(&self) -> String {
        format!(
            "credential.https://github.com.helper={}",
            self.helper_path().display()
        )
    }

    /// Runs git in `cwd`; never with a secret in argv or env.
    pub async fn run(&self, cwd: &Path, args: &[&str]) -> Result<String, GitError> {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(["-c", &self.helper_config()])
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_ASKPASS")
            .env_remove("SSH_ASKPASS")
            .stdin(std::process::Stdio::null())
            .output()
            .await?;
        if !out.status.success() {
            return Err(GitError::Failed {
                what: args.first().copied().unwrap_or("").to_string(),
                stderr: String::from_utf8_lossy(&out.stderr)
                    .trim()
                    .chars()
                    .take(500)
                    .collect(),
            });
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// The clone exists and is set up: origin, author, credential helper.
    /// `cached`: a git bundle of it from the clone cache. Returns whether a
    /// fresh clone came from origin (then the cache wants a new bundle).
    pub async fn prepare(
        &self,
        repo: &Repo,
        remote: &str,
        author: (&str, &str),
        cached: Option<Vec<u8>>,
    ) -> Result<bool, GitError> {
        let dir = self.repo_dir(repo);
        let mut fresh = false;
        if !dir.join("HEAD").exists() {
            if dir.exists() {
                // A clone that broke off: start over.
                std::fs::remove_dir_all(&dir)?;
            }
            let parent = dir.parent().unwrap_or(&self.data_dir).to_path_buf();
            std::fs::create_dir_all(&parent)?;
            let clone_from_bundle = match cached {
                Some(bytes) => self.clone_from_bundle(&dir, remote, bytes).await,
                None => Ok(false),
            };
            match clone_from_bundle {
                Ok(true) => tracing::info!(repo = %repo.project_id(), "cloned from the cache"),
                other => {
                    if let Err(e) = other {
                        tracing::warn!(error.code = "host.cache_unusable", error = %e, "the clone cache didn't work, cloning from origin");
                    }
                    if dir.exists() {
                        std::fs::remove_dir_all(&dir)?;
                    }
                    let d = dir.to_string_lossy().to_string();
                    self.run(
                        &parent,
                        &[
                            "clone",
                            "--bare",
                            "--filter=blob:none",
                            "--quiet",
                            remote,
                            &d,
                        ],
                    )
                    .await?;
                    fresh = true;
                    tracing::info!(repo = %repo.project_id(), "cloned from origin");
                }
            }
        }
        self.run(&dir, &["config", "remote.origin.url", remote])
            .await?;
        self.run(&dir, &["config", "user.name", author.0]).await?;
        self.run(&dir, &["config", "user.email", author.1]).await?;
        self.run(
            &dir,
            &[
                "config",
                "credential.https://github.com.helper",
                &self.helper_path().to_string_lossy(),
            ],
        )
        .await?;
        Ok(fresh)
    }

    /// A bare repo whose objects come from `bundle` (a `--filter=blob:none`
    /// bundle of the branches), origin a promisor for the rest.
    async fn clone_from_bundle(
        &self,
        dir: &Path,
        remote: &str,
        bytes: Vec<u8>,
    ) -> Result<bool, GitError> {
        let file = self.host_dir().join("cache.bundle");
        std::fs::create_dir_all(self.host_dir())?;
        std::fs::write(&file, bytes)?;
        let d = dir.to_string_lossy().to_string();
        let parent = dir.parent().unwrap_or(&self.data_dir).to_path_buf();
        let result = async {
            self.run(&parent, &["init", "--bare", "--quiet", &d])
                .await?;
            self.run(dir, &["remote", "add", "origin", remote]).await?;
            self.run(dir, &["config", "remote.origin.promisor", "true"])
                .await?;
            self.run(
                dir,
                &["config", "remote.origin.partialclonefilter", "blob:none"],
            )
            .await?;
            let f = file.to_string_lossy().to_string();
            self.run(dir, &["fetch", "--quiet", &f, "+refs/heads/*:refs/heads/*"])
                .await?;
            // HEAD: origin's default branch, else main / master.
            let head = match self
                .run(dir, &["ls-remote", "--symref", "origin", "HEAD"])
                .await
            {
                Ok(out) => out.lines().find_map(|l| {
                    l.strip_prefix("ref: ")?
                        .split_whitespace()
                        .next()
                        .map(str::to_string)
                }),
                Err(_) => None,
            };
            let head = match head {
                Some(h) => h,
                None => {
                    let has = |b: &str| dir.join("refs/heads").join(b).exists();
                    let packed =
                        std::fs::read_to_string(dir.join("packed-refs")).unwrap_or_default();
                    if has("main") || packed.contains("refs/heads/main") {
                        "refs/heads/main".into()
                    } else {
                        "refs/heads/master".into()
                    }
                }
            };
            self.run(dir, &["symbolic-ref", "HEAD", &head]).await?;
            Ok::<_, GitError>(true)
        }
        .await;
        let _ = std::fs::remove_file(&file);
        result
    }

    /// A `--filter=blob:none` bundle of the branches, for the clone cache
    /// (git ≥ 2.40); `None` when git can't make one.
    pub async fn cache_bundle(&self, repo: &Repo) -> Option<Vec<u8>> {
        let dir = self.repo_dir(repo);
        let file = self.host_dir().join("out.bundle");
        let f = file.to_string_lossy().to_string();
        let made = self
            .run(
                &dir,
                &[
                    "bundle",
                    "create",
                    "--quiet",
                    "--filter=blob:none",
                    &f,
                    "--branches",
                ],
            )
            .await;
        let bytes = made.ok().and_then(|_| std::fs::read(&file).ok());
        let _ = std::fs::remove_file(&file);
        bytes
    }

    /// Pushes the checkpoint ref `local_ref` of `repo_dir` to origin as the
    /// cloud space's ref (forced: only this container writes it).
    pub async fn push_ref(
        &self,
        repo_dir: &Path,
        local_ref: &str,
        space: &str,
    ) -> Result<(), GitError> {
        let spec = format!("+{local_ref}:{}", cloud_ref(space));
        self.run(repo_dir, &["push", "--quiet", "origin", &spec])
            .await?;
        Ok(())
    }

    /// Fetches the cloud space's ref from origin into `into`; `Ok(false)`:
    /// origin has none.
    pub async fn fetch_ref(
        &self,
        repo_dir: &Path,
        space: &str,
        into: &str,
    ) -> Result<bool, GitError> {
        let listed = self
            .run(repo_dir, &["ls-remote", "origin", &cloud_ref(space)])
            .await?;
        if listed.trim().is_empty() {
            return Ok(false);
        }
        let spec = format!("+{}:{into}", cloud_ref(space));
        self.run(repo_dir, &["fetch", "--quiet", "origin", &spec])
            .await?;
        Ok(true)
    }

    /// Whether `r` resolves in `repo_dir`.
    pub async fn has_ref(&self, repo_dir: &Path, r: &str) -> bool {
        self.run(repo_dir, &["rev-parse", "--verify", "--quiet", r])
            .await
            .is_ok()
    }
}
