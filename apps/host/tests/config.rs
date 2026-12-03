//! The container env, checked before anything runs.

mod common;

use common::*;
use theodore_domain::AgentId;
use theodore_fleet_protocol::MachineSize;
use theodore_host::config::{ConfigError, HostConfig};

fn ok() -> Vec<(String, String)> {
    vars("https://api.theodore.cloud", "/data")
}

#[test]
fn a_valid_env_reads_into_the_config() {
    let c = HostConfig::from_vars(ok()).unwrap();
    assert_eq!(c.space, SPACE);
    assert_eq!(c.claims.org, "org_1");
    assert_eq!(c.claims.user, "user_1");
    assert_eq!(c.repo.project_id(), "github:acme/widgets");
    assert_eq!(c.remote_url(), "https://github.com/acme/widgets.git");
    assert_eq!(c.machine, MachineSize::Standard);
    assert_eq!(c.data_dir, std::path::PathBuf::from("/data"));
    assert_eq!(c.agents, vec![AgentId::Claude], "only agents with a token");
    // Never `mcp` (or another user's): only the user's own kinds.
    assert_eq!(c.trusted.len(), 1);
    assert_eq!(c.trusted[0].kind, "desktop");
    assert_eq!(c.seed().len(), 32);
}

#[test]
fn the_data_dir_defaults_to_slash_data() {
    let c = HostConfig::from_vars(without(&ok(), "THEODORE_DATA_DIR")).unwrap();
    assert_eq!(c.data_dir, std::path::PathBuf::from("/data"));
    let c = HostConfig::from_vars(without(&ok(), "THEODORE_MACHINE")).unwrap();
    assert_eq!(c.machine, MachineSize::Small);
}

#[test]
fn each_required_var_is_named_when_missing() {
    for key in [
        "THEODORE_CLOUD_URL",
        "THEODORE_SHARD_TOKEN",
        "THEODORE_DEVICE_ID",
        "THEODORE_DEVICE_SEED",
        "THEODORE_SPACE",
        "THEODORE_TRUSTED_DEVICES",
        "THEODORE_PROJECT",
        "THEODORE_GIT_TOKEN",
        "THEODORE_GIT_AUTHOR_NAME",
        "THEODORE_GIT_AUTHOR_EMAIL",
    ] {
        let err = HostConfig::from_vars(without(&ok(), key)).unwrap_err();
        assert!(
            matches!(err, ConfigError::Missing(k) if k == key),
            "{key}: {err:?}"
        );
    }
}

#[test]
fn wrong_values_are_refused_without_echoing_them() {
    let cases = [
        ("THEODORE_CLOUD_URL", "http://example.com"),
        ("THEODORE_SPACE", "space-1"),
        ("THEODORE_DEVICE_ID", "dev_x"),
        ("THEODORE_DEVICE_SEED", "c2hvcnQ="),
        ("THEODORE_SHARD_TOKEN", "not-a-token-SECRET"),
        ("THEODORE_TRUSTED_DEVICES", "{nope"),
        ("THEODORE_PROJECT", "gitlab:acme/widgets"),
        ("THEODORE_PROJECT", "github:../etc"),
        ("THEODORE_PROJECT", "github:-x/y"),
        ("THEODORE_GIT_AUTHOR_EMAIL", "nobody"),
        ("THEODORE_MACHINE", "huge"),
        ("THEODORE_DATA_DIR", "relative/dir"),
    ];
    for (key, value) in cases {
        let err = HostConfig::from_vars(with(&ok(), key, value)).unwrap_err();
        assert!(
            matches!(err, ConfigError::Invalid(k, _) if k == key),
            "{key}={value}: {err:?}"
        );
        assert!(!err.to_string().contains(value), "{err}");
    }
}

#[test]
fn a_token_for_another_space_or_device_is_refused() {
    let other = with(&ok(), "THEODORE_SPACE", "rs_other");
    assert!(matches!(
        HostConfig::from_vars(other).unwrap_err(),
        ConfigError::Invalid("THEODORE_SHARD_TOKEN", _)
    ));
    let other = with(
        &ok(),
        "THEODORE_DEVICE_ID",
        "dev_00000000-0000-4000-8000-0000000000ff",
    );
    assert!(matches!(
        HostConfig::from_vars(other).unwrap_err(),
        ConfigError::Invalid("THEODORE_SHARD_TOKEN", _)
    ));
}

#[test]
fn http_is_fine_on_loopback_for_wrangler_dev() {
    let c =
        HostConfig::from_vars(with(&ok(), "THEODORE_CLOUD_URL", "http://127.0.0.1:8787/")).unwrap();
    assert_eq!(c.cloud_url, "http://127.0.0.1:8787");
}

#[test]
fn the_configs_debug_shows_no_secret() {
    let c = HostConfig::from_vars(ok()).unwrap();
    let text = format!("{c:?}");
    for s in secret_values() {
        assert!(!text.contains(&s), "{s} in {text}");
    }
    assert_eq!(c.secrets().len(), 4);
}

#[test]
fn the_automation_device_is_trusted_with_auto_edit_only() {
    let key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    let list = serde_json::json!([
        {"device_id": "dev_00000000-0000-4000-8000-0000000000a1", "public_key": key,
         "kind": "mcp", "name": "Theodore Automation", "auto": "edit"},
        {"device_id": "dev_00000000-0000-4000-8000-0000000000a2", "public_key": key,
         "kind": "mcp", "name": "Claude"},
        {"device_id": "dev_00000000-0000-4000-8000-0000000000a3", "public_key": key,
         "kind": "mcp", "name": "full", "auto": "full"},
        {"device_id": "dev_00000000-0000-4000-8000-0000000000a4", "public_key": key,
         "kind": "desktop", "name": "mac", "auto": "edit"},
    ]);
    let c =
        HostConfig::from_vars(with(&ok(), "THEODORE_TRUSTED_DEVICES", &list.to_string())).unwrap();
    assert_eq!(c.trusted.len(), 1, "{:?}", c.trusted);
    assert_eq!(c.trusted[0].kind, "mcp");
    assert_eq!(c.trusted[0].auto.as_deref(), Some("edit"));
}
