//! The host's own secrets leave the process env before anything runs.
//!
//! ```text
//! stage 1 (the container's entrypoint, env as the cloud set it)
//!   read + check the config ─✗─▶ exit 2
//!   pipe ◀─ {THEODORE_SHARD_TOKEN, THEODORE_DEVICE_SEED, THEODORE_GIT_TOKEN} (JSON)
//!   exec(self) with those three removed, THEODORE_HOST_STAGE=run, stdin = the pipe
//! stage 2 (same pid: signals still land here)
//!   secrets ◀─ stdin; env + secrets ─▶ the config; every child inherits an env
//!   without them (agents also lose the other agents' tokens: AgentCli)
//! ```
//!
//! `exec` keeps the process and gives it a fresh environment, without the
//! `unsafe` that `std::env::remove_var` needs.

use std::collections::BTreeMap;
use std::io::{Read as _, Write as _};

use crate::config::HOST_SECRETS;

/// Set on the re-executed process.
pub const STAGE: &str = "THEODORE_HOST_STAGE";
pub const STAGE_RUN: &str = "run";

/// Whether this process is stage 2.
pub fn is_stage_two() -> bool {
    std::env::var(STAGE).as_deref() == Ok(STAGE_RUN)
}

/// The host's secrets out of `vars`, as stage 1 hands them over.
pub fn secrets_of(vars: &[(String, String)]) -> String {
    let map: BTreeMap<&str, &str> = vars
        .iter()
        .filter(|(k, _)| HOST_SECRETS.contains(&k.as_str()))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    serde_json::to_string(&map).unwrap_or_default()
}

/// Stage 2's env: `vars` minus the host's secrets, plus the stage marker.
pub fn child_env(vars: &[(String, String)]) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = vars
        .iter()
        .filter(|(k, _)| !HOST_SECRETS.contains(&k.as_str()) && k != STAGE)
        .cloned()
        .collect();
    out.push((STAGE.into(), STAGE_RUN.into()));
    out
}

/// Stage 2: the env plus the secrets read from stdin (once, to its end).
pub fn stage_two_vars() -> Vec<(String, String)> {
    let mut text = String::new();
    let _ = std::io::stdin().read_to_string(&mut text);
    let secrets: BTreeMap<String, String> = serde_json::from_str(&text).unwrap_or_default();
    let mut vars: Vec<(String, String)> = std::env::vars()
        .filter(|(k, _)| !HOST_SECRETS.contains(&k.as_str()))
        .collect();
    vars.extend(
        secrets
            .into_iter()
            .filter(|(k, _)| HOST_SECRETS.contains(&k.as_str())),
    );
    vars
}

/// Re-executes this binary as stage 2; returns only on failure.
pub fn exec_stage_two(vars: &[(String, String)]) -> std::io::Error {
    use std::os::unix::process::CommandExt as _;
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => return e,
    };
    let (reader, mut writer) = match std::io::pipe() {
        Ok(p) => p,
        Err(e) => return e,
    };
    // A few KiB: well within a pipe's buffer, so this never blocks.
    if let Err(e) = writer.write_all(secrets_of(vars).as_bytes()) {
        return e;
    }
    drop(writer);
    std::process::Command::new(exe)
        .env_clear()
        .envs(child_env(vars))
        .stdin(reader)
        .exec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage_two_gets_no_host_secret_in_its_env_and_all_of_them_on_stdin() {
        let vars = vec![
            ("THEODORE_SHARD_TOKEN".to_string(), "tcs1.x.y".to_string()),
            ("THEODORE_DEVICE_SEED".to_string(), "c2VlZA==".to_string()),
            ("THEODORE_GIT_TOKEN".to_string(), "ghs_abc".to_string()),
            ("THEODORE_SPACE".to_string(), "rs_1".to_string()),
            ("ANTHROPIC_API_KEY".to_string(), "sk-ant".to_string()),
            ("THEODORE_HOST_STAGE".to_string(), "spoofed".to_string()),
        ];
        let env = child_env(&vars);
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(
            keys,
            ["THEODORE_SPACE", "ANTHROPIC_API_KEY", "THEODORE_HOST_STAGE"]
        );
        assert!(env.contains(&(STAGE.into(), STAGE_RUN.into())));
        let handed: BTreeMap<String, String> = serde_json::from_str(&secrets_of(&vars)).unwrap();
        assert_eq!(handed.len(), 3);
        assert_eq!(handed["THEODORE_GIT_TOKEN"], "ghs_abc");
        assert!(!handed.contains_key("ANTHROPIC_API_KEY"));
    }
}
