//! Keys sent in a message (docs/spaces.md "Secrets", "Sent keys"): a message
//! that holds something key-like never reaches the history or the model as
//! typed. Theodore stores each one as a secret and puts `$NAME` in its place
//! first.
//!
//! ```text
//! composer ─┐
//! phone ────┼─▶ space_send_inner ─▶ redact_sent_keys ─▶ message row, queue, prompt
//! queued ───┘                         │   "use sk-live-… for it"
//! fleet ──────────────────────────────┘   ─▶ "use $API_KEY for it"   (project keychain)
//!
//! "Send raw" (desktop, after a second confirmation) skips this, once.
//! ```
//!
//! The detector is a hint, never a promise: it errs towards silence on
//! identifiers, paths and hashes (the same shapes as `ui/src/ui/secrets.ts`).

use std::sync::LazyLock;

use regex::Regex;
use theodore_contract::SecretScope;
use theodore_ports::{MAX_SECRET_LEN, invalid_secret_name};

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// Something in a text that looks like a secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretHit {
    /// Byte range in the text.
    pub start: usize,
    pub end: usize,
    /// A suggested variable name: `GITHUB_TOKEN`.
    pub name: &'static str,
}

struct Shape {
    re: Regex,
    name: &'static str,
}

static SHAPES: LazyLock<Vec<Shape>> = LazyLock::new(|| {
    let s = |re: &str, name| Shape {
        re: Regex::new(re).expect("valid secret shape"),
        name,
    };
    vec![
        s(
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
            "PRIVATE_KEY",
        ),
        s(
            r"\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})",
            "GITHUB_TOKEN",
        ),
        s(r"\bsk-ant-[A-Za-z0-9_-]{20,}", "ANTHROPIC_API_KEY"),
        s(r"\bsk-[A-Za-z0-9_-]{20,}", "API_KEY"),
        s(r"\bxox[abposr]-[A-Za-z0-9-]{10,}", "SLACK_TOKEN"),
        s(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b", "AWS_ACCESS_KEY_ID"),
        s(r"\bAIza[0-9A-Za-z_-]{35}", "GOOGLE_API_KEY"),
        s(
            r"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}",
            "JWT",
        ),
    ]
});

static WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[^\s"'`<>()\[\]{},;]+"#).expect("valid word regex"));

fn entropy(s: &str) -> f64 {
    let mut counts = std::collections::HashMap::new();
    let mut n = 0.0_f64;
    for c in s.chars() {
        *counts.entry(c).or_insert(0.0_f64) += 1.0;
        n += 1.0;
    }
    -counts
        .values()
        .map(|c| {
            let p = c / n;
            p * p.log2()
        })
        .sum::<f64>()
}

/// A long token that is random-looking: 32+ characters of a token alphabet,
/// mixing at least three of lower/upper/digit/symbol, not a hex digest.
fn looks_random(token: &str) -> bool {
    let len = token.chars().count();
    if !(32..=512).contains(&len) {
        return false;
    }
    if !token
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+' | '='))
    {
        return false;
    }
    if token.chars().all(|c| c.is_ascii_hexdigit()) {
        return false;
    }
    let classes = [
        token.chars().any(|c| c.is_ascii_lowercase()),
        token.chars().any(|c| c.is_ascii_uppercase()),
        token.chars().any(|c| c.is_ascii_digit()),
        token.chars().any(|c| matches!(c, '_' | '-' | '+' | '=')),
    ]
    .iter()
    .filter(|b| **b)
    .count();
    classes >= 3 && entropy(token) >= 4.2
}

/// The key-like strings in `text`, in order, none overlapping.
pub fn find_secrets(text: &str) -> Vec<SecretHit> {
    let mut hits: Vec<SecretHit> = Vec::new();
    let taken = |hits: &[SecretHit], start: usize, end: usize| {
        hits.iter().any(|h| start < h.end && end > h.start)
    };
    for shape in SHAPES.iter() {
        for m in shape.re.find_iter(text) {
            if !taken(&hits, m.start(), m.end()) {
                hits.push(SecretHit {
                    start: m.start(),
                    end: m.end(),
                    name: shape.name,
                });
            }
        }
    }
    for m in WORD.find_iter(text) {
        let word = m.as_str();
        // `KEY=value`: the value is the candidate.
        let from = match word.rfind('=') {
            Some(eq) if eq + 1 < word.len() => m.start() + eq + 1,
            _ => m.start(),
        };
        if !taken(&hits, from, m.end()) && looks_random(&text[from..m.end()]) {
            hits.push(SecretHit {
                start: from,
                end: m.end(),
                name: "SECRET",
            });
        }
    }
    hits.sort_by_key(|h| h.start);
    hits
}

impl Core {
    /// `text` of a message to `space`, with its keys redacted
    /// ([`redact_keys`](Self::redact_keys)), unless it was sent raw.
    pub(crate) async fn redact_sent_keys(&self, space: &str, text: String) -> AppResult<String> {
        if self.take_raw_send(space, text.trim()) {
            return Ok(text);
        }
        if find_secrets(&text).is_empty() {
            return Ok(text);
        }
        let row = self.space_row(space).await?;
        self.redact_keys(&row.project, Some(space), text).await
    }

    /// `text` with every key-like string stored as a secret of `project`
    /// and replaced by `$NAME`; `text` itself when it holds none. Nothing
    /// about a value goes into an error or a log.
    pub(crate) async fn redact_keys(
        &self,
        project: &str,
        space: Option<&str>,
        text: String,
    ) -> AppResult<String> {
        let hits = find_secrets(&text);
        if hits.is_empty() {
            return Ok(text);
        }
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        let mut used: Vec<(String, &str)> = Vec::new();
        for hit in &hits {
            let value = &text[hit.start..hit.end];
            if value.len() > MAX_SECRET_LEN {
                return Err(AppError::Invalid(
                    "the message holds a key too long to store; send it as a file".into(),
                ));
            }
            let name = self.name_for_sent_key(project, hit.name, value, &used);
            self.set_secret(SecretScope::Project, project, space, &name, value)
                .await?;
            out.push_str(&text[at..hit.start]);
            out.push('$');
            out.push_str(&name);
            at = hit.end;
            used.push((name, value));
        }
        out.push_str(&text[at..]);
        crate::usecases::telemetry::space_action("redact_sent_key");
        Ok(out)
    }

    /// A free name for a key: the suggestion when it is unused or holds this
    /// very value, else `NAME_2`, `NAME_3`…
    fn name_for_sent_key(
        &self,
        project: &str,
        base: &str,
        value: &str,
        used: &[(String, &str)],
    ) -> String {
        for n in 1.. {
            let name = if n == 1 {
                base.to_string()
            } else {
                format!("{base}_{n}")
            };
            if invalid_secret_name(&name).is_some() {
                continue;
            }
            // This message already gave the name: to this value, or not.
            if let Some((_, v)) = used.iter().find(|(n, _)| *n == name) {
                if *v == value {
                    return name;
                }
                continue;
            }
            match self.project_secret_value(project, &name) {
                None => return name,
                Some(v) if v == value => return name,
                Some(_) => {}
            }
        }
        unreachable!("an unbounded search")
    }

    /// The desktop's "Send raw", after its second confirmation: this exact
    /// text goes as typed, once, in this local space. A space on another
    /// computer always redacts.
    pub async fn space_send_raw(
        &self,
        req: theodore_contract::SpaceSendRequest,
    ) -> AppResult<String> {
        if self.space_remote_of(&req.space).await.is_some() {
            return Err(AppError::Invalid(
                "a space on another computer always sends keys redacted".into(),
            ));
        }
        let key = (req.space.clone(), req.text.trim().to_string());
        self.0
            .raw_sends
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(key.clone());
        let sent = self.space_send(req).await;
        // A send that never got to look (an error first) leaves nothing.
        self.0
            .raw_sends
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&key);
        sent
    }

    fn take_raw_send(&self, space: &str, text: &str) -> bool {
        self.0
            .raw_sends
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&(space.to_string(), text.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(text: &str) -> Vec<(&'static str, String)> {
        find_secrets(text)
            .into_iter()
            .map(|h| (h.name, text[h.start..h.end].to_string()))
            .collect()
    }

    #[test]
    fn known_shapes_are_found() {
        let gh = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        assert_eq!(
            names(&format!("use {gh} please")),
            [("GITHUB_TOKEN", gh.to_string())]
        );
        let ant = "sk-ant-api03-abcdefghijklmnopqrstu";
        assert_eq!(names(ant), [("ANTHROPIC_API_KEY", ant.to_string())]);
        assert_eq!(names("AKIAABCDEFGHIJKLMNOP")[0].0, "AWS_ACCESS_KEY_ID");
    }

    #[test]
    fn the_value_of_key_equals_value_is_the_hit() {
        let v = "Xk3_9Qm-Zp7+Lw2Rt8Yv5Bn1Cd4Fg6Hj0Sa";
        let text = format!("STRIPE={v} now");
        let hits = find_secrets(&text);
        assert_eq!(hits.len(), 1);
        assert_eq!(&text[hits[0].start..hits[0].end], v);
    }

    #[test]
    fn ordinary_text_is_quiet() {
        for t in [
            "fix the bug in crates/app/src/usecases/spaces.rs",
            "commit 3f786850e387550fdab836ed7e6dc881de23001b",
            "550e8400-e29b-41d4-a716-446655440000",
            "https://github.com/JeanIsahakyan/theodore/pull/365",
            "the quick brown fox jumps over the lazy dog again",
        ] {
            assert!(find_secrets(t).is_empty(), "{t}");
        }
    }
}
