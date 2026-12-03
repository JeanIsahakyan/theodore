//! The state bundle against an in-test HTTP server: saved on shutdown,
//! restored on boot before the store opens, the store's contents intact.

use theodore_host::cloud::Cloud;
use theodore_host::host::{restore_state, save_state};
use theodore_host::secret::Secret;
use theodore_host::state::{Layout, pack, unpack};
use theodore_ports::Store as _;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const SPACE: &str = "rs_state";

fn layout(root: &std::path::Path) -> Layout {
    Layout {
        data_dir: root.join("data"),
        home: root.join("home"),
    }
}

fn seed(l: &Layout) {
    std::fs::create_dir_all(&l.data_dir).unwrap();
    let store = theodore_store::SqliteStore::open(l.store()).unwrap();
    store
        .kv_set("fleet.settings", &serde_json::json!({"enabled": true}))
        .unwrap();
    // Left open, as the running core has it.
    std::mem::forget(store);
    for (p, text) in [
        (
            ".claude/projects/-data-spaces-x/session.jsonl",
            "claude turn",
        ),
        (".codex/sessions/2026/12/01/rollout.jsonl", "codex turn"),
        (".gemini/tmp/chat.json", "gemini turn"),
        (".gemini/.env", "GEMINI_API_KEY=SECRET"),
        (".gemini/oauth_creds.json", "{\"SECRET\":1}"),
        (".claude/.credentials.json", "SECRET"),
    ] {
        let f = l.home.join(p);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, text).unwrap();
    }
}

#[tokio::test]
async fn saved_on_shutdown_restored_on_boot_with_the_store_intact() {
    let server = MockServer::start().await;
    Mock::given(method("PUT"))
        .and(path(format!("/v1/cloud/state/{SPACE}")))
        .and(header("authorization", "Bearer tcs1.shard"))
        .and(header("content-type", "application/octet-stream"))
        .respond_with(ResponseTemplate::new(204))
        .expect(1)
        .mount(&server)
        .await;
    let cloud = Cloud::new(&server.uri(), Secret::new("tcs1.shard"));

    let before = tempfile::tempdir().unwrap();
    let l = layout(before.path());
    seed(&l);
    assert!(save_state(&cloud, &l, SPACE).await);
    let body = server.received_requests().await.unwrap()[0].body.clone();
    assert!(!String::from_utf8_lossy(&body).contains("SECRET"));

    // The next container: a fresh disk.
    server.reset().await;
    Mock::given(method("GET"))
        .and(path(format!("/v1/cloud/state/{SPACE}")))
        .and(header("authorization", "Bearer tcs1.shard"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(body))
        .mount(&server)
        .await;
    let after = tempfile::tempdir().unwrap();
    let l2 = layout(after.path());
    assert_eq!(restore_state(&cloud, &l2, SPACE).await, Ok(true));
    let store = theodore_store::SqliteStore::open(l2.store()).unwrap();
    assert_eq!(
        store.kv_get("fleet.settings").unwrap(),
        Some(serde_json::json!({"enabled": true}))
    );
    for (p, text) in [
        (
            ".claude/projects/-data-spaces-x/session.jsonl",
            "claude turn",
        ),
        (".codex/sessions/2026/12/01/rollout.jsonl", "codex turn"),
        (".gemini/tmp/chat.json", "gemini turn"),
    ] {
        assert_eq!(std::fs::read_to_string(l2.home.join(p)).unwrap(), text);
    }
    for never in [
        ".gemini/.env",
        ".gemini/oauth_creds.json",
        ".claude/.credentials.json",
    ] {
        assert!(!l2.home.join(never).exists(), "{never} restored");
    }
}

#[tokio::test]
async fn no_bundle_is_a_fresh_start_and_any_other_answer_stops_the_boot() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/cloud/state/rs_fresh"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/cloud/state/rs_down"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&server)
        .await;
    let cloud = Cloud::new(&server.uri(), Secret::new("tcs1.shard"));
    let dir = tempfile::tempdir().unwrap();
    let l = layout(dir.path());
    assert_eq!(restore_state(&cloud, &l, "rs_fresh").await, Ok(false));
    assert!(restore_state(&cloud, &l, "rs_down").await.is_err());
    assert!(!l.store().exists());
}

#[test]
fn an_archive_cannot_write_outside_its_places() {
    // A bundle made by hand with entries that try to escape.
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::fast(),
    ));
    for name in [
        "home/.bashrc",
        "home/.claude/settings.json",
        "store/other.db",
        "home/.claude/projects/ok.jsonl",
    ] {
        let mut h = tar::Header::new_gnu();
        h.set_size(2);
        h.set_mode(0o644);
        h.set_cksum();
        tar.append_data(&mut h, name, &b"hi"[..]).unwrap();
    }
    let bytes = tar.into_inner().unwrap().finish().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let l = layout(dir.path());
    assert_eq!(unpack(&l, &bytes).unwrap(), 1);
    assert!(l.home.join(".claude/projects/ok.jsonl").exists());
    assert!(!l.home.join(".bashrc").exists());
    assert!(!l.home.join(".claude/settings.json").exists());
    // An empty layout packs to an empty, valid bundle.
    let empty = pack(&l).unwrap();
    assert!(!empty.is_empty());
}
