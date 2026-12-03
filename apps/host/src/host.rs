//! One cloud space's host, start to exit (docs/cloud-host.md).
//!
//! ```text
//! boot   state bundle? ─200─▶ unpack (store, sessions) ─┐   404 ─▶ fresh
//!        clone: cache bundle or origin (partial) ───────┤   other ─▶ exit 4
//!        core (crates/runtime start_headless) ──────────┤
//!        kind cloud, project github:<o>/<r>, agents with a token,
//!        refs/theodore/cloud/<rs_…> ─▶ the space's checkpoint ref (or a seed)
//!        fleet preset ─▶ shard link (Bearer tcs1.…) ───▶ up
//! run    shard token: refresh 10 min before exp ─▶ reauth
//!        git token: refresh before expires_ms ─▶ 0600 file
//!        each checkpoint ─▶ push --force refs/theodore/cloud/<rs_…>
//!        every 5 min while a turn runs ─▶ PUT state
//! stop   SIGTERM / SIGINT ─▶ pause the turn (checkpoints) ─▶ own checkpoint
//!        ─▶ push the ref ─▶ PUT state ─▶ exit 0, all within 50 s
//! ```

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use theodore_app::{CloudPreset, Core, HostHooks, PresetPin, ShardAuth};
use theodore_contract::{AddProjectRequest, ProjectStatus, RestartReason};
use theodore_domain::{AgentId, HostKind, RepoRef};
use theodore_fleet_protocol::{DeviceKey, DeviceKind};
use theodore_ports::Secrets as _;
use tokio::sync::mpsc;

use crate::claims;
use crate::cloud::{Cloud, MAX_STATE_BYTES};
use crate::config::HostConfig;
use crate::git::{HostGit, cloud_ref};
use crate::logs::Scrubber;
use crate::state::{self, Layout};

/// How the process ends (docs/cloud-host.md "Exit codes").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// Stopped by SIGTERM / SIGINT, state saved.
    Ok = 0,
    /// The env is missing or wrong.
    Config = 2,
    /// The cloud refused the shard for good (token, version, key).
    Refused = 3,
    /// The state bundle or the clone couldn't be restored.
    Restore = 4,
    /// The core didn't start.
    Start = 5,
    /// Anything else (the re-exec failed, a panic).
    Internal = 70,
}

/// Within the 60 s the container gets between SIGTERM and SIGKILL.
pub const SHUTDOWN_BUDGET: Duration = Duration::from_secs(50);
/// How long an interrupted agent gets to end its turn at shutdown.
const PAUSE_WAIT: Duration = Duration::from_secs(15);
const PAUSE_BUDGET: Duration = Duration::from_secs(25);
/// The state bundle is saved this often while a turn runs.
pub const STATE_EVERY: Duration = Duration::from_secs(5 * 60);
/// The project's first clone, at most.
const PROJECT_READY_WITHIN: Duration = Duration::from_secs(15 * 60);
/// The git token is refreshed this long before it expires, or this often
/// when it doesn't say.
const GIT_TOKEN_AHEAD_MS: i64 = 10 * 60_000;
const GIT_TOKEN_EVERY: Duration = Duration::from_secs(45 * 60);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// The core's hooks: checkpoints go to the ref pusher; the space created
/// on a fresh store starts from the ref origin still has.
struct Hooks {
    space: String,
    checkpoints: mpsc::UnboundedSender<String>,
    /// `refs/theodore/cloud/<rs_…>` fetched at boot with no state bundle:
    /// what the space's worktree starts from when it's made again.
    seed: Mutex<Option<String>>,
}

impl HostHooks for Hooks {
    fn checkpointed(&self, space: &str) {
        let _ = self.checkpoints.send(space.to_string());
    }

    fn hosted_created(&self, local: &str, remote: &str, worktree: &Path) {
        if remote != self.space {
            return;
        }
        let Some(seed) = self.seed.lock().unwrap_or_else(|p| p.into_inner()).take() else {
            return;
        };
        // The files as the ref has them, over the new worktree's base; the
        // first checkpoint takes them in. Blocking and local: the space's
        // first turn waits for this.
        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .current_dir(worktree)
                .args(args)
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(std::process::Stdio::null())
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        };
        let ok = run(&["read-tree", "-u", "--reset", &seed]) && run(&["reset", "-q"]);
        if ok {
            tracing::info!(
                space = local,
                "restored the space's files from its cloud ref"
            );
        } else {
            tracing::warn!(
                space = local,
                error.code = "host.seed_failed",
                "couldn't restore the space's files from its cloud ref"
            );
        }
    }
}

