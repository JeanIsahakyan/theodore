//! Two simulated devices (docs/fleet.md "Sub-spaces on another device"):
//! two cores, each with its own fakes, joined by a pump that carries what
//! the cloud would: requests (and the claim), replies, space events and the
//! encrypted blobs. A space on one starts a sub-space on the other and
//! steers it, waits for it, reads it, merges it back, archives it, with the
//! real signing, trust, gate, bundle and mirror code on both sides. A child
//! of `fleet_tests`, for its harness.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use theodore_contract::{CreateSpaceRequest, ShipKind, Space, SpaceMode, SpaceStatus, models};
use theodore_domain::Sha;
use theodore_fleet_protocol::{ClientMessage, DeviceKey, ProjectRef, RemoteOp, ServerMessage};
use theodore_ports::{FleetInbound, LocalSpaceStart, Store};

use super::{GENERATION, done, eventually, project, settings, start, summary, trust, wait_until};
use crate::testkit::{FakeBlobCall, FakeFleet, Fixtures, fixtures};
use crate::usecases::fleet_mirror::KEPT_EVERY_MS;
use crate::{Core, Receivers};

const DEV_A: &str = "dev_00000000-0000-4000-8000-0000000000a1";
const DEV_B: &str = "dev_00000000-0000-4000-8000-0000000000b1";
/// The parent's snapshot: a commit id the host takes as one.
const FORK: &str = "5a9d0011";

struct Dev {
    f: Arc<Fixtures>,
    core: Core,
    _recv: Receivers,
}

fn public_key(f: &Fixtures) -> String {
    f.fleet.connect(0).public_key
}

/// Starts the link of `core` (the fleet on), up to the point it dials.
async fn dial(f: &Fixtures, core: &Core, accept: bool) {
    core.fleet_set_settings(settings(accept)).await.unwrap();
    wait_until("a link", || f.fleet.starts() == 1).await;
}

/// `core` is `id` on the cloud and sees `peers`.
async fn join(
    f: &Fixtures,
    core: &Core,
    id: &str,
    peers: Vec<theodore_fleet_protocol::DeviceSummary>,
) {
    f.fleet.push(FleetInbound::Connected {
        device_id: id.into(),
        generation: GENERATION,
        resume: BTreeMap::new(),
    });
    wait_until("connected", || core.fleet_tools_available()).await;
    let n = peers.len();
    f.fleet.push(FleetInbound::Message(ServerMessage::Devices {
        devices: peers,
    }));
    eventually("the peers", || async {
        core.fleet_status().await.unwrap().devices.len() == n
    })
    .await;
}

/// Carries between two links what the cloud does: a request to its target
/// (and the yes to its claim), a reply and a space event back to the
/// origin, the blobs both ways.
fn pump(fa: &Fixtures, fb: &Fixtures) -> tokio::task::JoinHandle<()> {
    let (a, b) = (fa.fleet.clone(), fb.fleet.clone());
    let (clock_a, clock_b) = (fa.clock.clone(), fb.clock.clone());
    fn blobs(from: &FakeFleet, to: &FakeFleet) {
        for c in from.blob_calls() {
            if let FakeBlobCall::Put { blob_id, .. } = c
                && to.blob_chunks(&blob_id).is_none()
                && let Some(chunks) = from.blob_chunks(&blob_id)
            {
                to.store_blob(&blob_id, chunks);
            }
        }
    }
    tokio::spawn(async move {
        let (mut seen_a, mut seen_b) = (0, 0);
        let mut tick = 0u32;
        loop {
            // Both clocks move together (a request stays fresh), and a kept
            // row a host held back (a chat message, a space row) is due.
            tick += 1;
            if tick.is_multiple_of(30) {
                clock_a.advance(KEPT_EVERY_MS);
                clock_b.advance(KEPT_EVERY_MS);
            }
            let sent = a.sent();
            for m in &sent[seen_a..] {
                if let ClientMessage::Request { envelope } = m {
                    blobs(&a, &b);
                    b.push(FleetInbound::Message(ServerMessage::Request {
                        envelope: envelope.clone(),
                        generation: GENERATION,
                    }));
                }
            }
            seen_a = sent.len();
            let sent = b.sent();
            for m in &sent[seen_b..] {
                match m {
                    ClientMessage::Claim { req_id, .. } => {
                        b.push(FleetInbound::Message(ServerMessage::ClaimResult {
                            req_id: req_id.clone(),
                            claimed: true,
                            rejection: None,
                        }));
                    }
                    ClientMessage::Reply { envelope } => {
                        blobs(&b, &a);
                        a.push(FleetInbound::Message(ServerMessage::Reply {
                            envelope: envelope.clone(),
                        }));
                    }
                    ClientMessage::SpaceEvent { envelope } => {
                        a.push(FleetInbound::Message(ServerMessage::SpaceEvent {
                            envelope: envelope.clone(),
                        }));
                    }
                    _ => {}
                }
            }
            seen_b = sent.len();
            tokio::time::sleep(Duration::from_millis(3)).await;
        }
    })
}

