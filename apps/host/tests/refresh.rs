//! Token refresh: the shard token before its exp, the git token into its
//! file and the core's secrets.

use theodore_host::cloud::Cloud;
use theodore_host::git::HostGit;
use theodore_host::host::refresh_git_token;
use theodore_host::logs::Scrubber;
use theodore_host::secret::Secret;
use theodore_ports::Secrets as _;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

#[tokio::test]
async fn the_shard_token_is_traded_for_the_next_and_used_from_then_on() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/cloud/shard/refresh"))
        .and(header("authorization", "Bearer tcs1.old.sig"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(serde_json::json!({"token": "tcs1.new.sig"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/cloud/state/rs_1"))
        .and(header("authorization", "Bearer tcs1.new.sig"))
        .respond_with(ResponseTemplate::new(404))
        .expect(1)
        .mount(&server)
        .await;
    let cloud = Cloud::new(&server.uri(), Secret::new("tcs1.old.sig"));
    let t = cloud.refresh_shard().await.unwrap();
    assert_eq!(t.expose(), "tcs1.new.sig");
    assert_eq!(cloud.token().expose(), "tcs1.new.sig");
    assert_eq!(cloud.get_state("rs_1").await.unwrap(), None);
}

#[tokio::test]
async fn a_refused_refresh_keeps_the_token_and_says_why_without_it() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/cloud/shard/refresh"))
        .respond_with(ResponseTemplate::new(401).set_body_string("tcs1.old.sig is expired"))
        .mount(&server)
        .await;
    let cloud = Cloud::new(&server.uri(), Secret::new("tcs1.old.sig"));
    let e = cloud.refresh_shard().await.unwrap_err();
    assert_eq!(e.code(), "host.cloud_unauthorized");
    assert!(!e.to_string().contains("tcs1"), "{e}");
    assert_eq!(cloud.token().expose(), "tcs1.old.sig");
}

#[tokio::test]
async fn a_new_git_token_lands_in_the_file_and_the_secrets() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/cloud/shard/git-token"))
        .and(header("authorization", "Bearer tcs1.s.sig"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            serde_json::json!({"token": "ghs_NEWtoken0123", "expires_ms": 1_900_000_000_000i64}),
        ))
        .mount(&server)
        .await;
    let cloud = Cloud::new(&server.uri(), Secret::new("tcs1.s.sig"));
    let dir = tempfile::tempdir().unwrap();
    let git = HostGit::new(dir.path());
    git.write_token(&Secret::new("ghs_OLD")).unwrap();
    let secrets = theodore_secrets::MemorySecrets::new();
    let scrub = Scrubber::default();
    let exp = refresh_git_token(&cloud, &git, &secrets, &scrub).await;
    assert_eq!(exp, Some(Some(1_900_000_000_000)));
    assert_eq!(
        std::fs::read_to_string(git.token_file()).unwrap(),
        "ghs_NEWtoken0123"
    );
    assert_eq!(
        secrets
            .get(theodore_secrets::GITHUB_TOKEN)
            .unwrap()
            .as_deref(),
        Some("ghs_NEWtoken0123")
    );
    assert_eq!(scrub.text("x ghs_NEWtoken0123 y"), "x [redacted] y");
}
