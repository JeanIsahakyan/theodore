//! Sub-spaces on other devices, this device as the origin (docs/spaces.md
//! "Sub-spaces on other devices", docs/fleet.md "Sub-spaces on another
//! device"): `space_start {device}` forks from the parent's state, the
//! child is listed under the parent, `space_wait` / `read` / `send` /
//! `stop` / `merge` / `archive` reach it, and its work merges back. The
//! host is played by signed replies and mirrored rows (the harness of
//! `fleet_follow_tests`); the host's own half is `space_remote_host_tests`.

use serde_json::json;
use theodore_contract::{CreateSpaceRequest, ShipKind, Space, SpaceMode, SpaceStatus, models};
use theodore_domain::Sha;
use theodore_fleet_protocol::{
    BUNDLE_PATH_PREFIX, BlobRef, DeviceKey, FORK_BUNDLE_NAME, ReadFileResult, RemoteOp,
    ReplyOutcome, codes, open_blob, seal_blob,
};
use theodore_ports::{LocalSpaceStart, Store};

use super::super::{
    TARGET, answer_start, connect, done, my_key, project, requests, signed_reply, start, summary,
    trust, wait_until,
};
use super::{answered, host_space, row, space_here};
use crate::testkit::{BundleCall, Fixtures, fixtures};
use crate::{Core, Receivers};

struct Origin {
    core: Core,
    _recv: Receivers,
    host: DeviceKey,
    parent: Space,
}

/// Connected, `TARGET` ("mac1", at `version`) trusted, a space of this
/// computer's own whose first turn is over.
async fn origin(f: &Fixtures, version: &str) -> Origin {
    let (core, recv) = start(f);
    let project = project(f, &core).await;
    let host = DeviceKey::generate().unwrap();
    let mut mac = summary(
        TARGET,
        &host,
        "mac1",
        vec![theodore_fleet_protocol::ProjectRef {
            id: project.id.clone(),
            name: "app".into(),
        }],
    );
    mac.info.app_version = version.into();
    connect(f, &core, false, vec![mac]).await;
    trust(&core, TARGET).await;
    f.agents.push_script(done("Wrote the plan."));
    let created = core
        .create_space(CreateSpaceRequest {
            project: project.id.clone(),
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
        let s: Space = serde_json::from_value(
            f.store
                .get(models::SPACE, &created.id)
                .unwrap()
                .unwrap()
                .data,
        )
        .unwrap();
        s.turns >= 1 && s.run.is_none() && s.status != SpaceStatus::Running
    })
    .await;
    let parent = space_here(f, &created.id);
    Origin {
        core,
        _recv: recv,
        host,
        parent,
    }
}

fn start_req(goal: &str) -> LocalSpaceStart {
    LocalSpaceStart {
        goal: goal.into(),
        device: Some("mac1".into()),
        ..Default::default()
    }
}

/// The host's row of the child, as it mirrors it: `head` its checkpoint.
fn child_row(rs: &str, status: &str, head: &str) -> serde_json::Value {
    let mut v = host_space(rs, status);
    v["head_sha"] = json!(head);
    v["base_sha"] = json!("hostbase");
    v
}

