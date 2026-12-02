//! Automation (docs/automation.md): Settings → Integrations (connections,
//! "Run automation on this computer", repos), a project's Automation
//! section (its repo row, its schedules) and the runs list. The cloud
//! types mirror the HTTP API's JSON field for field; unknown fields are
//! ignored, and the core reads an unknown run status, source or device
//! kind as `other`.

use serde::{Deserialize, Serialize};
use specta::Type;

/// A provider an org connects (an install, a workspace).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AutomationProvider {
    Github,
    Linear,
    Slack,
}

impl AutomationProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            AutomationProvider::Github => "github",
            AutomationProvider::Linear => "linear",
            AutomationProvider::Slack => "slack",
        }
    }
}

/// What started a run (`RunView.provider`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AutomationSourceKind {
    Github,
    Linear,
    Slack,
    Schedule,
    /// A value from a newer cloud.
    Other,
}

/// Where a run goes first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AutomationRunOn {
    #[default]
    CloudFirst,
    ComputerFirst,
}

/// `RunStatus` (cloud/src/automation/types.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AutomationRunStatus {
    /// Accepted, not dispatched yet.
    Queued,
    /// `start_space` sent.
    Starting,
    Running,
    /// A question waits for a person.
    Waiting,
    /// The turn ended.
    Idle,
    /// Ended and shipped, or nothing to ship.
    Done,
    Failed,
    Stopped,
    /// Never started: not linked, not entitled, not opted in, no target.
    Refused,
    /// A value from a newer cloud.
    Other,
}

/// The org's automation device: kind `mcp` on the wire, "Theodore
/// Automation".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationDevice {
    pub id: String,
    pub name: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationConnection {
    pub provider: AutomationProvider,
    /// Installation id / Linear org id / Slack team id.
    pub account_id: String,
    pub account_name: String,
    pub connected_ms: u64,
}

/// The caller's linked identity at a provider (the GitHub login).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationIdentity {
    pub provider: AutomationProvider,
    pub login: String,
}

/// This computer, as Settings → Integrations shows it for "Run automation
/// on this computer".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationComputer {
    /// The fleet's id for this computer; `None` until it joined the fleet.
    pub device_id: Option<String>,
    pub name: String,
    /// This computer's fingerprint (empty until it has a fleet key).
    pub fingerprint: String,
    /// The automation device is pinned here with auto mode Edit (or more).
    pub runs_automation: bool,
    /// Pinned here, but auto mode is off or ended: starts would wait for a
    /// person's yes.
    pub pinned_without_auto: bool,
    /// `accept_remote` is on: without it nothing from another device runs.
    pub accepts_remote: bool,
    /// The fleet is on and connected now.
    pub connected: bool,
}

/// `automation_status`: everything Settings → Integrations needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationStatus {
    /// A Theodore cloud and account are configured in this build; `false`
    /// hides the feature.
    pub available: bool,
    /// Someone is signed in to the Theodore account.
    pub signed_in: bool,
    /// The org's plan includes automation (Pro/Team).
    pub entitled: bool,
    pub upgrade_url: Option<String>,
    pub device: Option<AutomationDevice>,
    pub connections: Vec<AutomationConnection>,
    pub identities: Vec<AutomationIdentity>,
    pub computer: AutomationComputer,
}

/// One repo the connected installs can see, and its automation settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationRepo {
    /// `owner/repo`.
    pub repo: String,
    pub provider: AutomationProvider,
    pub enabled: bool,
    pub run_on: AutomationRunOn,
    /// The computer for `computer_first` (or the fallback).
    pub device_id: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    /// The Linear team whose issues run on this repo.
    pub linear_team: Option<String>,
    /// Slack channels whose requests run on this repo.
    pub slack_channels: Vec<String>,
}

/// `automation_set_repo`: `PUT /v1/automation/repos/{owner}/{repo}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationRepoRequest {
    /// `owner/repo`.
    pub repo: String,
    pub enabled: bool,
    pub run_on: AutomationRunOn,
    pub device_id: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub linear_team: Option<String>,
    pub slack_channels: Vec<String>,
}

/// A schedule: a cron (5 fields, ≥ 1 h apart) in a timezone runs a task
/// on a repo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationSchedule {
    pub id: String,
    pub repo: String,
    pub cron: String,
    /// IANA, e.g. `Europe/Berlin`.
    pub timezone: String,
    pub task: String,
    pub enabled: bool,
    pub run_on: AutomationRunOn,
    pub device_id: Option<String>,
    pub next_run_ms: Option<u64>,
    pub last_run_id: Option<String>,
}

/// `automation_save_schedule`: `POST` (no id) or `PUT /{id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationScheduleRequest {
    /// `None`: a new schedule.
    pub id: Option<String>,
    pub repo: String,
    pub cron: String,
    pub timezone: String,
    pub task: String,
    pub enabled: bool,
    pub run_on: AutomationRunOn,
    pub device_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AutomationDeviceKind {
    Cloud,
    Computer,
    /// A value from a newer cloud.
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationRunDevice {
    pub id: String,
    pub kind: AutomationDeviceKind,
    pub name: String,
}

/// One run (`RunView`), newest first in `automation_runs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationRun {
    pub id: String,
    pub provider: AutomationSourceKind,
    pub repo: String,
    pub title: String,
    /// The issue, PR, Slack thread or schedule page.
    pub url: String,
    pub status: AutomationRunStatus,
    /// `rs_…` once started.
    pub space: Option<String>,
    pub device: Option<AutomationRunDevice>,
    pub pr_url: Option<String>,
    /// A refusal or failure code (`automation.*`, `plan.*`, `fleet.*`).
    pub error: Option<String>,
    pub created_ms: u64,
    pub updated_ms: u64,
    /// Filled in here, not by the cloud: the local space id when this
    /// computer hosts `space`.
    pub local_space: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AutomationDisconnectRequest {
    pub provider: AutomationProvider,
    pub account_id: String,
}
