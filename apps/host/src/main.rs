//! `theodore-host` (docs/cloud-host.md): exit codes in `theodore_host::Exit`.

use std::process::ExitCode;

use theodore_host::config::HostConfig;
use theodore_host::{Exit, host, logs, relaunch};

fn error_line(code: &str, message: &str) {
    let line = serde_json::json!({
        "level": "error",
        "target": "theodore_host",
        "kind": "log",
        "message": message,
        "error.code": code,
    });
    println!("{line}");
}

fn main() -> ExitCode {
    if !relaunch::is_stage_two() {
        let vars: Vec<(String, String)> = std::env::vars().collect();
        if let Err(e) = HostConfig::from_vars(vars.clone()) {
            // Names the variable, never its value.
            error_line("host.config", &e.to_string());
            return ExitCode::from(Exit::Config as u8);
        }
        let e = relaunch::exec_stage_two(&vars);
        error_line("host.exec", &format!("couldn't re-execute: {e}"));
        return ExitCode::from(Exit::Internal as u8);
    }
    let cfg = match HostConfig::from_vars(relaunch::stage_two_vars()) {
        Ok(c) => c,
        Err(e) => {
            error_line("host.config", &e.to_string());
            return ExitCode::from(Exit::Config as u8);
        }
    };
    let scrub = logs::Scrubber::new(cfg.secrets());
    logs::init(scrub.clone());
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            error_line("host.runtime", &e.to_string());
            return ExitCode::from(Exit::Internal as u8);
        }
    };
    let exit = rt.block_on(host::run(cfg, scrub));
    // Agents and commands still running get no say in the exit.
    rt.shutdown_timeout(std::time::Duration::from_secs(2));
    ExitCode::from(exit as u8)
}