#[tokio::test]
async fn a_remote_sub_space_forks_from_the_parents_state_and_is_listed_under_it() {
    let f = fixtures();
    let o = origin(&f, "0.1.52").await;
    let (core, parent) = (&o.core, &o.parent);

    let starting = tokio::spawn({
        let (core, id) = (core.clone(), parent.id.clone());
        async move {
            core.sub_space_start(&id, SpaceMode::Edit, start_req("Run the type check"))
                .await
        }
    });
    let req = answer_start(&f, &o.host, 0, "type-check").await;
    let item = starting.await.unwrap().unwrap();
    let rs = item.space.clone();
    assert!(rs.starts_with("rs_"));
    assert_eq!(
        (
            item.remote,
            item.device.as_deref(),
            item.relation.as_deref()
        ),
        (true, Some("mac1"), Some("child"))
    );
    assert_eq!(
        item.parent.as_ref().map(|p| (p.space.as_str(), p.depth)),
        Some((parent.id.as_str(), 1))
    );

    // The bundle of the parent's state rides the start as an attachment,
    // sealed for the host: its snapshot over the base the host has.
    let RemoteOp::StartSpace {
        attachments,
        depth,
        parent: fleet_parent,
        ..
    } = &req.op
    else {
        panic!("{req:?}")
    };
    assert_eq!(*depth, 1);
    assert_eq!(
        fleet_parent.as_deref(),
        Some(core.fleet_parent_id(&parent.id).await.as_str())
    );
    let [blob] = attachments.as_slice() else {
        panic!("one attachment: {attachments:?}")
    };
    assert_eq!(blob.name, FORK_BUNDLE_NAME);
    let chunks = f.fleet.blob_chunks(&blob.blob_id).expect("uploaded");
    let sent = String::from_utf8(open_blob(o.host.seed(), blob, &chunks).unwrap()).unwrap();
    let snap = f
        .git
        .bundles
        .lock()
        .unwrap()
        .first()
        .cloned()
        .expect("a bundle was made");
    assert_eq!(
        snap,
        BundleCall {
            import: false,
            name: format!("refs/theodore/fork/{rs}"),
            tip: snap.tip.clone(),
            exclude: vec![Sha::new("base000")],
        }
    );
    assert_eq!(
        sent,
        format!(
            "BUNDLE refs/theodore/fork/{rs} {} base000",
            snap.tip.as_str()
        )
    );
    assert!(open_blob(DeviceKey::generate().unwrap().seed(), blob, &chunks).is_err());

    // A row at once: under the parent, forked from its state.
    let stub = space_here(&f, &rs);
    assert_eq!(
        stub.parent.as_ref().map(|p| p.space.as_str()),
        Some(parent.id.as_str())
    );
    assert_eq!(stub.base_sha, snap.tip);
    assert!(stub.remote.is_some());

    // The host's rows keep both: its words don't move the fork or the tree.
    mirrored_with(
        &f,
        &o.host,
        &rs,
        1,
        child_row(&rs, "running", snap.tip.as_str()),
    )
    .await;
    let s = space_here(&f, &rs);
    assert_eq!(
        s.parent.as_ref().map(|p| p.space.as_str()),
        Some(parent.id.as_str())
    );
    assert_eq!(s.base_sha, snap.tip, "the fork point stays the diff base");

    // Listed, read, waited for.
    let list = core
        .sub_space_list(&parent.id, None, false)
        .await
        .unwrap()
        .spaces;
    let listed = list.iter().find(|s| s.space == rs).expect("listed");
    assert_eq!(
        (listed.relation.as_deref(), listed.status.as_str()),
        (Some("child"), "running")
    );
    let read = core.sub_space_read(&parent.id, &rs, 10).await.unwrap();
    assert_eq!(read.goal, "Port it");
    let waited = core
        .sub_space_wait(&parent.id, std::slice::from_ref(&rs), 30)
        .await
        .unwrap();
    assert!(waited.settled.is_empty(), "still running");
    mirrored_with(&f, &o.host, &rs, 2, child_row(&rs, "idle", "head222")).await;
    let waited = core
        .sub_space_wait(&parent.id, std::slice::from_ref(&rs), 5_000)
        .await
        .unwrap();
    assert_eq!(waited.settled, vec![rs.clone()]);
}

/// A mirror of the child's `space` row, kept once it lands.
async fn mirrored_with(
    f: &Fixtures,
    host: &DeviceKey,
    rs: &str,
    seq: u64,
    data: serde_json::Value,
) {
    let (status, head) = (data["status"].clone(), data["head_sha"].clone());
    super::mirror(f, host, rs, seq, models::SPACE, rs, data);
    // The host's row has its own `updated_at`; a stub has the clock's.
    wait_until("the mirrored space", || {
        row(f, models::SPACE, rs).is_some_and(|r| {
            r["status"] == status && r["head_sha"] == head && r["updated_at"] == json!(2)
        })
    })
    .await;
}

/// Started and mirrored once: `(origin, rs, the fork's sha)`.
async fn started(f: &Fixtures) -> (Origin, String, Sha) {
    let o = origin(f, "0.1.52").await;
    let starting = tokio::spawn({
        let (core, id) = (o.core.clone(), o.parent.id.clone());
        async move {
            core.sub_space_start(&id, SpaceMode::Edit, start_req("Run the type check"))
                .await
        }
    });
    answer_start(f, &o.host, 0, "type-check").await;
    let rs = starting.await.unwrap().unwrap().space;
    let fork = space_here(f, &rs).base_sha;
    mirrored_with(f, &o.host, &rs, 1, child_row(&rs, "idle", "head222")).await;
    (o, rs, fork)
}