/// What the loops and the shutdown share.
#[derive(Clone)]
pub struct Host {
    core: Core,
    cloud: Cloud,
    git: Arc<HostGit>,
    layout: Layout,
    space: String,
}

impl Host {
    /// The local id of the space this container hosts, once it exists.
    async fn local(&self) -> Option<String> {
        self.core
            .fleet_hosted_ids()
            .await
            .into_iter()
            .find(|(rs, _)| *rs == self.space)
            .map(|(_, local)| local)
    }

    /// Pushes the space's checkpoint ref to origin; `false`: nothing to
    /// push yet, or it failed (logged).
    pub async fn push_ref(&self) -> bool {
        let Some(local) = self.local().await else {
            return false;
        };
        let (repo, r) = match self.core.space_checkpoint_location(&local).await {
            Ok(x) => x,
            Err(e) => {
                tracing::warn!(error.code = "host.ref_push_failed", error = %e, "no checkpoint to push");
                return false;
            }
        };
        if !self.git.has_ref(&repo, &r).await {
            return false;
        }
        match self.git.push_ref(&repo, &r, &self.space).await {
            Ok(()) => {
                tracing::info!(space = %local, "pushed the checkpoint ref");
                true
            }
            Err(e) => {
                tracing::warn!(error.code = "host.ref_push_failed", error = %e, "couldn't push the checkpoint ref");
                false
            }
        }
    }

    /// Packs and uploads the state bundle.
    pub async fn save_state(&self) -> bool {
        save_state(&self.cloud, &self.layout, &self.space).await
    }
}

/// Packs `layout` and `PUT`s it as `space`'s state bundle.
pub async fn save_state(cloud: &Cloud, layout: &Layout, space: &str) -> bool {
    let l = layout.clone();
    let packed = tokio::task::spawn_blocking(move || state::pack(&l)).await;
    let bytes = match packed {
        Ok(Ok(b)) => b,
        Ok(Err(e)) => {
            tracing::warn!(error.code = "host.state_pack_failed", error = %e, "couldn't pack the state");
            return false;
        }
        Err(_) => return false,
    };
    if bytes.len() > MAX_STATE_BYTES {
        tracing::warn!(
            bytes = bytes.len(),
            error.code = "host.state_too_large",
            "the state bundle is over 512 MiB: not saved"
        );
        return false;
    }
    let n = bytes.len();
    match cloud.put_state(space, bytes).await {
        Ok(()) => {
            tracing::info!(bytes = n, "saved the state bundle");
            true
        }
        Err(e) => {
            tracing::warn!(error.code = e.code(), error = %e, "couldn't save the state bundle");
            false
        }
    }
}

/// Gets and unpacks `space`'s state bundle: `Ok(true)` restored,
/// `Ok(false)` none (fresh), `Err` anything else (the host must not go on:
/// its next save would replace the real state with an empty one).
pub async fn restore_state(cloud: &Cloud, layout: &Layout, space: &str) -> Result<bool, String> {
    match cloud.get_state(space).await {
        Ok(None) => Ok(false),
        Ok(Some(bytes)) => {
            let l = layout.clone();
            match tokio::task::spawn_blocking(move || state::unpack(&l, &bytes)).await {
                Ok(Ok(n)) => {
                    tracing::info!(files = n, "restored the state bundle");
                    Ok(true)
                }
                Ok(Err(e)) => Err(e.to_string()),
                Err(e) => Err(e.to_string()),
            }
        }
        Err(e) => Err(format!("{} ({})", e, e.code())),
    }
}

