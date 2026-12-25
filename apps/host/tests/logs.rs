//! No secret value ever reaches the log, whichever field carries it.

mod common;

use std::io::Write;
use std::sync::{Arc, Mutex};

use common::*;
use theodore_host::config::HostConfig;
use theodore_host::logs::{REDACTED, Scrubber, subscriber};

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[test]
fn secrets_are_scrubbed_from_every_line() {
    let cfg = HostConfig::from_vars(vars("https://api.theodore.cloud", "/data")).unwrap();
    let out = Captured::default();
    let scrub = Scrubber::new(cfg.secrets());
    let sub = subscriber(Box::new(out.clone()), scrub.clone(), Some("debug"));
    let refreshed = token(4_102_444_900_000, "b");
    tracing::subscriber::with_default(sub, || {
        tracing::info!(config = ?cfg, "starting");
        // A careless line: the value in the message and in a field.
        tracing::warn!(oops = %cfg.git_token.expose(), "git said {}", cfg.shard_token.expose());
        tracing::error!(error = %format!("auth failed for {ANTHROPIC}"), "agent");
        tracing::info!(seed = SEED_B64, "seed");
        // A token learned later is scrubbed too.
        scrub.add(refreshed.clone());
        tracing::info!(t = %refreshed, "refreshed");
    });
    let text = String::from_utf8(out.0.lock().unwrap().clone()).unwrap();
    assert_eq!(text.lines().count(), 5, "{text}");
    for line in text.lines() {
        let v: serde_json::Value = serde_json::from_str(line).expect("one JSON object per line");
        assert!(v["message"].is_string() && v["level"].is_string());
    }
    for s in secret_values().into_iter().chain([refreshed]) {
        assert!(!text.contains(&s), "{s} leaked: {text}");
    }
    assert!(text.contains(REDACTED) || text.contains("redacted"));
}
