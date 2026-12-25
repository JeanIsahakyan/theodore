//! Automation, desktop side (docs/automation.md "Desktop"): the cloud
//! client over a fake `AutomationPort`, and "Run automation on this
//! computer" over the fleet harness. A child of `fleet_tests`.

use std::sync::{Arc, Mutex};

use theodore_ports::Secrets;

use serde_json::{Value, json};
use theodore_contract::{
    AutomationDisconnectRequest, AutomationProvider, AutomationRepoRequest, AutomationRunOn,
    AutomationRunStatus, AutomationScheduleRequest, AutomationSourceKind,
};
use theodore_fleet_protocol::{DeviceKey, DeviceKind, McpAuto, fingerprint};
use theodore_ports::{AutomationPort, CloudAccess, CloudApiError, HttpMethod};

use super::{CLOUD, ME, ORIGIN, TARGET, client, connect, start, summary};
use crate::error::AppError;
use crate::testkit::{Fixtures, fixtures};
use crate::{Core, Deps, Receivers};

type Reply = Result<Option<Value>, CloudApiError>;
/// One recorded call: method, path, body, and who sent it.
type Call = (HttpMethod, String, Option<Value>, CloudAccess);

/// Records every call; answers by `(method, path)` from a script, else 404.
#[derive(Default)]
struct FakeAutomation {
    calls: Mutex<Vec<Call>>,
    replies: Mutex<Vec<(HttpMethod, String, Reply)>>,
}

impl FakeAutomation {
    fn on(&self, method: HttpMethod, path: &str, reply: Reply) {
        let mut r = self.replies.lock().unwrap();
        r.retain(|(m, p, _)| !(*m == method && p == path));
        r.push((method, path.to_string(), reply));
    }

    fn calls(&self) -> Vec<(HttpMethod, String, Option<Value>)> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|(m, p, b, _)| (*m, p.clone(), b.clone()))
            .collect()
    }

    fn sent(&self, method: HttpMethod, path: &str) -> Vec<Option<Value>> {
        self.calls()
            .into_iter()
            .filter(|(m, p, _)| *m == method && p == path)
            .map(|(_, _, b)| b)
            .collect()
    }
}

#[async_trait::async_trait]
impl AutomationPort for FakeAutomation {
    async fn call(
        &self,
        access: &CloudAccess,
        method: HttpMethod,
        path: &str,
        body: Option<Value>,
    ) -> Reply {
        self.calls
            .lock()
            .unwrap()
            .push((method, path.to_string(), body, access.clone()));
        self.replies
            .lock()
            .unwrap()
            .iter()
            .find(|(m, p, _)| *m == method && p == path)
            .map(|(_, _, r)| r.clone())
            .unwrap_or(Err(CloudApiError::Api {
                status: 404,
                code: "cloud.not_found".into(),
                message: "not found".into(),
            }))
    }
}

/// `fleet_tests::start` (signed in, a cloud) with the fake wired in.
fn start_with(f: &Fixtures, auto: Arc<FakeAutomation>) -> (Core, Receivers) {
    f.secrets
        .set(
            theodore_secrets::THEODORE_ACCOUNT,
            &serde_json::to_string(&super::session(f, "rt_1", "org_a")).unwrap(),
        )
        .unwrap();
    let deps = Deps {
        automation: auto,
        account_client_id: Some("client_01TEST".into()),
        account_cloud_url: Some(CLOUD.into()),
        tools: Some(f.tools.clone()),
        ..f.deps_with_fleet()
    };
    Core::start(deps)
}

fn status_json(device: Option<(&str, &str)>) -> Value {
    json!({
        "entitled": true,
        "upgrade_url": "https://theodore.cloud/pricing",
        "device": device.map(|(id, fp)| json!({"id": id, "name": "Theodore Automation", "fingerprint": fp})),
        "connections": [{"provider": "github", "account_id": "123", "account_name": "acme", "connected_ms": 5, "extra": 1}],
        "identities": [{"provider": "github", "login": "octo"}],
    })
}