/// The origin A (a space of its own, its first turn over) and the host B.
async fn duo() -> (Dev, Dev, Space, tokio::task::JoinHandle<()>) {
    let (fa, fb) = (Arc::new(fixtures()), Arc::new(fixtures()));
    let (core_a, recv_a) = start(&fa);
    let (core_b, recv_b) = start(&fb);
    let project_a = project(&fa, &core_a).await;
    let project_b = project(&fb, &core_b).await;
    dial(&fa, &core_a, false).await;
    dial(&fb, &core_b, true).await;
    let (key_a, key_b) = (public_key(&fa), public_key(&fb));
    let listed = |id: &str, key: &str, name: &str, projects: Vec<ProjectRef>| {
        let mut d = summary(id, &DeviceKey::generate().unwrap(), name, projects);
        d.public_key = key.into();
        d.info.app_version = "0.1.52".into();
        d
    };
    let app = |p: &theodore_contract::Project| ProjectRef {
        id: p.id.clone(),
        name: "app".into(),
    };
    join(
        &fa,
        &core_a,
        DEV_A,
        vec![listed(DEV_B, &key_b, "mac2", vec![app(&project_b)])],
    )
    .await;
    join(
        &fb,
        &core_b,
        DEV_B,
        vec![listed(DEV_A, &key_a, "mac1", vec![])],
    )
    .await;
    trust(&core_a, DEV_B).await;
    trust(&core_b, DEV_A).await;
    assert_eq!(project_a.id, project_b.id, "the same project on both");

    // The parent's state: a snapshot the host can take as a commit id; the
    // host's turns don't count the base as merged into the fork.
    fa.git.ship.lock().unwrap().snapshot = Some(Sha::new(FORK));
    fb.git.set_merge_base(FORK, "base000", Sha::new("base000"));
    fa.agents.push_script(done("Wrote the plan."));
    let created = core_a
        .create_space(CreateSpaceRequest {
            project: project_a.id.clone(),
            goal: "Split the type check out".into(),
            name: None,
            branch: None,
            base: None,
            agent: None,
            model: None,
            start_from: None,
            effort: None,
            mode: Some(SpaceMode::Edit),
        })
        .await
        .unwrap();
    wait_until("the parent's turn", || {
        let s = row_of(&fa, &created.id);
        s.turns >= 1 && s.run.is_none() && s.status != SpaceStatus::Running
    })
    .await;
    let parent = row_of(&fa, &created.id);
    let link = pump(&fa, &fb);
    (
        Dev {
            f: fa,
            core: core_a,
            _recv: recv_a,
        },
        Dev {
            f: fb,
            core: core_b,
            _recv: recv_b,
        },
        parent,
        link,
    )
}

fn row_of(f: &Fixtures, id: &str) -> Space {
    serde_json::from_value(f.store.get(models::SPACE, id).unwrap().unwrap().data).unwrap()
}

