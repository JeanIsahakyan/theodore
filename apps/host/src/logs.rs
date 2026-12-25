//! Structured logs on stdout, one JSON object per line: the telemetry
//! crate's records (its redaction applied), then every secret value this
//! host holds replaced, whatever field it ended up in. Nothing goes
//! remote: no OTLP, no PostHog, no keys.

use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use theodore_telemetry::layer::{Shared, TelemetryLayer};
use theodore_telemetry::record::level_str;
use theodore_telemetry::sink::Sink;
use theodore_telemetry::{Record, Redactor};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::layer::SubscriberExt as _;

pub const REDACTED: &str = "[redacted]";

/// Writes each record as a JSON line to `out`, secrets scrubbed.
pub struct JsonLines {
    out: Mutex<Box<dyn Write + Send>>,
    scrub: Scrubber,
}

impl JsonLines {
    pub fn new(out: Box<dyn Write + Send>, scrub: Scrubber) -> Self {
        JsonLines {
            out: Mutex::new(out),
            scrub,
        }
    }
}

/// Replaces known secret values in text. Values shorter than 8 characters
/// are not scrubbed (they'd match ordinary words); none of ours are.
#[derive(Clone, Default)]
pub struct Scrubber(Arc<Mutex<Vec<String>>>);

impl Scrubber {
    pub fn new(values: impl IntoIterator<Item = String>) -> Self {
        let s = Scrubber::default();
        for v in values {
            s.add(v);
        }
        s
    }

    /// A value learned later (a refreshed token).
    pub fn add(&self, value: String) {
        if value.len() < 8 {
            return;
        }
        let mut v = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if !v.contains(&value) {
            v.push(value);
            // Longest first: a token that contains another is replaced whole.
            v.sort_by_key(|s| std::cmp::Reverse(s.len()));
        }
    }

    pub fn text(&self, s: &str) -> String {
        let v = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let mut out = s.to_string();
        for secret in v.iter() {
            if out.contains(secret.as_str()) {
                out = out.replace(secret.as_str(), REDACTED);
            }
        }
        out
    }
}

pub fn line(r: &Record, scrub: &Scrubber) -> String {
    let mut obj = serde_json::Map::new();
    obj.insert("ts_ms".into(), r.ts_ms.into());
    obj.insert("level".into(), level_str(r.level).into());
    obj.insert("target".into(), r.target.clone().into());
    obj.insert("kind".into(), r.kind.as_str().into());
    obj.insert("message".into(), r.message.clone().into());
    for (k, v) in &r.fields {
        obj.entry(k.clone()).or_insert_with(|| v.clone());
    }
    scrub.text(&serde_json::Value::Object(obj).to_string())
}

impl Sink for JsonLines {
    fn write(&self, record: &Record) {
        let text = line(record, &self.scrub);
        let mut out = self.out.lock().unwrap_or_else(|p| p.into_inner());
        let _ = writeln!(out, "{text}");
    }

    fn flush(&self, _timeout: Duration) {
        let _ = self.out.lock().unwrap_or_else(|p| p.into_inner()).flush();
    }
}

/// The host's subscriber: `THEODORE_LOG` (a level or directives, default
/// `info`) over the telemetry layer writing JSON lines to `out`.
pub fn subscriber(
    out: Box<dyn Write + Send>,
    scrub: Scrubber,
    level: Option<&str>,
) -> impl tracing::Subscriber + Send + Sync {
    let sink: Arc<dyn Sink> = Arc::new(JsonLines::new(out, scrub));
    let shared = Arc::new(Shared::new(
        Redactor::new(dirs::home_dir(), "theodore-host"),
        vec![sink],
    ));
    let filter = EnvFilter::try_new(theodore_telemetry::filter_directives(level))
        .unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::registry()
        .with(filter)
        .with(TelemetryLayer::new(shared))
}

/// Installs the stdout subscriber for the process.
pub fn init(scrub: Scrubber) {
    let level = std::env::var("THEODORE_LOG").ok();
    let _ = tracing::subscriber::set_global_default(subscriber(
        Box::new(std::io::stdout()),
        scrub,
        level.as_deref(),
    ));
}