/// Runs the host until a signal or a fatal refusal.
pub async fn run(cfg: HostConfig, scrub: Scrubber) -> Exit {
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/root"));
    let layout = Layout {
        data_dir: cfg.data_dir.clone(),
        home,
    };
    if let Err(e) = std::fs::create_dir_all(&cfg.data_dir) {
        tracing::error!(error.code = "host.data_dir", error = %e, "can't make the data dir");
        return Exit::Restore;
    }
    let cloud = Cloud::new(&cfg.cloud_url, cfg.shard_token.clone());
    let git = Arc::new(HostGit::new(&cfg.data_dir));
    if let Err(e) = git.write_token(&cfg.git_token) {
        tracing::error!(error.code = "host.git_token", error = %e, "can't write the git credential");
        return Exit::Restore;
    }
    tracing::info!(space = %cfg.space, project = %cfg.repo.project_id(), machine = ?cfg.machine, "the cloud host is starting");

    // 1. The state, before the store is opened.
    let restored = match restore_state(&cloud, &layout, &cfg.space).await {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error.code = "host.state_restore_failed", error = %e, "couldn't restore the state bundle");
            return Exit::Restore;
        }
    };

    // 2. The clone, where the core's git looks for it.
    let repo_dir = git.repo_dir(&cfg.repo);
    let cached = if repo_dir.join("HEAD").exists() {
        None
    } else {
        cloud
            .get_cache(&cfg.repo.owner, &cfg.repo.name)
            .await
            .unwrap_or_else(|e| {
                tracing::info!(error.code = e.code(), "no clone cache");
                None
            })
    };
    let fresh = match git
        .prepare(
            &cfg.repo,
            &cfg.remote_url(),
            (&cfg.author_name, &cfg.author_email),
            cached,
        )
        .await
    {
        Ok(f) => f,
        Err(e) => {
            tracing::error!(error.code = "host.clone_failed", error = %e, "couldn't clone the project");
            return Exit::Restore;
        }
    };
    if fresh {
        let (git, cloud, repo) = (git.clone(), cloud.clone(), cfg.repo.clone());
        tokio::spawn(async move {
            if let Some(b) = git.cache_bundle(&repo).await
                && let Err(e) = cloud.put_cache(&repo.owner, &repo.name, b).await
            {
                tracing::info!(error.code = e.code(), "the clone cache wasn't updated");
            }
        });
    }

    // 3. The core, its secrets in memory only.
    let secrets = Arc::new(theodore_secrets::MemorySecrets::new());
    let key = match DeviceKey::from_seed(&cfg.seed()) {
        Ok(k) => k,
        Err(_) => return Exit::Config,
    };
    let _ = secrets.set(theodore_secrets::FLEET_DEVICE_KEY, key.to_secret());
    let _ = secrets.set(theodore_secrets::GITHUB_TOKEN, cfg.git_token.expose());
    let rt = match theodore_runtime::start_headless(theodore_runtime::Headless {
        data_dir: cfg.data_dir.clone(),
        secrets: secrets.clone(),
        shard: cfg.space.clone(),
        fleet: None,
        github_api: cfg
            .dev_github_api
            .as_deref()
            .and_then(|u| reqwest::Url::parse(u).ok()),
    })
    .await
    {
        Ok(rt) => rt,
        Err(e) => {
            tracing::error!(error.code = "host.core_failed", error = %e, "the core didn't start");
            return Exit::Start;
        }
    };
    let core = rt.core.clone();
    core.set_fleet_kind(DeviceKind::Cloud);
    core.set_pause_wait(PAUSE_WAIT);
    let (tx, rx) = mpsc::unbounded_channel();
    let hooks = Arc::new(Hooks {
        space: cfg.space.clone(),
        checkpoints: tx,
        seed: Mutex::new(None),
    });
    core.set_host_hooks(hooks.clone());

    // 4. The project, under the id the fleet starts it by.
    if let Err(e) = ensure_project(&core, &cfg).await {
        tracing::error!(error.code = "host.project_failed", error = %e, "the project isn't ready");
        core.shutdown();
        return Exit::Restore;
    }
    for agent in [AgentId::Claude, AgentId::Codex, AgentId::Gemini] {
        let on = cfg.agents.contains(&agent);
        if let Err(e) = core.set_agent_enabled(agent, on).await {
            tracing::warn!(agent = agent.as_str(), error = %e, "couldn't set the agent");
        }
    }

    // 5. The space's checkpoint ref from origin.
    let host = Host {
        core: core.clone(),
        cloud: cloud.clone(),
        git: git.clone(),
        layout: layout.clone(),
        space: cfg.space.clone(),
    };
    restore_ref(&host, &repo_dir, restored, &hooks).await;

    // 6. The fleet: preset, then the shard link.
    let preset = CloudPreset {
        name: "Theodore Cloud".into(),
        device_id: cfg.device_id.clone(),
        org: cfg.claims.org.clone(),
        trusted: cfg
            .trusted
            .iter()
            .map(|t| PresetPin {
                device_id: t.device_id.clone(),
                public_key: t.public_key.clone(),
                kind: t.kind.clone(),
                name: t.name.clone(),
                auto: if t.kind == "mcp" && t.auto.as_deref() == Some("edit") {
                    theodore_fleet_protocol::McpAuto::Edit
                } else {
                    theodore_fleet_protocol::McpAuto::Off
                },
            })
            .collect(),
    };
    if let Err(e) = core.fleet_preset_cloud(preset).await {
        tracing::error!(error.code = "host.preset_failed", error = %e, "couldn't preset the fleet");
        core.shutdown();
        return Exit::Start;
    }
    core.set_fleet_shard(ShardAuth {
        space: cfg.space.clone(),
        user: cfg.claims.user.clone(),
        org: cfg.claims.org.clone(),
        cloud_url: cfg.cloud_url.clone(),
        token: cfg.shard_token.expose().to_string(),
    });
    core.fleet_start_shard().await;
    tracing::info!(space = %cfg.space, restored, "the cloud host is up");

    // 7. The loops.
    let pusher = tokio::spawn(push_loop(host.clone(), rx));
    let shard_refresh = tokio::spawn(shard_token_loop(
        cloud.clone(),
        core.clone(),
        scrub.clone(),
        cfg.claims.exp_ms,
    ));
    let git_refresh = tokio::spawn(git_token_loop(
        cloud.clone(),
        git.clone(),
        secrets.clone(),
        scrub.clone(),
    ));
    let saver = tokio::spawn(state_loop(host.clone()));

    let why = wait_for_stop(&core).await;
    let started = Instant::now();
    for t in [&shard_refresh, &git_refresh, &saver] {
        t.abort();
    }
    let exit = match why {
        Stop::Signal(name) => {
            tracing::info!(signal = name, "stopping");
            Exit::Ok
        }
        Stop::Refused => {
            tracing::error!(
                error.code = "host.refused",
                error = core.fleet_error().unwrap_or_default(),
                "the cloud refused this shard"
            );
            Exit::Refused
        }
    };
    let remaining = SHUTDOWN_BUDGET.saturating_sub(started.elapsed());
    if tokio::time::timeout(remaining, shutdown(&host))
        .await
        .is_err()
    {
        tracing::warn!(
            error.code = "host.shutdown_timed_out",
            "the shutdown ran out of time"
        );
    }
    pusher.abort();
    core.shutdown();
    exit
}

