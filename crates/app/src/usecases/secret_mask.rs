//! Stored secrets in what comes out (docs/spaces.md "Masking"): a value the
//! agent's command printed, its tool results, its replies, a file the UI
//! opens — all show `••••$NAME`, never the value.
//!
//! ```text
//! agent events ─▶ mask_event ─▶ tool payloads, the live view, the turn's
//!                               steps and reply ─▶ store, UI, fleet mirrors,
//!                               problem reports
//! file preview ─▶ mask_text ─▶ UI, other devices
//! ```
//!
//! Exact-match on the values registered with the redactor
//! (`telemetry::redact::register_named_secret`), whatever their shape. A
//! value split across two streamed pieces is masked once its whole block
//! arrives; one the agent re-encodes (base64, reversed) is not recognised.

use serde_json::Value;
use theodore_ports::{AgentEvent, ToolResultDetail};
use theodore_telemetry::redact::mask_named;

/// `s` with every stored secret's value replaced by `••••$NAME`.
pub(crate) fn mask_text(s: &str) -> String {
    mask_named(s)
}

fn mask_json(v: Value) -> Value {
    match v {
        Value::String(s) => Value::String(mask_text(&s)),
        Value::Array(a) => Value::Array(a.into_iter().map(mask_json).collect()),
        Value::Object(m) => Value::Object(m.into_iter().map(|(k, v)| (k, mask_json(v))).collect()),
        other => other,
    }
}

fn mask_detail(d: ToolResultDetail) -> ToolResultDetail {
    ToolResultDetail {
        stdout: d.stdout.map(|s| mask_text(&s)),
        stderr: d.stderr.map(|s| mask_text(&s)),
        ..d
    }
}

/// `event` with every text a person or the model could read masked.
pub(crate) fn mask_event(event: AgentEvent) -> AgentEvent {
    match event {
        AgentEvent::Text { text } => AgentEvent::Text {
            text: mask_text(&text),
        },
        AgentEvent::TextDelta { text } => AgentEvent::TextDelta {
            text: mask_text(&text),
        },
        AgentEvent::Thinking { text } => AgentEvent::Thinking {
            text: mask_text(&text),
        },
        AgentEvent::Plan { text } => AgentEvent::Plan {
            text: mask_text(&text),
        },
        AgentEvent::Nested { parent, event } => AgentEvent::Nested {
            parent,
            event: Box::new(mask_event(*event)),
        },
        AgentEvent::ToolCall { id, name, input } => AgentEvent::ToolCall {
            id,
            name,
            input: mask_json(input),
        },
        AgentEvent::ToolResult { id, ok, output } => AgentEvent::ToolResult {
            id,
            ok,
            output: mask_text(&output),
        },
        AgentEvent::ToolDetail { id, detail } => AgentEvent::ToolDetail {
            id,
            detail: mask_detail(detail),
        },
        AgentEvent::Done { final_text, usage } => AgentEvent::Done {
            final_text: mask_text(&final_text),
            usage,
        },
        AgentEvent::Error {
            message,
            stderr_tail,
        } => AgentEvent::Error {
            message: mask_text(&message),
            stderr_tail: mask_text(&stderr_tail),
        },
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use theodore_telemetry::redact::register_named_secret;

    #[test]
    fn a_stored_value_reads_as_its_name_everywhere_in_an_event() {
        register_named_secret("MASK_TEST_KEY", "value-for-the-mask-test");
        let masked = mask_event(AgentEvent::Nested {
            parent: "p".into(),
            event: Box::new(AgentEvent::ToolCall {
                id: "1".into(),
                name: "Bash".into(),
                input: serde_json::json!({"command": "curl -H value-for-the-mask-test", "n": 3}),
            }),
        });
        let AgentEvent::Nested { event, .. } = masked else {
            panic!("nested")
        };
        let AgentEvent::ToolCall { input, .. } = *event else {
            panic!("call")
        };
        assert_eq!(input["command"], "curl -H ••••$MASK_TEST_KEY");
        assert_eq!(input["n"], 3);
        assert_eq!(
            mask_text("out: value-for-the-mask-test!"),
            "out: ••••$MASK_TEST_KEY!"
        );
    }
}