fn api(status: u16, code: &str) -> Reply {
    Err(CloudApiError::Api {
        status,
        code: code.into(),
        message: format!("{code} said no"),
    })
}

#[tokio::test]
async fn not_in_this_build_it_is_unavailable_and_calls_nothing() {
    let f = fixtures();
    // `fixtures` wires `NoAutomation`.
    let (core, _recv) = start(&f);
    let s = core.automation_status().await.unwrap();
    assert!(!s.available);
    assert!(!s.signed_in);
    assert!(matches!(
        core.automation_repos().await,
        Err(AppError::Cloud(CloudApiError::Unavailable))
    ));
}

#[tokio::test]
async fn status_reads_the_cloud_with_the_access_token() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(
        HttpMethod::Get,
        "/v1/automation/status",
        Ok(Some(status_json(Some((ORIGIN, "AAAA-BBBB"))))),
    );
    let (core, _recv) = start_with(&f, auto.clone());
    let s = core.automation_status().await.unwrap();
    assert!(s.available && s.signed_in && s.entitled);
    assert_eq!(
        s.upgrade_url.as_deref(),
        Some("https://theodore.cloud/pricing")
    );
    assert_eq!(s.device.unwrap().fingerprint, "AAAA-BBBB");
    assert_eq!(s.connections[0].account_name, "acme");
    assert_eq!(s.identities[0].login, "octo");
    assert!(!s.computer.runs_automation);
    let access = auto.calls.lock().unwrap()[0].3.clone();
    assert_eq!(access.cloud_url, CLOUD);
    assert_eq!(
        Some(access.access_token),
        core.account_access_token().await.unwrap()
    );
}

#[tokio::test]
async fn a_cloud_refusal_keeps_its_code() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(
        HttpMethod::Get,
        "/v1/automation/repos",
        api(403, "plan.limit_reached"),
    );
    let (core, _recv) = start_with(&f, auto.clone());
    match core.automation_repos().await {
        Err(AppError::Cloud(e)) => assert_eq!(e.code(), "plan.limit_reached"),
        other => panic!("expected a cloud error, got {other:?}"),
    }
    auto.on(
        HttpMethod::Get,
        "/v1/automation/repos",
        Err(CloudApiError::Offline("couldn't connect".into())),
    );
    match core.automation_repos().await {
        Err(AppError::Cloud(e)) => assert_eq!(e.code(), "cloud.offline"),
        other => panic!("expected offline, got {other:?}"),
    }
}

#[tokio::test]
async fn connect_hands_back_an_https_page_only() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(
        HttpMethod::Post,
        "/v1/automation/connect/slack",
        Ok(Some(
            json!({"url": "https://slack.com/oauth/v2/authorize?state=x"}),
        )),
    );
    auto.on(
        HttpMethod::Post,
        "/v1/automation/connect/linear",
        Ok(Some(json!({"url": "javascript:alert(1)"}))),
    );
    let (core, _recv) = start_with(&f, auto.clone());
    assert_eq!(
        core.automation_connect(AutomationProvider::Slack)
            .await
            .unwrap(),
        "https://slack.com/oauth/v2/authorize?state=x"
    );
    assert!(
        core.automation_connect(AutomationProvider::Linear)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn disconnect_deletes_the_connection_then_reads_the_status() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(
        HttpMethod::Delete,
        "/v1/automation/connections/github/123",
        Ok(None),
    );
    auto.on(
        HttpMethod::Get,
        "/v1/automation/status",
        Ok(Some(status_json(None))),
    );
    let (core, _recv) = start_with(&f, auto.clone());
    core.automation_disconnect(AutomationDisconnectRequest {
        provider: AutomationProvider::Github,
        account_id: "123".into(),
    })
    .await
    .unwrap();
    assert_eq!(
        auto.sent(HttpMethod::Delete, "/v1/automation/connections/github/123")
            .len(),
        1
    );
    // An id that would change the route never leaves.
    assert!(
        core.automation_disconnect(AutomationDisconnectRequest {
            provider: AutomationProvider::Github,
            account_id: "../repos".into(),
        })
        .await
        .is_err()
    );
}