enum Stop {
    Signal(&'static str),
    Refused,
}

async fn wait_for_stop(core: &Core) -> Stop {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut term), Ok(mut int)) = (
        signal(SignalKind::terminate()),
        signal(SignalKind::interrupt()),
    ) else {
        tracing::error!(error.code = "host.signals", "can't listen for signals");
        return Stop::Signal("none");
    };
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    loop {
        tokio::select! {
            _ = term.recv() => return Stop::Signal("SIGTERM"),
            _ = int.recv() => return Stop::Signal("SIGINT"),
            _ = tick.tick() => {
                if core.fleet_refused() {
                    return Stop::Refused;
                }
            }
        }
    }
}

/// The stop: no new turn, the running one paused (its edits checkpointed
/// as it ends, resumed on the next start), the host's own checkpoint, the
/// ref pushed, the state saved.
async fn shutdown(host: &Host) {
    let paused = tokio::time::timeout(
        PAUSE_BUDGET,
        host.core.pause_for_restart(RestartReason::Restart),
    )
    .await;
    if let Ok(p) = paused {
        tracing::info!(paused = p.paused, killed = p.killed, "turns paused");
    }
    if let Some(local) = host.local().await
        && let Err(e) = host.core.checkpoint_space_now(&local).await
    {
        tracing::warn!(error.code = "host.checkpoint_failed", error = %e, "the shutdown checkpoint failed");
    }
    let _ = tokio::time::timeout(Duration::from_secs(10), host.push_ref()).await;
    host.save_state().await;
}