fn goal(text: &str) -> LocalSpaceStart {
    LocalSpaceStart {
        goal: text.into(),
        device: Some("mac2".into()),
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sub_space_runs_on_the_other_device_and_comes_back_into_its_parent() {
    tokio::time::timeout(Duration::from_secs(120), the_whole_trip())
        .await
        .expect("the trip finished in time");
}

async fn the_whole_trip() {
    eprintln!("duo: building");
    let (a, b, parent, link) = duo().await;
    eprintln!("duo: built");
    // B's turns leave commits (the fake's next checkpoints).
    b.f.git.push_checkpoint(Sha::new("c0ffee1"));
    b.f.git.push_checkpoint(Sha::new("c0ffee2"));
    b.f.agents.push_script(done("Types are fine."));

    // Started on B, from A's state.
    eprintln!("duo: starting");
    let item = a
        .core
        .sub_space_start(&parent.id, SpaceMode::Edit, goal("Run the type check"))
        .await
        .unwrap();
    let rs = item.space.clone();
    assert!(item.remote && item.device.as_deref() == Some("mac2"));
    let hosted =
        b.f.store
            .fleet_hosted_all()
            .unwrap()
            .into_iter()
            .find(|r| r.space == rs)
            .expect("B hosts it for A");
    assert_eq!(hosted.origin_device, DEV_A);
    let on_b = row_of(&b.f, &hosted.local_space);
    assert_eq!(
        (on_b.base_sha.as_str(), on_b.goal.as_str()),
        (FORK, "Run the type check"),
        "B started on A's state"
    );
    // B took the bundle A made in, over the base it has.
    let bundles = b.f.git.bundles.lock().unwrap().clone();
    assert_eq!(
        (
            bundles[0].import,
            bundles[0].tip.as_str(),
            bundles[0].exclude.clone()
        ),
        (true, FORK, vec![Sha::new("base000")])
    );

    eprintln!("duo: started");
    // A waits; B's turn ends; A sees it settle and reads what B's agent said.
    let waited = a
        .core
        .sub_space_wait(&parent.id, std::slice::from_ref(&rs), 20_000)
        .await
        .unwrap();
    assert_eq!(waited.settled, vec![rs.clone()], "{waited:?}");
    wait_until("B's reply is mirrored", || {
        let s = row_of(&a.f, &rs);
        s.turns >= 1 && s.status == SpaceStatus::Idle
    })
    .await;
    // B's chat comes as mirrored rows, a moment after its status.
    eventually("B's reply is readable here", || async {
        a.core
            .sub_space_read(&parent.id, &rs, 10)
            .await
            .unwrap()
            .messages
            .iter()
            .any(|m| m.text.contains("Types are fine."))
    })
    .await;
    let read = a.core.sub_space_read(&parent.id, &rs, 10).await.unwrap();
    assert_eq!(read.space.relation.as_deref(), Some("child"));
    assert_eq!(read.goal, "Run the type check");
    let listed = a
        .core
        .sub_space_list(&parent.id, None, false)
        .await
        .unwrap();
    assert!(
        listed
            .spaces
            .iter()
            .any(|s| s.space == rs && s.parent.is_some())
    );

    // A message from A is B's next turn.
    b.f.agents.push_script(done("Linted too."));
    a.core
        .sub_space_send(&parent.id, SpaceMode::Edit, &rs, "Also lint it", None)
        .await
        .unwrap();
    wait_until("B's second turn", || {
        let s = row_of(&b.f, &hosted.local_space);
        s.turns >= 2 && s.run.is_none() && s.status != SpaceStatus::Running
    })
    .await;
    wait_until("A has it", || {
        let s = row_of(&a.f, &rs);
        s.turns >= 2 && s.status == SpaceStatus::Idle
    })
    .await;

    // Merged back: B's work since the fork, as a bundle, into A's parent.
    let merged = a
        .core
        .sub_space_merge(&parent.id, SpaceMode::Edit, &rs)
        .await
        .unwrap();
    let head = row_of(&b.f, &hosted.local_space).head_sha;
    assert_eq!(
        (merged.from.as_str(), merged.to.as_str()),
        (FORK, head.as_str())
    );
    let apply = a.f.git.apply_calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        (
            apply.from.as_str(),
            apply.to.clone(),
            apply.worktree.display().to_string()
        ),
        (FORK, head.clone(), parent.worktree.clone())
    );
    let here = row_of(&a.f, &rs);
    assert_eq!(
        here.shipped.as_ref().map(|s| s.how),
        Some(ShipKind::MergedIntoParent)
    );
    assert!(here.done_at.is_some());

    // Stopped and archived from A: it reaches B, and the row leaves A.
    a.core
        .sub_space_stop(&parent.id, SpaceMode::Edit, &rs)
        .await
        .unwrap();
    let archived = a
        .core
        .sub_space_archive(&parent.id, SpaceMode::Edit, &rs, false)
        .await
        .unwrap();
    assert_eq!(archived.status, "archived");
    wait_until("B archived it", || {
        row_of(&b.f, &hosted.local_space).status == SpaceStatus::Archived
    })
    .await;
    wait_until("A forgot it", || {
        a.f.store.get(models::SPACE, &rs).unwrap().is_none()
    })
    .await;

    // Every request A sent was signed for B and nothing else ran there.
    let ops: Vec<String> =
        a.f.fleet
            .sent()
            .into_iter()
            .filter_map(|m| match m {
                ClientMessage::Request { envelope } => envelope.peek().ok().map(|r| match r.op {
                    RemoteOp::StartSpace { .. } => "start".to_string(),
                    RemoteOp::Send { .. } => "send".into(),
                    RemoteOp::Stop { .. } => "stop".into(),
                    RemoteOp::ReadFile { .. } => "bundle".into(),
                    RemoteOp::ArchiveSpace { .. } => "archive".into(),
                    other => format!("{other:?}"),
                }),
                _ => None,
            })
            .collect();
    assert_eq!(ops, ["start", "send", "bundle", "stop", "archive"]);
    link.abort();
}