#[tokio::test]
async fn a_repo_row_is_put_trimmed() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    let row = json!({
        "repo": "acme/web", "provider": "github", "enabled": true,
        "run_on": "computer_first", "device_id": TARGET, "agent": "claude",
        "model": null, "linear_team": "ENG", "slack_channels": ["dev"],
    });
    auto.on(
        HttpMethod::Put,
        "/v1/automation/repos/acme/web",
        Ok(Some(row)),
    );
    let (core, _recv) = start_with(&f, auto.clone());
    let got = core
        .automation_set_repo(AutomationRepoRequest {
            repo: "acme/web".into(),
            enabled: true,
            run_on: AutomationRunOn::ComputerFirst,
            device_id: Some(TARGET.into()),
            agent: Some(" claude ".into()),
            model: Some("  ".into()),
            linear_team: Some("ENG".into()),
            slack_channels: vec!["#dev".into(), " ".into()],
        })
        .await
        .unwrap();
    assert_eq!(got.run_on, AutomationRunOn::ComputerFirst);
    assert_eq!(
        auto.sent(HttpMethod::Put, "/v1/automation/repos/acme/web"),
        vec![Some(json!({
            "enabled": true, "run_on": "computer_first", "device_id": TARGET,
            "agent": "claude", "model": null, "linear_team": "ENG",
            "slack_channels": ["dev"],
        }))]
    );
    for bad in ["acme", "acme/web/x", "../x", "acme/we b"] {
        assert!(
            core.automation_set_repo(AutomationRepoRequest {
                repo: bad.into(),
                enabled: true,
                run_on: AutomationRunOn::CloudFirst,
                device_id: None,
                agent: None,
                model: None,
                linear_team: None,
                slack_channels: vec![],
            })
            .await
            .is_err(),
            "{bad}"
        );
    }
}

fn schedule_req(id: Option<&str>, cron: &str) -> AutomationScheduleRequest {
    AutomationScheduleRequest {
        id: id.map(str::to_string),
        repo: "acme/web".into(),
        cron: cron.into(),
        timezone: "Europe/Berlin".into(),
        task: " update dependencies and open a PR ".into(),
        enabled: true,
        run_on: AutomationRunOn::CloudFirst,
        device_id: None,
    }
}

fn schedule_json(id: &str) -> Value {
    json!({
        "id": id, "repo": "acme/web", "cron": "0 9 * * 1", "timezone": "Europe/Berlin",
        "task": "update dependencies and open a PR", "enabled": true,
        "run_on": "cloud_first", "device_id": null, "next_run_ms": 99, "last_run_id": null,
    })
}