#[tokio::test]
async fn send_stop_and_archive_reach_the_host() {
    let f = fixtures();
    let (o, rs, _fork) = started(&f).await;
    let (core, pid) = (o.core.clone(), o.parent.id.clone());

    // send: its next turn there, in at most this turn's mode.
    let send = tokio::spawn({
        let (core, pid, rs) = (core.clone(), pid.clone(), rs.clone());
        async move {
            core.sub_space_send(&pid, SpaceMode::Edit, &rs, "Also lint it", None)
                .await
        }
    });
    let op = answered(&f, &o.host, 1).await;
    assert!(
        matches!(&op, RemoteOp::Send { space, text, .. } if *space == rs && text == "Also lint it"),
        "{op:?}"
    );
    send.await.unwrap().unwrap();

    // stop: the host stops the turn.
    let stop = tokio::spawn({
        let (core, pid, rs) = (core.clone(), pid.clone(), rs.clone());
        async move { core.sub_space_stop(&pid, SpaceMode::Edit, &rs).await }
    });
    let op = answered(&f, &o.host, 2).await;
    assert!(
        matches!(&op, RemoteOp::Stop { space } if *space == rs),
        "{op:?}"
    );
    stop.await.unwrap().unwrap();

    // archive: unmerged work refuses; with force the host archives it and
    // the row leaves this device.
    let e = core
        .sub_space_archive(&pid, SpaceMode::Edit, &rs, false)
        .await
        .unwrap_err()
        .to_string();
    assert!(e.contains("sub_spaces.unmerged"), "{e}");
    assert_eq!(requests(&f).len(), 3, "nothing sent for a refusal");
    let archive = tokio::spawn({
        let (core, pid, rs) = (core.clone(), pid.clone(), rs.clone());
        async move {
            core.sub_space_archive(&pid, SpaceMode::Edit, &rs, true)
                .await
        }
    });
    let op = answered(&f, &o.host, 3).await;
    assert!(
        matches!(&op, RemoteOp::ArchiveSpace { space } if *space == rs),
        "{op:?}"
    );
    let item = archive.await.unwrap().unwrap();
    assert_eq!(item.status, "archived");
    wait_until("the row is forgotten", || {
        row(&f, models::SPACE, &rs).is_none()
    })
    .await;
}

#[tokio::test]
async fn merge_brings_the_hosts_work_back_into_the_parent_and_marks_it_done() {
    let f = fixtures();
    let (o, rs, fork) = started(&f).await;
    let (core, parent) = (o.core.clone(), o.parent.clone());

    let merging = tokio::spawn({
        let (core, pid, rs) = (core.clone(), parent.id.clone(), rs.clone());
        async move { core.sub_space_merge(&pid, SpaceMode::Edit, &rs).await }
    });
    // The host is asked for its work since the fork, as a bundle.
    wait_until("the bundle request", || requests(&f).len() > 1).await;
    let req = requests(&f).remove(1).peek().unwrap();
    let RemoteOp::ReadFile { space, path, .. } = &req.op else {
        panic!("{:?}", req.op)
    };
    assert_eq!(space, &rs);
    assert_eq!(path, &format!("{BUNDLE_PATH_PREFIX}{}", fork.as_str()));
    // Its answer: a bundle sealed for this device.
    let bundle = format!("BUNDLE refs/theodore/bundle/c1 head222 {}", fork.as_str());
    let (blob, chunks) = seal_blob(
        &my_key(&f),
        bundle.as_bytes(),
        "theodore-work.bundle",
        "application/octet-stream",
    )
    .unwrap();
    f.fleet.store_blob(&blob.blob_id, chunks);
    f.fleet.push(signed_reply(
        &o.host,
        TARGET,
        &req.req_id,
        ReplyOutcome::Ok {
            value: serde_json::to_value(ReadFileResult { blob: blob.clone() }).unwrap(),
        },
    ));
    let merged = merging.await.unwrap().unwrap();
    assert_eq!(
        (merged.from.as_str(), merged.to.as_str()),
        (fork.as_str(), "head222")
    );
    assert!(merged.conflicts.is_empty());

    // Taken in under this repo's fleet ref, applied three-way to the
    // parent's worktree, from the fork to the child's head.
    assert!(f.git.bundles.lock().unwrap().iter().any(|b| b.import
        && b.name == format!("refs/theodore/fleet/{rs}")
        && b.tip == Sha::new("head222")));
    let apply = f.git.apply_calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        (apply.from, apply.to, apply.worktree.display().to_string()),
        (fork.clone(), Sha::new("head222"), parent.worktree.clone())
    );
    assert_eq!(apply.theirs, "sub-space port-it");

    // Done, merged into the parent; the host's next rows don't undo it.
    let s = space_here(&f, &rs);
    assert_eq!(
        s.shipped.as_ref().map(|s| s.how),
        Some(ShipKind::MergedIntoParent)
    );
    assert!(s.done_at.is_some());
    mirrored_with(&f, &o.host, &rs, 2, child_row(&rs, "idle", "head222")).await;
    let s = space_here(&f, &rs);
    assert!(s.done_at.is_some(), "a mirrored row keeps the merge");
    assert_eq!(s.shipped.as_ref().map(|s| s.head.as_str()), Some("head222"));

    // Nothing new until it works again; then only what came since.
    let e = core
        .sub_space_merge(&parent.id, SpaceMode::Edit, &rs)
        .await
        .unwrap_err()
        .to_string();
    assert!(e.contains("sub_spaces.nothing_new"), "{e}");
    assert_eq!(requests(&f).len(), 2, "no second bundle asked for");
    // Now archivable without force: its work is merged.
    let archive = tokio::spawn({
        let (core, pid, rs) = (core.clone(), parent.id.clone(), rs.clone());
        async move {
            core.sub_space_archive(&pid, SpaceMode::Edit, &rs, false)
                .await
        }
    });
    let op = answered(&f, &o.host, 2).await;
    assert!(matches!(op, RemoteOp::ArchiveSpace { .. }));
    archive.await.unwrap().unwrap();
}

