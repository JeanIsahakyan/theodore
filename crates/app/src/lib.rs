//! Use cases, sync engine, outbox, scheduler (plan §2.1, §3).
//!
//! `app` depends only on `domain` and `ports`; every adapter is injected
//! through `Deps`. The same `Core` runs inside Tauri and inside the CLI.

mod agent_defaults;
mod config;
mod core;
mod deps;
mod error;
mod outbox;
mod poll_plan;
mod poller;
mod reading;
mod settings;
mod snapshot;
mod sync;
mod usecases;
mod wire;

#[cfg(any(test, feature = "testkit"))]
pub mod testkit;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod account_gate_tests;
#[cfg(test)]
mod account_multi_tests;
#[cfg(test)]
mod account_org_tests;
#[cfg(test)]
mod account_tests;
#[cfg(test)]
mod activity_tests;
#[cfg(test)]
mod attachments_tests;
#[cfg(test)]
mod cloud_secrets_tests;
#[cfg(test)]
mod code_intel_tests;
#[cfg(test)]
mod fleet_cloud_tests;
#[cfg(test)]
mod fleet_tests;
#[cfg(test)]
mod team_tests;

#[cfg(test)]
mod git_integration_tests;

#[cfg(test)]
mod agent_accounts_tests;
#[cfg(test)]
mod config_editor_tests;
#[cfg(test)]
mod diff_media_integration_tests;
#[cfg(test)]
mod file_preview_tests;
#[cfg(test)]
mod interdiff_tests;
#[cfg(test)]
mod linear_tests;
#[cfg(test)]
mod mirror_tests;
#[cfg(test)]
mod offline_tests;
#[cfg(test)]
mod poll_budget_tests;
#[cfg(test)]
mod projects_tests;
#[cfg(test)]
mod reconcile_tests;
#[cfg(test)]
mod report_tests;
#[cfg(test)]
mod reports_tests;
#[cfg(test)]
mod review_config_tests;
#[cfg(test)]
mod ship_tests;
#[cfg(test)]
mod space_agent_tools_tests;
#[cfg(test)]
mod space_ask_tests;
#[cfg(test)]
mod space_checkpoints_tests;
#[cfg(test)]
mod space_children_tests;
#[cfg(test)]
mod space_commands_tests;
#[cfg(test)]
mod space_fix_ci_tests;
#[cfg(test)]
mod space_git_tests;
#[cfg(test)]
mod space_mentions_tests;
#[cfg(test)]
mod space_plan_tests;
#[cfg(test)]
mod space_pr_tests;
#[cfg(test)]
mod space_queue_tests;
#[cfg(test)]
mod space_restart_tests;
#[cfg(test)]
mod space_secrets_tests;
#[cfg(test)]
mod space_source_tests;
#[cfg(test)]
mod space_tasks_tests;
#[cfg(test)]
mod space_tools_tests;
#[cfg(test)]
mod space_turns_tests;
#[cfg(test)]
mod space_update_tests;
#[cfg(test)]
mod spaces_tests;

pub use agent_defaults::AgentDefaults;
pub use config::global_limits as code_intel_limits;
pub use core::{Core, Receivers};
pub use deps::{
    CodeTools, Deps, FleetTools, Grouper, GroupingAgent, OnPartial, RunTools, TokenStatus,
};
pub use error::{AppError, AppResult, GrouperError};
pub use snapshot::PrSnapshot;
pub use usecases::account::{AccountGate, resolve_client_id};
pub use usecases::code_intel::{CodeEdits, CodeRoot, CodeScope, LspPolicy, code_prompt};
pub use usecases::fleet_shard::{CloudPreset, HostHooks, PresetPin, ShardAuth};
pub use usecases::grouping::{SymbolLinkLimits, symbol_links};
pub use usecases::open_pr::parse_pr_ref;
pub use usecases::report::{
    AgentReport, FiledReport, MAX_FILED_PER_DAY, REPORT_AGENT_AUTO, ReportFiler,
};
pub use usecases::space_restart::{PAUSE_BUDGET, RestartPaused, continuation_text};
pub use usecases::spaces::space_chat_key;
pub use usecases::telemetry::TelemetrySettings;