#[tokio::test]
async fn schedules_are_posted_new_and_put_by_id() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(
        HttpMethod::Post,
        "/v1/automation/schedules",
        Ok(Some(schedule_json("sch_1"))),
    );
    auto.on(
        HttpMethod::Put,
        "/v1/automation/schedules/sch_1",
        Ok(Some(schedule_json("sch_1"))),
    );
    auto.on(
        HttpMethod::Delete,
        "/v1/automation/schedules/sch_1",
        Ok(None),
    );
    let (core, _recv) = start_with(&f, auto.clone());
    let made = core
        .automation_save_schedule(schedule_req(None, " 0  9 * * 1 "))
        .await
        .unwrap();
    assert_eq!(made.next_run_ms, Some(99));
    let body = auto.sent(HttpMethod::Post, "/v1/automation/schedules")[0]
        .clone()
        .unwrap();
    assert_eq!(body["cron"], "0 9 * * 1");
    assert_eq!(body["task"], "update dependencies and open a PR");
    core.automation_save_schedule(schedule_req(Some("sch_1"), "0 9 * * 1"))
        .await
        .unwrap();
    core.automation_delete_schedule("sch_1").await.unwrap();
    assert_eq!(
        auto.sent(HttpMethod::Put, "/v1/automation/schedules/sch_1")
            .len(),
        1
    );
    assert_eq!(
        auto.sent(HttpMethod::Delete, "/v1/automation/schedules/sch_1")
            .len(),
        1
    );

    let before = auto.calls().len();
    for cron in ["0 9 * *", "every monday", "0 9 * * 1 2"] {
        assert!(
            core.automation_save_schedule(schedule_req(None, cron))
                .await
                .is_err(),
            "{cron}"
        );
    }
    let mut empty = schedule_req(None, "0 9 * * 1");
    empty.task = "  ".into();
    assert!(core.automation_save_schedule(empty).await.is_err());
    assert_eq!(auto.calls().len(), before, "refused here, never sent");
}

#[tokio::test]
async fn runs_are_listed_and_stopped() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(
        HttpMethod::Get,
        "/v1/automation/runs?limit=200",
        Ok(Some(json!([{
            "id": "run_1", "org_id": "org_a", "user_id": "u", "provider": "github",
            "thread_key": "acme/web#3", "repo": "acme/web", "title": "acme/web#3: Fix login",
            "url": "https://github.com/acme/web/issues/3", "status": "running",
            "space": "rs_1", "device": {"id": "dev_c", "kind": "cloud", "name": "Cloud"},
            "pr_url": null, "error": null, "created_ms": 1, "updated_ms": 2,
        }, {
            "id": "run_0", "org_id": "org_a", "user_id": "u", "provider": "pager",
            "thread_key": "x", "repo": "acme/web", "title": "?", "url": "https://x.example",
            "status": "paused_for_lunch", "space": null, "device": null,
            "pr_url": null, "error": "automation.not_linked", "created_ms": 0, "updated_ms": 0,
        }]))),
    );
    auto.on(HttpMethod::Post, "/v1/automation/runs/run_1/stop", Ok(None));
    let (core, _recv) = start_with(&f, auto.clone());
    let runs = core.automation_runs(10_000).await.unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].status, AutomationRunStatus::Running);
    assert_eq!(runs[0].local_space, None, "not hosted here");
    // Values from a newer cloud read as `other`, not as an error.
    assert_eq!(runs[1].provider, AutomationSourceKind::Other);
    assert_eq!(runs[1].status, AutomationRunStatus::Other);
    core.automation_stop_run("run_1").await.unwrap();
    assert_eq!(
        auto.sent(HttpMethod::Post, "/v1/automation/runs/run_1/stop")
            .len(),
        1
    );
    assert!(core.automation_stop_run("run_1/../x").await.is_err());
}

/// Connected as `ME`, the automation device listed as `ORIGIN` (kind
/// `mcp`), a computer as `TARGET`; the cloud names `ORIGIN` with `fp`.
async fn fleet_host(
    f: &Fixtures,
    auto: Arc<FakeAutomation>,
    fp: Option<String>,
) -> (Core, Receivers, DeviceKey) {
    let (core, recv) = start_with(f, auto.clone());
    let key = DeviceKey::generate().unwrap();
    let mac = DeviceKey::generate().unwrap();
    let fp = fp.unwrap_or_else(|| fingerprint(&key.public_key()));
    auto.on(
        HttpMethod::Get,
        "/v1/automation/status",
        Ok(Some(status_json(Some((ORIGIN, &fp))))),
    );
    connect(
        f,
        &core,
        true,
        vec![
            client(ORIGIN, &key, "Theodore Automation", DeviceKind::Mcp),
            summary(TARGET, &mac, "mac1", vec![]),
        ],
    )
    .await;
    (core, recv, key)
}

