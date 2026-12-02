//! A core run headless in a cloud container (`theodore-host`,
//! docs/cloud-host.md): the shard of the user's cloud device that hosts
//! exactly one space (docs/cloud-spaces.md "Shards"). Nothing here runs on
//! a desktop: every entry point is a setter only the host calls.
//!
//! ```text
//! host ─set_fleet_kind(Cloud)─▶ core: a daemon's "nobody here" rules
//!      ─set_fleet_shard(auth)─▶ fleet_wanted = the shard token, never an account
//!      ─fleet_shard_token(t)──▶ reconcile ─▶ Reauth(t) on the link
//!      ─set_host_hooks(h)─────▶ checkpointed(space)       (turn end, archive, ship, undo…)
//!                               hosted_created(local, rs, worktree)
//! start_space for another rs_ ─▶ fleet.invalid
//! ```

use std::path::{Path, PathBuf};
use std::sync::Arc;

use theodore_contract::{SpaceStatus, models};

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// What the host is told about, from the core. Called inline, so an
/// implementation returns at once (spawning its own work).
pub trait HostHooks: Send + Sync {
    /// A checkpoint of local space `space` was written: its ref
    /// (`refs/theodore/spaces/<space>` in the project's cache) moved.
    fn checkpointed(&self, space: &str) {
        let _ = space;
    }

    /// A space started for another device exists: its row and its worktree
    /// at `worktree`, its first turn not started yet. `remote` is its fleet
    /// id (`rs_…`).
    fn hosted_created(&self, local: &str, remote: &str, worktree: &Path) {
        let _ = (local, remote, worktree);
    }
}

/// The shard's credentials, as the host hands them over.
#[derive(Clone, PartialEq, Eq)]
pub struct ShardAuth {
    /// The one space (`rs_…`) this container hosts.
    pub space: String,
    /// The token's user and organization.
    pub user: String,
    pub org: String,
    /// The cloud's base URL.
    pub cloud_url: String,
    /// The current `tcs1.…` shard token.
    pub token: String,
}

impl std::fmt::Debug for ShardAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShardAuth")
            .field("space", &self.space)
            .field("org", &self.org)
            .field("cloud_url", &self.cloud_url)
            .field("token", &"<redacted>")
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub(crate) struct FleetShard {
    pub space: String,
    pub user: String,
    pub org: String,
    pub cloud_url: String,
    pub token: String,
    /// Bumped by every new token: a link the cloud refused for good
    /// (`Fatal`) is dialed again once a fresh token is in.
    pub generation: u64,
}

impl Core {
    /// Runs this core as the shard of a cloud device (docs/cloud-spaces.md):
    /// the link dials with `auth.token`, not an account session, and only
    /// `auth.space` may be started here. Set before the fleet connects.
    pub fn set_fleet_shard(&self, auth: ShardAuth) {
        *self.0.fleet.shard.lock().unwrap_or_else(|p| p.into_inner()) = Some(FleetShard {
            space: auth.space,
            user: auth.user,
            org: auth.org,
            cloud_url: auth.cloud_url,
            token: auth.token,
            generation: 1,
        });
    }

    /// A refreshed shard token: sent as `reauth` on the link now, and used
    /// for every later dial and blob call.
    pub async fn fleet_shard_token(&self, token: String) {
        {
            let mut shard = self.0.fleet.shard.lock().unwrap_or_else(|p| p.into_inner());
            let Some(s) = shard.as_mut() else { return };
            if s.token == token {
                return;
            }
            s.token = token;
            s.generation += 1;
        }
        self.fleet_reconcile().await;
    }

    /// Connects the shard now (after `set_fleet_kind`, `fleet_preset_cloud`
    /// and `set_fleet_shard`): its hosted spaces loaded, the link started.
    pub async fn fleet_start_shard(&self) {
        self.fleet_load_hosted().await;
        self.fleet_reconcile().await;
    }

    /// The cloud refused this shard for good (`Fatal`: unauthorized,
    /// version, key mismatch…) for its current token: no redial until a
    /// new one.
    pub fn fleet_refused(&self) -> bool {
        let Some(shard) = self.fleet_shard() else {
            return false;
        };
        let mem = self.fleet();
        !mem.connected && mem.fatal_at.as_ref() == Some(&(shard.generation, shard.org))
    }

    /// The link's last error, if it isn't connected.
    pub fn fleet_error(&self) -> Option<String> {
        self.fleet().error.clone()
    }