async fn ensure_project(core: &Core, cfg: &HostConfig) -> Result<(), String> {
    let id = cfg.repo.project_id();
    if core
        .project_status(&id)
        .await
        .map_err(|e| e.to_string())?
        .is_none()
    {
        core.add_project(AddProjectRequest {
            repo: Some(RepoRef {
                host: HostKind::Github,
                owner: cfg.repo.owner.clone(),
                name: cfg.repo.name.clone(),
            }),
            path: None,
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    let deadline = Instant::now() + PROJECT_READY_WITHIN;
    loop {
        match core.project_status(&id).await.map_err(|e| e.to_string())? {
            Some(ProjectStatus::Ready) => return Ok(()),
            Some(ProjectStatus::Error) => return Err(format!("project {id} failed to clone")),
            _ if Instant::now() > deadline => return Err(format!("project {id} isn't ready")),
            _ => tokio::time::sleep(Duration::from_millis(250)).await,
        }
    }
}

/// The checkpoint ref, back from origin: under the space's own ref when
/// the store knows the space, else as a seed for when it's made again.
async fn restore_ref(host: &Host, repo_dir: &Path, restored: bool, hooks: &Hooks) {
    match host.local().await {
        Some(local) => {
            let r = theodore_ports::space_ref(&local);
            if host.git.has_ref(repo_dir, &r).await {
                return;
            }
            match host.git.fetch_ref(repo_dir, &host.space, &r).await {
                Ok(true) => tracing::info!(space = %local, "restored the checkpoint ref"),
                Ok(false) => {
                    tracing::warn!(space = %local, error.code = "host.no_cloud_ref", "the space has no checkpoint ref on origin")
                }
                Err(e) => {
                    tracing::warn!(error.code = "host.ref_fetch_failed", error = %e, "couldn't fetch the checkpoint ref")
                }
            }
        }
        None => {
            let seed = cloud_ref(&host.space);
            match host.git.fetch_ref(repo_dir, &host.space, &seed).await {
                Ok(true) => {
                    tracing::info!(
                        restored,
                        "the space comes back from its checkpoint ref with a fresh store"
                    );
                    *hooks.seed.lock().unwrap_or_else(|p| p.into_inner()) = Some(seed);
                }
                Ok(false) => {}
                Err(e) => {
                    tracing::info!(error.code = "host.ref_fetch_failed", error = %e, "no checkpoint ref fetched")
                }
            }
        }
    }
}

/// Each checkpoint of the hosted space ─▶ its ref on origin; a burst of
/// them is one push.
async fn push_loop(host: Host, mut rx: mpsc::UnboundedReceiver<String>) {
    while let Some(first) = rx.recv().await {
        let mut spaces = vec![first];
        while let Ok(s) = rx.try_recv() {
            spaces.push(s);
        }
        let Some(local) = host.local().await else {
            continue;
        };
        if spaces.contains(&local) {
            host.push_ref().await;
        }
    }
}

async fn shard_token_loop(cloud: Cloud, core: Core, scrub: Scrubber, mut exp_ms: i64) {
    loop {
        let wait = claims::refresh_in_ms(exp_ms, now_ms());
        tokio::time::sleep(Duration::from_millis(wait as u64)).await;
        match cloud.refresh_shard().await {
            Ok(token) => {
                scrub.add(token.expose().to_string());
                exp_ms =
                    claims::decode(token.expose()).map_or(now_ms() + 30 * 60_000, |c| c.exp_ms);
                core.fleet_shard_token(token.expose().to_string()).await;
                tracing::info!("refreshed the shard token");
            }
            Err(e) => {
                tracing::warn!(error.code = e.code(), error = %e, "couldn't refresh the shard token");
            }
        }
    }
}

/// Refreshes the GitHub token into the credential file and the core's
/// secrets (the GitHub API's token).
pub async fn refresh_git_token(
    cloud: &Cloud,
    git: &HostGit,
    secrets: &dyn theodore_ports::Secrets,
    scrub: &Scrubber,
) -> Option<Option<i64>> {
    match cloud.git_token().await {
        Ok(t) => {
            scrub.add(t.token.expose().to_string());
            if let Err(e) = git.write_token(&t.token) {
                tracing::warn!(error.code = "host.git_token", error = %e, "couldn't write the git token");
                return None;
            }
            let _ = secrets.set(theodore_secrets::GITHUB_TOKEN, t.token.expose());
            tracing::info!("refreshed the git token");
            Some(t.expires_ms)
        }
        Err(e) => {
            tracing::warn!(error.code = e.code(), error = %e, "couldn't refresh the git token");
            None
        }
    }
}

async fn git_token_loop(
    cloud: Cloud,
    git: Arc<HostGit>,
    secrets: Arc<theodore_secrets::MemorySecrets>,
    scrub: Scrubber,
) {
    let mut wait = GIT_TOKEN_EVERY;
    loop {
        tokio::time::sleep(wait).await;
        wait = match refresh_git_token(&cloud, &git, secrets.as_ref(), &scrub).await {
            Some(Some(exp)) => Duration::from_millis(
                (exp - GIT_TOKEN_AHEAD_MS - now_ms()).max(claims::REFRESH_MIN_MS) as u64,
            ),
            Some(None) => GIT_TOKEN_EVERY,
            None => Duration::from_millis(claims::REFRESH_MIN_MS as u64),
        };
    }
}

/// While a turn runs, the state is saved every [`STATE_EVERY`].
async fn state_loop(host: Host) {
    let mut tick = tokio::time::interval(STATE_EVERY);
    tick.tick().await;
    loop {
        tick.tick().await;
        if host.core.running_turns().await > 0 {
            host.save_state().await;
        }
    }
}
