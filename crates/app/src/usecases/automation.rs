//! Automation, desktop side (docs/automation.md "Desktop"): a client of the
//! cloud's `/v1/automation/*` (through `AutomationPort`, Bearer = the
//! active account's access token) and "Run automation on this computer".
//!
//! ```text
//! UI ─automation_*─▶ Core ─access token, cloud URL─▶ AutomationPort ─▶ cloud
//!                      └─ errors: AppError::Cloud(code) ─▶ the UI says it in place
//!
//! automation_set_local(on)
//!   on  ─▶ GET status ─▶ automation device {id, fingerprint F}
//!        ─▶ fleet lists it, kind mcp, fingerprint(listed key) = F?  no ─▶ refused
//!        ─▶ pin it here (fleet_trust_device) ─▶ auto mode Edit (fleet_apply_auto)
//!        ─▶ POST /trust {this device, its fingerprint}
//!              failed ─▶ pin and auto back as they were ─▶ the error
//!   off ─▶ auto off, unpin ─▶ DELETE /trust/{this device}
//! ```

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use theodore_contract::{
    AutomationComputer, AutomationConnection, AutomationDevice, AutomationDeviceKind,
    AutomationDisconnectRequest, AutomationIdentity, AutomationProvider, AutomationRepo,
    AutomationRepoRequest, AutomationRun, AutomationRunDevice, AutomationRunOn,
    AutomationRunStatus, AutomationSchedule, AutomationScheduleRequest, AutomationSourceKind,
    AutomationStatus, FleetTrustRequest,
};
use theodore_fleet_protocol::{DeviceKind, McpAuto, fingerprint};
use theodore_ports::{CloudAccess, CloudApiError, HttpMethod};

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// The kv key of the automation device last pinned by the toggle: lets
/// "off" find it while the cloud can't be reached.
pub const AUTOMATION_DEVICE_KEY: &str = "automation.device";
/// `automation_runs` asks for at most this many.
pub const MAX_RUNS: u32 = 200;
const MAX_TASK: usize = 4000;

/// `GET /v1/automation/status`, as the cloud sends it.
#[derive(Debug, Deserialize)]
struct CloudStatus {
    entitled: bool,
    #[serde(default)]
    upgrade_url: Option<String>,
    #[serde(default)]
    device: Option<AutomationDevice>,
    #[serde(default)]
    connections: Vec<AutomationConnection>,
    #[serde(default)]
    identities: Vec<AutomationIdentity>,
}

/// A `RunView`, as the cloud sends it: its enums as strings, so a value
/// from a newer cloud reads as `Other` instead of failing the list.
#[derive(Debug, Deserialize)]
struct CloudRun {
    id: String,
    provider: String,
    repo: String,
    title: String,
    url: String,
    status: String,
    #[serde(default)]
    space: Option<String>,
    #[serde(default)]
    device: Option<CloudRunDevice>,
    #[serde(default)]
    pr_url: Option<String>,
    #[serde(default)]
    error: Option<String>,
    created_ms: u64,
    updated_ms: u64,
}

#[derive(Debug, Deserialize)]
struct CloudRunDevice {
    id: String,
    kind: String,
    name: String,
}

/// A plain string as one of `T`'s snake_case values, else `other`.
fn or_other<T: DeserializeOwned>(v: &str, other: T) -> T {
    serde_json::from_value(Value::String(v.to_string())).unwrap_or(other)
}

impl From<CloudRun> for AutomationRun {
    fn from(r: CloudRun) -> Self {
        AutomationRun {
            id: r.id,
            provider: or_other(&r.provider, AutomationSourceKind::Other),
            repo: r.repo,
            title: r.title,
            url: r.url,
            status: or_other(&r.status, AutomationRunStatus::Other),
            space: r.space,
            device: r.device.map(|d| AutomationRunDevice {
                id: d.id,
                kind: or_other(&d.kind, AutomationDeviceKind::Other),
                name: d.name,
            }),
            pr_url: r.pr_url,
            error: r.error,
            created_ms: r.created_ms,
            updated_ms: r.updated_ms,
            local_space: None,
        }
    }
}