    pub(crate) fn fleet_shard(&self) -> Option<FleetShard> {
        self.0
            .fleet
            .shard
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// The one space a shard may host; `None` on any other device.
    pub(crate) fn fleet_only_space(&self) -> Option<String> {
        self.fleet_shard().map(|s| s.space)
    }

    /// The headless host's hooks; once per core.
    pub fn set_host_hooks(&self, hooks: Arc<dyn HostHooks>) {
        let _ = self.0.fleet.hooks.set(hooks);
    }

    /// Tells the host a checkpoint of `space` was written. Nothing on a
    /// desktop.
    pub(crate) fn note_checkpoint(&self, space: &str) {
        if let Some(h) = self.0.fleet.hooks.get() {
            h.checkpointed(space);
        }
    }

    pub(crate) fn note_hosted_created(&self, local: &str, remote: &str, worktree: &Path) {
        if let Some(h) = self.0.fleet.hooks.get() {
            h.hosted_created(local, remote, worktree);
        }
    }

    /// Whether the fleet link is up (welcomed).
    pub fn fleet_connected(&self) -> bool {
        self.fleet().connected
    }

    /// The spaces hosted here for other devices, as `(fleet id, local id)`.
    pub async fn fleet_hosted_ids(&self) -> Vec<(String, String)> {
        let store = self.0.deps.store.clone();
        tokio::task::spawn_blocking(move || store.fleet_hosted_all())
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default()
            .into_iter()
            .map(|r| (r.space, r.local_space))
            .collect()
    }

    /// Where local space `space`'s checkpoints live: the project's cache
    /// (as it is on disk, not fetched) and the ref in it.
    pub async fn space_checkpoint_location(&self, space: &str) -> AppResult<(PathBuf, String)> {
        let row = self.space_row(space).await?;
        let project = self.space_project(&row).await?;
        let repo = self
            .0
            .deps
            .git
            .cached_repo(&project.repo)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("no clone of {}", project.id)))?;
        Ok((repo, theodore_ports::space_ref(space)))
    }

    /// Checkpoints `space`'s uncommitted edits now, when no turn runs there
    /// (a running turn checkpoints as it ends): the host's own checkpoint
    /// before its container stops (docs/cloud-spaces.md "Persistence").
    /// `Ok(false)`: nothing to do (archived, running, no worktree).
    pub async fn checkpoint_space_now(&self, space: &str) -> AppResult<bool> {
        let _queue = self.space_queue_lock(space).await;
        let row = self.space_row(space).await?;
        if matches!(row.status, SpaceStatus::Running | SpaceStatus::Archived)
            || !Path::new(&row.worktree).exists()
        {
            return Ok(false);
        }
        self.0
            .deps
            .git
            .space_checkpoint(
                Path::new(&row.worktree),
                &row.id,
                &format!("{}: uncommitted changes at shutdown", row.name),
            )
            .await?;
        self.note_checkpoint(&row.id);
        Ok(true)
    }

    /// The ids of every local space (archived included).
    pub async fn local_space_ids(&self) -> Vec<String> {
        let store = self.0.deps.store.clone();
        tokio::task::spawn_blocking(move || store.all(models::SPACE))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default()
            .into_iter()
            .map(|r| r.id)
            .collect()
    }
}

/// A device the cloud host trusts from the start
/// (`THEODORE_TRUSTED_DEVICES`): the user's own, as the hub listed them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresetPin {
    pub device_id: String,
    pub public_key: String,
    /// `desktop`, `daemon`, `mobile` or `web`; `mcp` for the automation
    /// device.
    pub kind: String,
    pub name: String,
    /// The automation device's auto mode (Edit); `Off` for every other.
    pub auto: theodore_fleet_protocol::McpAuto,
}

/// The fleet settings a cloud container boots with (docs/cloud-host.md).
#[derive(Debug, Clone)]
pub struct CloudPreset {
    pub name: String,
    pub device_id: String,
    pub org: String,
    pub trusted: Vec<PresetPin>,
}

impl Core {
    /// Fleet on, remote spaces accepted up to Run, the given name, exactly
    /// `p.trusted` pinned (with their kinds), and `p.device_id` as this
    /// device's id in `p.org`. Replaces whatever a restored store had.
    pub async fn fleet_preset_cloud(&self, p: CloudPreset) -> AppResult<()> {
        let _g = self.0.fleet.settings_lock.lock().await;
        let mut s = self.fleet_settings().await;
        s.enabled = true;
        s.accept_remote = true;
        s.max_mode = theodore_fleet_protocol::FleetMode::Run;
        s.name = Some(p.name);
        s.delegates.clear();
        s.trusted_devices = p
            .trusted
            .into_iter()
            .filter(|t| crate::usecases::fleet::valid_device_id(&t.device_id))
            .map(|t| crate::usecases::fleet::TrustedDevice {
                device_id: t.device_id,
                public_key: t.public_key,
                name: crate::usecases::fleet::pin_name(&t.name),
                kind: Some(t.kind),
                // Never Full: Run from automation always waits.
                auto: match t.auto {
                    theodore_fleet_protocol::McpAuto::Full => {
                        theodore_fleet_protocol::McpAuto::Edit
                    }
                    a => a,
                },
                auto_until_ms: None,
            })
            .collect();
        self.fleet_save_settings(&s).await?;
        let store = self.0.deps.store.clone();
        let key = format!("fleet.device_id:{}", p.org);
        let id = serde_json::Value::String(p.device_id);
        tokio::task::spawn_blocking(move || store.kv_set(&key, &id))
            .await
            .map_err(AppError::join)??;
        Ok(())
    }
}

impl Core {
    /// Turns agent `agent` on or off for this device (`agents.<id>.enabled`,
    /// user scope): the cloud host offers only the agents whose token
    /// reached its env.
    pub async fn set_agent_enabled(
        &self,
        agent: theodore_domain::AgentId,
        on: bool,
    ) -> AppResult<()> {
        let key = format!("agents.{}.enabled", agent.as_str());
        let id = format!("user:{key}");
        let store = self.0.deps.store.clone();
        let look = id.clone();
        let exists = tokio::task::spawn_blocking(move || store.get(models::SETTING, &look))
            .await
            .map_err(AppError::join)??
            .is_some();
        let setting = theodore_contract::Setting {
            key,
            scope: "user".into(),
            value: serde_json::json!(on),
        };
        self.apply(vec![theodore_ports::NewAction {
            model: models::SETTING.into(),
            model_id: id,
            action: if exists {
                theodore_ports::SyncActionCode::C
            } else {
                theodore_ports::SyncActionCode::I
            },
            data: Some(
                serde_json::to_value(&setting).map_err(|e| AppError::Invalid(e.to_string()))?,
            ),
        }])
        .await?;
        Ok(())
    }

    /// Project `id`'s status, `None` when it isn't added.
    pub async fn project_status(
        &self,
        id: &str,
    ) -> AppResult<Option<theodore_contract::ProjectStatus>> {
        Ok(self.project_row(id).await?.map(|p| p.status))
    }
}
