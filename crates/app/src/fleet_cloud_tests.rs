//! Theodore Cloud from this device (docs/cloud-spaces.md "Desktop and
//! phone"): the cloud device is listed with its offer, and a start there
//! carries the machine size the user picked; a computer's start doesn't.

use std::collections::BTreeMap;
use std::time::Duration;

use theodore_contract::{
    FleetCloudMachine, FleetCloudOffer, FleetMachineSize, FleetSettingsRequest, FleetStartRequest,
    FleetTrustRequest, SpaceMode,
};
use theodore_fleet_protocol::{
    ClientMessage, CloudMachine, CloudOffer, DeviceInfo, DeviceKey, DeviceKind, DeviceOs,
    DeviceSummary, FleetMode, MachineSize, ProjectRef, RemoteOp, ServerMessage, SignedEnvelope,
};
use theodore_ports::{AccountSession, Clock, FleetInbound, Secrets};

use crate::testkit::{Fixtures, fixtures, sample_account_session};
use crate::{Core, Deps, Receivers};

const ME: &str = "dev_00000000-0000-4000-8000-000000000001";
const CLOUD_DEV: &str = "dev_00000000-0000-4000-8000-0000000000c1";
const MAC: &str = "dev_00000000-0000-4000-8000-000000000003";
const WAIT: Duration = Duration::from_secs(20);

async fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while tokio::time::Instant::now() < deadline {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    if cond() {
        return;
    }
    panic!("not in time: {what}");
}

fn start(f: &Fixtures) -> (Core, Receivers) {
    let session = AccountSession {
        organization_id: Some("org_a".into()),
        role: Some("admin".into()),
        ..sample_account_session("rt_1", f.clock.now() + 300_000)
    };
    f.secrets
        .set(
            theodore_secrets::THEODORE_ACCOUNT,
            &serde_json::to_string(&session).unwrap(),
        )
        .unwrap();
    Core::start(Deps {
        account_client_id: Some("client_01TEST".into()),
        account_cloud_url: Some("https://cloud.example".into()),
        tools: Some(f.tools.clone()),
        ..f.deps_with_fleet()
    })
}

fn offer() -> CloudOffer {
    let m = |size, cpu_millis, memory_mib, disk_gib, allowed| CloudMachine {
        size,
        cpu_millis,
        memory_mib,
        disk_gib,
        allowed,
    };
    CloudOffer {
        machines: vec![
            m(MachineSize::Small, 500, 4096, 8, true),
            m(MachineSize::Standard, 1000, 6144, 12, true),
            m(MachineSize::Large, 4000, 12288, 20, false),
        ],
        plan: "pro".into(),
        minutes_used: 126,
        minutes_included: 2400,
        parallel_limit: 5,
        running: 1,
        agents_connected: vec!["claude".into()],
    }
}

fn device(id: &str, key: &DeviceKey, kind: DeviceKind, cloud: Option<CloudOffer>) -> DeviceSummary {
    DeviceSummary {
        device_id: id.into(),
        info: DeviceInfo {
            name: if kind == DeviceKind::Cloud {
                "Theodore Cloud".into()
            } else {
                "mac1".into()
            },
            os: DeviceOs::Linux,
            kind,
            app_version: "0.1.0".into(),
            accepts_remote: true,
            projects: vec![ProjectRef {
                id: "github:acme/app".into(),
                name: "acme/app".into(),
            }],
            max_mode: FleetMode::Run,
            agents: vec![],
            mcp_auto: vec![],
            cloud,
        },
        online: true,
        last_seen_ms: 0,
        public_key: key.public_key(),
    }
}