/// A repo row, as the cloud sends it (optional fields may be missing).
#[derive(Debug, Deserialize)]
struct CloudRepo {
    repo: String,
    provider: AutomationProvider,
    enabled: bool,
    #[serde(default)]
    run_on: AutomationRunOn,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    linear_team: Option<String>,
    #[serde(default)]
    slack_channels: Option<Vec<String>>,
}

impl From<CloudRepo> for AutomationRepo {
    fn from(r: CloudRepo) -> Self {
        AutomationRepo {
            repo: r.repo,
            provider: r.provider,
            enabled: r.enabled,
            run_on: r.run_on,
            device_id: r.device_id,
            agent: r.agent,
            model: r.model,
            linear_team: r.linear_team,
            slack_channels: r.slack_channels.unwrap_or_default(),
        }
    }
}

/// A schedule, as the cloud sends it.
#[derive(Debug, Deserialize)]
struct CloudSchedule {
    id: String,
    repo: String,
    cron: String,
    timezone: String,
    task: String,
    enabled: bool,
    #[serde(default)]
    run_on: AutomationRunOn,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    next_run_ms: Option<u64>,
    #[serde(default)]
    last_run_id: Option<String>,
}

impl From<CloudSchedule> for AutomationSchedule {
    fn from(s: CloudSchedule) -> Self {
        AutomationSchedule {
            id: s.id,
            repo: s.repo,
            cron: s.cron,
            timezone: s.timezone,
            task: s.task,
            enabled: s.enabled,
            run_on: s.run_on,
            device_id: s.device_id,
            next_run_ms: s.next_run_ms,
            last_run_id: s.last_run_id,
        }
    }
}

#[derive(Debug, Deserialize)]
struct ConnectUrl {
    url: String,
}