#[tokio::test]
async fn a_running_child_and_a_host_that_cant_bundle_leave_the_parent_untouched() {
    let f = fixtures();
    let (o, rs, _fork) = started(&f).await;
    let (core, pid) = (o.core.clone(), o.parent.id.clone());

    mirrored_with(&f, &o.host, &rs, 2, child_row(&rs, "running", "head222")).await;
    let e = core
        .sub_space_merge(&pid, SpaceMode::Edit, &rs)
        .await
        .unwrap_err()
        .to_string();
    assert!(e.contains("sub_spaces.running"), "{e}");

    mirrored_with(&f, &o.host, &rs, 3, child_row(&rs, "idle", "head222")).await;
    let merging = tokio::spawn({
        let (core, pid, rs) = (core.clone(), pid.clone(), rs.clone());
        async move { core.sub_space_merge(&pid, SpaceMode::Edit, &rs).await }
    });
    wait_until("the bundle request", || requests(&f).len() > 1).await;
    let req = requests(&f).remove(1).peek().unwrap();
    f.fleet.push(signed_reply(
        &o.host,
        TARGET,
        &req.req_id,
        ReplyOutcome::Err {
            code: codes::INVALID.into(),
            message: "no such file in this space".into(),
        },
    ));
    let e = merging.await.unwrap().unwrap_err().to_string();
    assert!(e.contains("fleet.invalid"), "{e}");
    assert!(
        !e.contains("no such file"),
        "only the code reaches an agent: {e}"
    );
    assert!(
        f.git.apply_calls.lock().unwrap().is_empty(),
        "nothing applied"
    );
    assert!(space_here(&f, &rs).done_at.is_none());
}

#[tokio::test]
async fn a_host_too_old_to_fork_or_refusing_starts_nothing() {
    let f = fixtures();
    let o = origin(&f, "0.1.50").await;
    let e = o
        .core
        .sub_space_start(&o.parent.id, SpaceMode::Edit, start_req("Run it"))
        .await
        .unwrap_err()
        .to_string();
    assert!(e.contains("0.1.52"), "{e}");
    assert!(requests(&f).is_empty() && f.git.bundles.lock().unwrap().is_empty());

    // A host that says no: its code alone, no row, the blob gone.
    let f = fixtures();
    let o = origin(&f, "0.1.52").await;
    let starting = tokio::spawn({
        let (core, id) = (o.core.clone(), o.parent.id.clone());
        async move {
            core.sub_space_start(&id, SpaceMode::Edit, start_req("Run it"))
                .await
        }
    });
    wait_until("the request", || !requests(&f).is_empty()).await;
    let req = requests(&f).remove(0).peek().unwrap();
    let RemoteOp::StartSpace {
        attachments, space, ..
    } = &req.op
    else {
        panic!()
    };
    let blob: BlobRef = attachments[0].clone();
    f.fleet.push(signed_reply(
        &o.host,
        TARGET,
        &req.req_id,
        ReplyOutcome::Err {
            code: codes::INVALID.into(),
            message: "couldn't take the parent's state in".into(),
        },
    ));
    let e = starting.await.unwrap().unwrap_err().to_string();
    assert!(
        e.contains("fleet.invalid") && !e.contains("take the parent"),
        "{e}"
    );
    assert!(
        row(&f, models::SPACE, space).is_none(),
        "no row for a refused start"
    );
    wait_until("the blob is deleted", || {
        f.fleet.blob_chunks(&blob.blob_id).is_none()
    })
    .await;
}

#[tokio::test]
async fn archiving_the_parent_archives_its_remote_child_on_the_host() {
    let f = fixtures();
    let (o, rs, _fork) = started(&f).await;
    let (core, pid) = (o.core.clone(), o.parent.id.clone());
    let archive = tokio::spawn(async move { core.archive_space(&pid).await });
    let op = answered(&f, &o.host, 1).await;
    assert!(
        matches!(&op, RemoteOp::ArchiveSpace { space } if *space == rs),
        "{op:?}"
    );
    archive.await.unwrap().unwrap();
    wait_until("the row is forgotten", || {
        row(&f, models::SPACE, &rs).is_none()
    })
    .await;
}