async fn pin(core: &Core) -> Option<(String, McpAuto)> {
    core.fleet_settings()
        .await
        .trusted_devices
        .into_iter()
        .find(|t| t.device_id == ORIGIN)
        .map(|t| (t.public_key, t.auto))
}

#[tokio::test]
async fn running_here_pins_the_device_with_auto_edit_and_tells_the_cloud() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(HttpMethod::Post, "/v1/automation/trust", Ok(None));
    auto.on(
        HttpMethod::Delete,
        &format!("/v1/automation/trust/{ME}"),
        Ok(None),
    );
    let (core, _recv, key) = fleet_host(&f, auto.clone(), None).await;

    let s = core.automation_set_local(true).await.unwrap();
    assert!(s.computer.runs_automation);
    assert_eq!(s.computer.device_id.as_deref(), Some(ME));
    assert_eq!(pin(&core).await, Some((key.public_key(), McpAuto::Edit)));
    let my_fp = fingerprint(&core.fleet_key().await.unwrap().public_key());
    assert_eq!(s.computer.fingerprint, my_fp);
    assert_eq!(
        auto.sent(HttpMethod::Post, "/v1/automation/trust"),
        vec![Some(json!({"device_id": ME, "fingerprint": my_fp}))]
    );

    let s = core.automation_set_local(false).await.unwrap();
    assert!(!s.computer.runs_automation);
    assert_eq!(pin(&core).await, None, "unpinned");
    assert_eq!(
        auto.sent(HttpMethod::Delete, &format!("/v1/automation/trust/{ME}"))
            .len(),
        1
    );
}

#[tokio::test]
async fn a_fingerprint_that_doesnt_match_the_listed_key_is_never_pinned() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(HttpMethod::Post, "/v1/automation/trust", Ok(None));
    let (core, _recv, _key) = fleet_host(&f, auto.clone(), Some("WRONG-FP".into())).await;
    let e = core.automation_set_local(true).await.unwrap_err();
    assert!(e.to_string().contains("fingerprint"), "{e}");
    assert_eq!(pin(&core).await, None);
    assert!(
        auto.sent(HttpMethod::Post, "/v1/automation/trust")
            .is_empty()
    );
}

#[tokio::test]
async fn the_cloud_refusing_the_trust_puts_the_pin_back() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(
        HttpMethod::Post,
        "/v1/automation/trust",
        api(403, "plan.limit_reached"),
    );
    let (core, _recv, key) = fleet_host(&f, auto.clone(), None).await;
    match core.automation_set_local(true).await {
        Err(AppError::Cloud(e)) => assert_eq!(e.code(), "plan.limit_reached"),
        other => panic!("expected the cloud's refusal, got {other:?}"),
    }
    assert_eq!(pin(&core).await, None, "a new pin is undone");

    // Trusted by hand before: it stays, with its auto mode as it was.
    super::trust(&core, ORIGIN).await;
    assert!(core.automation_set_local(true).await.is_err());
    assert_eq!(pin(&core).await, Some((key.public_key(), McpAuto::Off)));
}

#[tokio::test]
async fn off_while_the_cloud_is_unreachable_still_unpins_here() {
    let f = fixtures();
    let auto = Arc::new(FakeAutomation::default());
    auto.on(HttpMethod::Post, "/v1/automation/trust", Ok(None));
    let (core, _recv, _key) = fleet_host(&f, auto.clone(), None).await;
    core.automation_set_local(true).await.unwrap();
    let offline = Err(CloudApiError::Offline("couldn't connect".into()));
    auto.on(HttpMethod::Get, "/v1/automation/status", offline.clone());
    auto.on(
        HttpMethod::Delete,
        &format!("/v1/automation/trust/{ME}"),
        offline,
    );
    assert!(
        core.automation_set_local(false).await.is_err(),
        "the cloud wasn't told"
    );
    assert_eq!(pin(&core).await, None, "but nothing runs here any more");
}