/// `owner/repo`, each part a GitHub name: safe in a route as is.
pub(crate) fn valid_repo(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let ok = |p: Option<&str>| {
        p.is_some_and(|p| {
            !p.is_empty()
                && p.len() <= 100
                && p != "."
                && p != ".."
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
    };
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

/// An id the cloud made (a run, a schedule, an account): safe in a route.
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
}

/// Five fields of a cron's characters; the cloud checks the rest (≥ 1 h
/// apart, the values' ranges).
pub(crate) fn valid_cron(cron: &str) -> bool {
    let fields: Vec<&str> = cron.split_whitespace().collect();
    fields.len() == 5
        && fields.iter().all(|f| {
            f.chars()
                .all(|c| c.is_ascii_digit() || matches!(c, '*' | ',' | '-' | '/'))
        })
}

/// Where a connect page may send the browser: https, or http on loopback
/// (a dev cloud).
fn valid_connect_url(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|u| match u.scheme() {
        "https" => true,
        "http" => matches!(u.host_str(), Some("127.0.0.1" | "localhost")),
        _ => false,
    })
}

fn invalid(m: impl Into<String>) -> AppError {
    AppError::Invalid(m.into())
}

impl Core {
    /// A Theodore cloud and an account provider in this build, and an
    /// automation client in this mode.
    async fn automation_available(&self) -> bool {
        self.0.deps.automation.enabled()
            && self
                .account_config()
                .await
                .is_some_and(|c| c.cloud_url.is_some())
    }

    /// The cloud and a current token; `None` while signed out. Unavailable
    /// here: `cloud.unavailable`.
    async fn automation_access(&self) -> AppResult<Option<CloudAccess>> {
        if !self.automation_available().await {
            return Err(AppError::Cloud(CloudApiError::Unavailable));
        }
        let cloud_url = self
            .account_cloud_url()
            .await
            .ok_or(AppError::Cloud(CloudApiError::Unavailable))?;
        Ok(self
            .account_access_token()
            .await?
            .map(|access_token| CloudAccess {
                cloud_url,
                access_token,
            }))
    }

    /// One call; signed out: `AccountRequired`.
    async fn automation_call(
        &self,
        method: HttpMethod,
        path: &str,
        body: Option<Value>,
    ) -> AppResult<Option<Value>> {
        let access = self
            .automation_access()
            .await?
            .ok_or(AppError::AccountRequired)?;
        self.0
            .deps
            .automation
            .call(&access, method, path, body)
            .await
            .map_err(|e| {
                tracing::info!(error.code = %e.code(), method = method.as_str(), "automation call refused");
                AppError::Cloud(e)
            })
    }

    /// One call whose answer is `T`.
    async fn automation_get<T: DeserializeOwned>(
        &self,
        method: HttpMethod,
        path: &str,
        body: Option<Value>,
    ) -> AppResult<T> {
        let v = self
            .automation_call(method, path, body)
            .await?
            .ok_or_else(|| AppError::Cloud(CloudApiError::Malformed("no answer".into())))?;
        serde_json::from_value(v)
            .map_err(|e| AppError::Cloud(CloudApiError::Malformed(e.to_string())))
    }

    /// The automation device the toggle pinned last, if any.
    async fn automation_remembered_device(&self) -> Option<String> {
        let store = self.0.deps.store.clone();
        tokio::task::spawn_blocking(move || store.kv_get(AUTOMATION_DEVICE_KEY))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .and_then(|v| v.as_str().map(str::to_string))
    }

    async fn automation_remember_device(&self, id: Option<&str>) {
        let store = self.0.deps.store.clone();
        let v = id.map_or(Value::Null, |id| Value::String(id.to_string()));
        let saved =
            tokio::task::spawn_blocking(move || store.kv_set(AUTOMATION_DEVICE_KEY, &v)).await;
        if !matches!(saved, Ok(Ok(()))) {
            tracing::warn!(
                error.code = "store.db",
                "couldn't remember the automation device"
            );
        }
    }

    /// This computer as "Run automation on this computer" shows it, for
    /// the automation device `device` (else the one pinned last).
    async fn automation_computer(&self, device: Option<&str>) -> AutomationComputer {
        let s = self.fleet_settings().await;
        let name = self.fleet_name(&s).await;
        let (device_id, connected) = {
            let mem = self.fleet();
            (mem.device_id.clone(), mem.connected)
        };
        let fp = if device_id.is_some() {
            self.fleet_key()
                .await
                .map(|k| fingerprint(&k.public_key()))
                .unwrap_or_default()
        } else {
            String::new()
        };
        let auto_id = match device {
            Some(d) => Some(d.to_string()),
            None => self.automation_remembered_device().await,
        };
        let now = self.0.deps.clock.now().max(0) as u64;
        let pin = auto_id
            .as_deref()
            .and_then(|id| s.trusted_devices.iter().find(|t| t.device_id == id));
        let auto = pin.map(|p| p.auto_at(now));
        AutomationComputer {
            device_id,
            name,
            fingerprint: fp,
            runs_automation: matches!(auto, Some(McpAuto::Edit | McpAuto::Full)),
            pinned_without_auto: auto == Some(McpAuto::Off),
            accepts_remote: s.accept_remote,
            connected,
        }
    }

    /// Settings → Integrations: the cloud's status and this computer.
    /// `available: false` when not in this build, signed out, or the cloud
    /// has automation off (its routes answer 404).
    pub async fn automation_status(&self) -> AppResult<AutomationStatus> {
        let mut out = AutomationStatus {
            available: false,
            signed_in: false,
            entitled: false,
            upgrade_url: None,
            device: None,
            connections: Vec::new(),
            identities: Vec::new(),
            computer: self.automation_computer(None).await,
        };
        if !self.automation_available().await {
            return Ok(out);
        }
        // Signed out: whether the cloud has automation on is unknown, so
        // nothing of it is shown.
        if self.automation_access().await?.is_none() {
            return Ok(out);
        }
        // A cloud with automation off (its `AUTOMATION_ENABLED` flag)
        // answers 404 on every automation route: not available, no error.
        let cloud: CloudStatus = match self
            .automation_get(HttpMethod::Get, "/v1/automation/status", None)
            .await
        {
            Err(AppError::Cloud(CloudApiError::Api { status: 404, .. })) => return Ok(out),
            r => r?,
        };
        out.available = true;
        out.signed_in = true;
        if let Some(d) = &cloud.device {
            out.computer = self.automation_computer(Some(&d.id)).await;
        }
        out.entitled = cloud.entitled;
        out.upgrade_url = cloud.upgrade_url.filter(|u| valid_connect_url(u));
        out.device = cloud.device;
        out.connections = cloud.connections;
        out.identities = cloud.identities;
        Ok(out)
    }

    /// The page to open in the browser to connect `provider` (the GitHub
    /// App install, Linear or Slack OAuth).
    pub async fn automation_connect(&self, provider: AutomationProvider) -> AppResult<String> {
        let path = format!("/v1/automation/connect/{}", provider.as_str());
        let got: ConnectUrl = self
            .automation_get(HttpMethod::Post, &path, Some(json!({})))
            .await?;
        if !valid_connect_url(&got.url) {
            return Err(AppError::Cloud(CloudApiError::Malformed(
                "the connect page isn't an https URL".into(),
            )));
        }
        tracing::info!(provider = provider.as_str(), "automation connect started");
        Ok(got.url)
    }

    pub async fn automation_disconnect(
        &self,
        req: AutomationDisconnectRequest,
    ) -> AppResult<AutomationStatus> {
        if !valid_id(&req.account_id) {
            return Err(invalid("that account id isn't valid"));
        }
        let path = format!(
            "/v1/automation/connections/{}/{}",
            req.provider.as_str(),
            req.account_id
        );
        self.automation_call(HttpMethod::Delete, &path, None)
            .await?;
        tracing::info!(provider = req.provider.as_str(), "automation disconnected");
        self.automation_status().await
    }

    pub async fn automation_repos(&self) -> AppResult<Vec<AutomationRepo>> {
        let rows: Vec<CloudRepo> = self
            .automation_get(HttpMethod::Get, "/v1/automation/repos", None)
            .await?;
        Ok(rows.into_iter().map(AutomationRepo::from).collect())
    }

    pub async fn automation_set_repo(
        &self,
        req: AutomationRepoRequest,
    ) -> AppResult<AutomationRepo> {
        if !valid_repo(&req.repo) {
            return Err(invalid("a repo is owner/name"));
        }
        let channels: Vec<String> = req
            .slack_channels
            .iter()
            .map(|c| c.trim().trim_start_matches('#').to_string())
            .filter(|c| !c.is_empty())
            .collect();
        if channels.len() > 20 || channels.iter().any(|c| c.len() > 80) {
            return Err(invalid("at most 20 Slack channels of up to 80 characters"));
        }
        let opt = |v: &Option<String>| {
            v.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let body = json!({
            "enabled": req.enabled,
            "run_on": req.run_on,
            "device_id": opt(&req.device_id),
            "agent": opt(&req.agent),
            "model": opt(&req.model),
            "linear_team": opt(&req.linear_team),
            "slack_channels": channels,
        });
        let path = format!("/v1/automation/repos/{}", req.repo);
        let row: CloudRepo = self
            .automation_get(HttpMethod::Put, &path, Some(body))
            .await?;
        tracing::info!(enabled = req.enabled, "automation repo saved");
        Ok(row.into())
    }

    pub async fn automation_schedules(&self) -> AppResult<Vec<AutomationSchedule>> {
        let rows: Vec<CloudSchedule> = self
            .automation_get(HttpMethod::Get, "/v1/automation/schedules", None)
            .await?;
        Ok(rows.into_iter().map(AutomationSchedule::from).collect())
    }

    /// Creates (`id: None`) or replaces a schedule.
    pub async fn automation_save_schedule(
        &self,
        req: AutomationScheduleRequest,
    ) -> AppResult<AutomationSchedule> {
        if !valid_repo(&req.repo) {
            return Err(invalid("a repo is owner/name"));
        }
        let cron = req.cron.split_whitespace().collect::<Vec<_>>().join(" ");
        if !valid_cron(&cron) {
            return Err(invalid(
                "a schedule is a cron of five fields, e.g. 0 9 * * 1",
            ));
        }
        let timezone = req.timezone.trim();
        if timezone.is_empty() || timezone.len() > 64 {
            return Err(invalid("pick a timezone"));
        }
        let task = req.task.trim();
        if task.is_empty() {
            return Err(invalid("say what the agent should do"));
        }
        if task.chars().count() > MAX_TASK {
            return Err(invalid(format!("a task is at most {MAX_TASK} characters")));
        }
        let body = json!({
            "repo": req.repo,
            "cron": cron,
            "timezone": timezone,
            "task": task,
            "enabled": req.enabled,
            "run_on": req.run_on,
            "device_id": req.device_id.as_deref().map(str::trim).filter(|d| !d.is_empty()),
        });
        let saved: CloudSchedule = match req.id.as_deref() {
            None => {
                self.automation_get(HttpMethod::Post, "/v1/automation/schedules", Some(body))
                    .await?
            }
            Some(id) if valid_id(id) => {
                let path = format!("/v1/automation/schedules/{id}");
                self.automation_get(HttpMethod::Put, &path, Some(body))
                    .await?
            }
            Some(_) => return Err(invalid("that schedule id isn't valid")),
        };
        tracing::info!(new = req.id.is_none(), "automation schedule saved");
        Ok(saved.into())
    }

    pub async fn automation_delete_schedule(&self, id: &str) -> AppResult<()> {
        if !valid_id(id) {
            return Err(invalid("that schedule id isn't valid"));
        }
        let path = format!("/v1/automation/schedules/{id}");
        self.automation_call(HttpMethod::Delete, &path, None)
            .await?;
        Ok(())
    }

    /// The latest runs, newest first; each run this computer hosts carries
    /// its local space.
    pub async fn automation_runs(&self, limit: u32) -> AppResult<Vec<AutomationRun>> {
        let limit = limit.clamp(1, MAX_RUNS);
        let path = format!("/v1/automation/runs?limit={limit}");
        let runs: Vec<CloudRun> = self.automation_get(HttpMethod::Get, &path, None).await?;
        let mut runs: Vec<AutomationRun> = runs.into_iter().map(AutomationRun::from).collect();
        let mem = self.fleet();
        for r in &mut runs {
            r.local_space = r
                .space
                .as_ref()
                .and_then(|s| mem.hosted.get(s))
                .map(|h| h.row.local_space.clone());
        }
        Ok(runs)
    }

    pub async fn automation_stop_run(&self, id: &str) -> AppResult<()> {
        if !valid_id(id) {
            return Err(invalid("that run id isn't valid"));
        }
        let path = format!("/v1/automation/runs/{id}/stop");
        self.automation_call(HttpMethod::Post, &path, Some(json!({})))
            .await?;
        tracing::info!("automation run stopped");
        Ok(())
    }

    /// "Run automation on this computer": on pins the automation device
    /// here with auto mode Edit and tells the cloud this computer may take
    /// its runs; off undoes both.
    pub async fn automation_set_local(&self, on: bool) -> AppResult<AutomationStatus> {
        if on {
            self.automation_local_on().await?;
        } else {
            self.automation_local_off().await?;
        }
        self.automation_status().await
    }

    async fn automation_local_on(&self) -> AppResult<()> {
        let cloud: CloudStatus = self
            .automation_get(HttpMethod::Get, "/v1/automation/status", None)
            .await?;
        let device = cloud.device.ok_or_else(|| {
            invalid("automation isn't set up for this organization yet: try again in a minute")
        })?;
        let me = self.fleet().device_id.clone().ok_or_else(|| {
            invalid(
                "turn on Devices on this computer first: automation reaches it through the fleet",
            )
        })?;
        let listed = self
            .fleet()
            .devices
            .iter()
            .find(|d| d.device_id == device.id)
            .cloned()
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "{} isn't in this organization's device list yet: try again in a minute",
                    device.name
                ))
            })?;
        if listed.info.kind != DeviceKind::Mcp {
            return Err(invalid(
                "the automation device the cloud names isn't an automation device",
            ));
        }
        if fingerprint(&listed.public_key) != device.fingerprint {
            return Err(invalid(format!(
                "{}'s key doesn't match the fingerprint the cloud gave: not trusted",
                device.name
            )));
        }
        let my_fp = fingerprint(&self.fleet_key().await?.public_key());

        let before = self
            .fleet_settings()
            .await
            .trusted_devices
            .into_iter()
            .find(|t| t.device_id == device.id);
        let pinned_already = before
            .as_ref()
            .is_some_and(|b| b.public_key == listed.public_key);
        if !pinned_already {
            self.fleet_trust_device(FleetTrustRequest {
                device_id: device.id.clone(),
                trusted: true,
                public_key: Some(listed.public_key.clone()),
            })
            .await?;
        }
        self.fleet_apply_auto(&device.id, McpAuto::Edit, None, "automation")
            .await?;
        self.automation_remember_device(Some(&device.id)).await;

        let told = self
            .automation_call(
                HttpMethod::Post,
                "/v1/automation/trust",
                Some(json!({ "device_id": me, "fingerprint": my_fp })),
            )
            .await;
        if let Err(e) = told {
            // Back as it was: the cloud wouldn't send runs here anyway.
            match &before {
                Some(b) if pinned_already => {
                    let _ = self
                        .fleet_apply_auto(&device.id, b.auto, b.auto_until_ms, "automation")
                        .await;
                }
                _ => {
                    let _ = self
                        .fleet_trust_device(FleetTrustRequest {
                            device_id: device.id.clone(),
                            trusted: false,
                            public_key: None,
                        })
                        .await;
                    self.automation_remember_device(None).await;
                }
            }
            return Err(e);
        }
        tracing::info!(device = %device.id, "automation runs on this computer");
        Ok(())
    }

    async fn automation_local_off(&self) -> AppResult<()> {
        // The cloud's word first; unreachable, the one pinned last.
        let from_cloud = match self
            .automation_get::<CloudStatus>(HttpMethod::Get, "/v1/automation/status", None)
            .await
        {
            Ok(s) => s.device.map(|d| d.id),
            Err(_) => None,
        };
        let device = match from_cloud {
            Some(d) => Some(d),
            None => self.automation_remembered_device().await,
        };
        // Here first: from now on nothing of it runs without a yes.
        if let Some(d) = &device {
            let pinned = self
                .fleet_settings()
                .await
                .trusted_devices
                .iter()
                .any(|t| &t.device_id == d);
            if pinned {
                self.fleet_trust_device(FleetTrustRequest {
                    device_id: d.clone(),
                    trusted: false,
                    public_key: None,
                })
                .await?;
            }
        }
        self.automation_remember_device(None).await;
        let me = self.fleet().device_id.clone();
        if let Some(me) = me {
            let path = format!("/v1/automation/trust/{me}");
            match self.automation_call(HttpMethod::Delete, &path, None).await {
                Ok(_) => {}
                // Never pinned there: nothing to undo.
                Err(AppError::Cloud(CloudApiError::Api { status: 404, .. })) => {}
                Err(e) => return Err(e),
            }
        }
        tracing::info!("automation no longer runs on this computer");
        Ok(())
    }
}
