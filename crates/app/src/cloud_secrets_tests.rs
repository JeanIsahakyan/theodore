//! Settings → Cloud against `Core` + `testkit::FakeAccount`: the vault
//! routes are called with the active account's token, a value reaches the
//! port once and never a log, and the GitHub link sends this computer's
//! token once and keeps only the login.

use pretty_assertions::assert_eq;
use theodore_contract::{CloudSecretKind, CloudSecretPutRequest};
use theodore_ports::{AccountError, AccountSession, Clock, Secrets};

use crate::testkit::{Fixtures, capture_lines, fixtures, sample_account_session};
use crate::{Core, Deps, Receivers};

const SECRET: &str = "sk-ant-api03-very-secret";

/// Ada signed in, with a cloud.
fn signed_in(f: &Fixtures) -> (Core, Receivers) {
    let s = AccountSession {
        organization_id: Some("org_a".into()),
        ..sample_account_session("rt_a", f.clock.now() + 300_000)
    };
    f.secrets
        .set(
            theodore_secrets::THEODORE_ACCOUNT,
            &serde_json::to_string(&s).unwrap(),
        )
        .unwrap();
    Core::start(Deps {
        account_client_id: Some("client_01TEST".into()),
        account_cloud_url: Some("https://cloud.example".into()),
        ..f.deps()
    })
}

fn calls(f: &Fixtures) -> Vec<String> {
    f.account
        .calls()
        .into_iter()
        .filter(|c| c.contains("cloud"))
        .collect()
}

fn put(agent: &str, kind: CloudSecretKind, value: &str) -> CloudSecretPutRequest {
    CloudSecretPutRequest {
        agent: agent.into(),
        kind,
        value: value.into(),
    }
}

#[tokio::test]
async fn connect_replace_and_remove_go_to_the_vault_with_the_accounts_token() {
    let f = fixtures();
    let (core, _recv) = signed_in(&f);
    let (log, _guard) = capture_lines();

    let empty = core.cloud_secrets().await.unwrap();
    assert!(empty.agents.is_empty());

    let status = core
        .cloud_secret_put(put(
            "claude",
            CloudSecretKind::ApiKey,
            &format!(" {SECRET}\n"),
        ))
        .await
        .unwrap();
    assert_eq!(status.agents.len(), 1);
    assert_eq!(status.agents[0].agent, "claude");
    assert_eq!(status.agents[0].kind, CloudSecretKind::ApiKey);
    assert_eq!(f.account.vault_value("claude").as_deref(), Some(SECRET));

    // Replace: same agent, the subscription token this time.
    let status = core
        .cloud_secret_put(put("claude", CloudSecretKind::OauthToken, "sk-ant-oat01-x"))
        .await
        .unwrap();
    assert_eq!(status.agents[0].kind, CloudSecretKind::OauthToken);

    let status = core.cloud_secret_remove("claude".into()).await.unwrap();
    assert!(status.agents.is_empty());

    assert_eq!(
        calls(&f),
        vec![
            "cloud_secrets:at-rt_a",
            "put_cloud_secret:at-rt_a:claude:api_key",
            "cloud_secrets:at-rt_a",
            "put_cloud_secret:at-rt_a:claude:oauth_token",
            "cloud_secrets:at-rt_a",
            "delete_cloud_secret:at-rt_a:claude",
            "cloud_secrets:at-rt_a",
        ]
    );
    assert!(log.matching("very-secret").is_empty(), "a value was logged");
    assert!(log.matching("oat01").is_empty(), "a value was logged");
    assert!(!log.matching("stored a cloud secret").is_empty());
}

#[tokio::test]
async fn a_bad_put_never_reaches_the_cloud() {
    let f = fixtures();
    let (core, _recv) = signed_in(&f);
    for (req, why) in [
        (put("claude", CloudSecretKind::ApiKey, "  "), "empty"),
        (
            put("codex", CloudSecretKind::OauthToken, "x"),
            "oauth for codex",
        ),
        (put("cursor", CloudSecretKind::ApiKey, "x"), "unknown agent"),
        (put("gemini", CloudSecretKind::ApiKey, "a b"), "two words"),
    ] {
        assert!(core.cloud_secret_put(req).await.is_err(), "{why}");
    }
    assert!(calls(&f).is_empty(), "{:?}", calls(&f));
}

#[tokio::test]
async fn a_refused_put_says_the_code_and_never_logs_the_value() {
    let f = fixtures();
    let (core, _recv) = signed_in(&f);
    let (log, _guard) = capture_lines();
    f.account.push_vault_error(AccountError::Protocol(
        "cloud.bad_request: not a Claude key".into(),
    ));
    let e = core
        .cloud_secret_put(put("claude", CloudSecretKind::ApiKey, SECRET))
        .await
        .unwrap_err();
    assert_eq!(e.code(), "account.protocol");
    assert!(!e.to_string().contains(SECRET));
    assert!(log.matching("very-secret").is_empty());
    assert_eq!(log.matching("storing a cloud secret failed").len(), 1);
}

#[tokio::test]
async fn signed_out_there_is_no_vault() {
    let f = fixtures();
    let (core, _recv) = Core::start(Deps {
        account_client_id: Some("client_01TEST".into()),
        account_cloud_url: Some("https://cloud.example".into()),
        ..f.deps()
    });
    assert!(core.cloud_secrets().await.is_err());
    assert!(calls(&f).is_empty());
}

#[tokio::test]
async fn linking_github_sends_this_computers_token_once_and_keeps_the_login() {
    let f = fixtures();
    let (core, _recv) = signed_in(&f);
    f.secrets
        .set(theodore_secrets::GITHUB_TOKEN, "gho_desktop")
        .unwrap();

    let status = core.cloud_github_link().await.unwrap();
    assert_eq!(status.github_login.as_deref(), Some("ada"));
    assert_eq!(
        core.cloud_secrets().await.unwrap().github_login.as_deref(),
        Some("ada"),
        "kept here: the cloud doesn't list it back"
    );
    let links: Vec<_> = calls(&f)
        .into_iter()
        .filter(|c| c.starts_with("link_cloud_github"))
        .collect();
    assert_eq!(links, vec!["link_cloud_github:at-rt_a:gho_desktop"]);

    let status = core.cloud_github_unlink().await.unwrap();
    assert_eq!(status.github_login, None);
    assert!(calls(&f).contains(&"unlink_cloud_github:at-rt_a".to_string()));
}

#[tokio::test]
async fn linking_github_without_a_token_here_says_so() {
    let f = fixtures();
    let (core, _recv) = signed_in(&f);
    let e = core.cloud_github_link().await.unwrap_err();
    assert!(e.to_string().contains("GitHub"), "{e}");
    assert!(
        calls(&f)
            .iter()
            .all(|c| !c.starts_with("link_cloud_github"))
    );
}
