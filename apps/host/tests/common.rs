//! Shared test env: a valid container env, with recognizable secrets.
#![allow(dead_code)]

use base64::Engine as _;

pub const SPACE: &str = "rs_0123456789abcdef";
pub const DEVICE: &str = "dev_00000000-0000-4000-8000-0000000000c1";
pub const GIT_TOKEN: &str = "ghs_SECRETgittoken0123456789";
pub const ANTHROPIC: &str = "sk-ant-api03-SECRETanthropic";
pub const SEED_B64: &str = "U0VDUkVUc2VlZFNFQ1JFVHNlZWRTRUNSRVRzZWVkMDA=";

pub fn token(exp_ms: i64, tag: &str) -> String {
    let claims = serde_json::json!({
        "v": 1, "user": "user_1", "org": "org_1", "space": SPACE,
        "device": DEVICE, "exp_ms": exp_ms,
    });
    let body = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string());
    format!("tcs1.{body}.SECRETsig{tag}")
}

pub fn pin_key() -> String {
    base64::engine::general_purpose::STANDARD.encode([7u8; 32])
}

pub fn vars(cloud: &str, data_dir: &str) -> Vec<(String, String)> {
    let trusted = serde_json::json!([
        {"device_id": "dev_00000000-0000-4000-8000-0000000000a1", "public_key": pin_key(), "kind": "desktop", "name": "Mac"},
        {"device_id": "dev_00000000-0000-4000-8000-0000000000a2", "public_key": pin_key(), "kind": "mcp", "name": "Claude"},
    ]);
    [
        ("THEODORE_CLOUD_URL", cloud.to_string()),
        ("THEODORE_SHARD_TOKEN", token(4_102_444_800_000, "a")),
        ("THEODORE_DEVICE_ID", DEVICE.into()),
        ("THEODORE_DEVICE_SEED", SEED_B64.into()),
        ("THEODORE_SPACE", SPACE.into()),
        ("THEODORE_TRUSTED_DEVICES", trusted.to_string()),
        ("THEODORE_PROJECT", "github:acme/widgets".into()),
        ("THEODORE_GIT_TOKEN", GIT_TOKEN.into()),
        ("THEODORE_GIT_AUTHOR_NAME", "Ada Lovelace".into()),
        ("THEODORE_GIT_AUTHOR_EMAIL", "ada@example.com".into()),
        ("THEODORE_MACHINE", "standard".into()),
        ("THEODORE_DATA_DIR", data_dir.to_string()),
        ("ANTHROPIC_API_KEY", ANTHROPIC.into()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect()
}

pub fn without(vars: &[(String, String)], key: &str) -> Vec<(String, String)> {
    vars.iter().filter(|(k, _)| k != key).cloned().collect()
}

pub fn with(vars: &[(String, String)], key: &str, value: &str) -> Vec<(String, String)> {
    let mut v = without(vars, key);
    v.push((key.into(), value.into()));
    v
}

/// Every secret value in `vars()`.
pub fn secret_values() -> Vec<String> {
    vec![
        token(4_102_444_800_000, "a"),
        SEED_B64.into(),
        GIT_TOKEN.into(),
        ANTHROPIC.into(),
    ]
}