async fn connect(f: &Fixtures, core: &Core, devices: Vec<DeviceSummary>) {
    core.fleet_set_settings(FleetSettingsRequest {
        enabled: Some(true),
        accept_remote: Some(false),
        max_mode: None,
        name: Some("mac2".into()),
    })
    .await
    .unwrap();
    wait_until("a link", || f.fleet.starts() == 1).await;
    f.fleet.push(FleetInbound::Connected {
        device_id: ME.into(),
        generation: 7,
        resume: BTreeMap::new(),
    });
    wait_until("connected", || core.fleet_tools_available()).await;
    let n = devices.len();
    f.fleet
        .push(FleetInbound::Message(ServerMessage::Devices { devices }));
    let deadline = tokio::time::Instant::now() + WAIT;
    while core.fleet_status().await.unwrap().devices.len() != n {
        assert!(tokio::time::Instant::now() < deadline, "the devices");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn trust(core: &Core, id: &str) {
    let key = core
        .fleet_status()
        .await
        .unwrap()
        .devices
        .into_iter()
        .find(|d| d.device_id == id)
        .unwrap()
        .public_key;
    core.fleet_trust_device(FleetTrustRequest {
        device_id: id.into(),
        trusted: true,
        public_key: Some(key),
    })
    .await
    .unwrap();
}

fn requests(f: &Fixtures) -> Vec<SignedEnvelope> {
    f.fleet
        .sent()
        .into_iter()
        .filter_map(|m| match m {
            ClientMessage::Request { envelope } => Some(envelope),
            _ => None,
        })
        .collect()
}

fn start_req(device: &str) -> FleetStartRequest {
    FleetStartRequest {
        device_id: device.into(),
        project_id: "github:acme/app".into(),
        goal: "Fix the login".into(),
        mode: SpaceMode::Edit,
        agent: None,
        model: None,
        effort: None,
    }
}

fn machine_of(f: &Fixtures, at: usize) -> Option<MachineSize> {
    let mine = f.fleet.connect(0).public_key;
    match requests(f)[at].open(&mine).expect("signed here").op {
        RemoteOp::StartSpace { machine, .. } => machine,
        op => panic!("not a start: {op:?}"),
    }
}

#[tokio::test]
async fn the_cloud_device_is_listed_with_its_offer() {
    let f = fixtures();
    let (core, _recv) = start(&f);
    let (cloud, mac) = (
        DeviceKey::generate().unwrap(),
        DeviceKey::generate().unwrap(),
    );
    connect(
        &f,
        &core,
        vec![
            device(CLOUD_DEV, &cloud, DeviceKind::Cloud, Some(offer())),
            // A computer claiming an offer: not shown, it isn't the cloud.
            device(MAC, &mac, DeviceKind::Desktop, Some(offer())),
        ],
    )
    .await;
    let devices = core.fleet_status().await.unwrap().devices;
    let listed = devices.iter().find(|d| d.device_id == CLOUD_DEV).unwrap();
    assert_eq!(listed.kind, "cloud");
    assert_eq!(listed.name, "Theodore Cloud");
    assert_eq!(
        listed.cloud,
        Some(FleetCloudOffer {
            machines: vec![
                FleetCloudMachine {
                    size: FleetMachineSize::Small,
                    cpu_millis: 500,
                    memory_mib: 4096,
                    disk_gib: 8,
                    allowed: true,
                },
                FleetCloudMachine {
                    size: FleetMachineSize::Standard,
                    cpu_millis: 1000,
                    memory_mib: 6144,
                    disk_gib: 12,
                    allowed: true,
                },
                FleetCloudMachine {
                    size: FleetMachineSize::Large,
                    cpu_millis: 4000,
                    memory_mib: 12288,
                    disk_gib: 20,
                    allowed: false,
                },
            ],
            plan: "pro".into(),
            minutes_used: 126,
            minutes_included: 2400,
            parallel_limit: 5,
            running: 1,
            agents_connected: vec!["claude".into()],
        })
    );
    let computer = devices.iter().find(|d| d.device_id == MAC).unwrap();
    assert_eq!(computer.cloud, None);
}

#[tokio::test]
async fn a_start_on_the_cloud_carries_the_machine_a_computers_doesnt() {
    let f = fixtures();
    let (core, _recv) = start(&f);
    let (cloud, mac) = (
        DeviceKey::generate().unwrap(),
        DeviceKey::generate().unwrap(),
    );
    connect(
        &f,
        &core,
        vec![
            device(CLOUD_DEV, &cloud, DeviceKind::Cloud, Some(offer())),
            device(MAC, &mac, DeviceKind::Desktop, None),
        ],
    )
    .await;
    trust(&core, CLOUD_DEV).await;
    trust(&core, MAC).await;

    core.fleet_start_space_on(start_req(CLOUD_DEV), Some(FleetMachineSize::Standard))
        .await
        .unwrap();
    assert_eq!(machine_of(&f, 0), Some(MachineSize::Standard));

    // None picked: the plan's default.
    core.fleet_start_space(start_req(CLOUD_DEV)).await.unwrap();
    assert_eq!(machine_of(&f, 1), None);

    // A computer has no sizes: its op stays as it was.
    core.fleet_start_space_on(start_req(MAC), Some(FleetMachineSize::Large))
        .await
        .unwrap();
    assert_eq!(machine_of(&f, 2), None);
}

#[test]
fn the_clouds_refusals_say_what_to_do() {
    use crate::usecases::fleet::Answer;
    use crate::usecases::fleet_origin::answer_error;
    let quota = answer_error(&Answer::Refused {
        code: "fleet.quota_exceeded".into(),
        words: None,
    });
    assert_eq!(
        quota.as_deref(),
        Some("Out of cloud hours, or too many cloud spaces running. See Settings → Cloud.")
    );
    let down = answer_error(&Answer::Err {
        code: "fleet.cloud_unavailable".into(),
        message: "container didn't start".into(),
    });
    assert_eq!(
        down.as_deref(),
        Some("The cloud couldn't start this space.")
    );
    let policy = answer_error(&Answer::Refused {
        code: "team.policy_blocked".into(),
        words: None,
    });
    assert_eq!(
        policy.as_deref(),
        Some("Your organization's policy caps your cloud hours. Ask an admin to raise it.")
    );
    // Every other code as before.
    let other = answer_error(&Answer::Refused {
        code: "fleet.offline".into(),
        words: None,
    });
    assert_eq!(
        other.as_deref(),
        Some("refused by the cloud: fleet.offline")
    );
}
