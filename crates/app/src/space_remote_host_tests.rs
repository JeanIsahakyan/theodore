//! Sub-spaces on other devices, this device as the host (docs/fleet.md
//! "Sub-spaces on another device"): a start whose attachments carry a git
//! bundle of the parent's state starts the space on it, and a `read_file`
//! of `@git-bundle/<from>` hands the space's work back as a bundle. A
//! child of `fleet_spaces_tests`, for its harness.

use std::path::Path;

use theodore_contract::SpaceMode;
use theodore_domain::Sha;
use theodore_fleet_protocol::{
    BUNDLE_PATH_PREFIX, BlobRef, DeviceKey, DeviceKind, FORK_BUNDLE_NAME, FleetMode, RemoteOp,
    codes, open_blob, seal_blob,
};
use theodore_ports::Store;

use super::super::{local_of, my_key, run, space, wait_until};
use super::{err_code, host, ok_value, own_space, settled};
use crate::testkit::{BundleCall, Fixtures, fixtures};

/// A file sealed for this device, its chunks in the fake cloud store.
fn attach(f: &Fixtures, name: &str, bytes: &[u8]) -> BlobRef {
    let (r, chunks) = seal_blob(&my_key(f), bytes, name, "application/octet-stream").unwrap();
    f.fleet.store_blob(&r.blob_id, chunks);
    r
}

fn start(project: &str, space: &str, attachments: Vec<BlobRef>) -> RemoteOp {
    RemoteOp::StartSpace {
        space: space.into(),
        project_id: project.into(),
        goal: "Check the types".into(),
        mode: FleetMode::Edit,
        agent: None,
        model: None,
        effort: None,
        parent: Some("rs_parent".into()),
        depth: 1,
        attachments,
        machine: None,
        source: Default::default(),
    }
}

/// What the origin's `FakeGit` makes of a bundle of `tip` over `base`.
fn bundle(name: &str, tip: &str, base: &str) -> Vec<u8> {
    format!("BUNDLE {name} {tip} {base}").into_bytes()
}

#[tokio::test]
async fn a_forked_start_takes_the_bundle_in_and_starts_on_the_parents_state() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    // The fork isn't in the base's history: a turn doesn't "merge the base in".
    f.git
        .set_merge_base("fa4e111", "base000", Sha::new("base000"));
    let fork = attach(
        &f,
        FORK_BUNDLE_NAME,
        &bundle("refs/theodore/fork/rs_child", "fa4e111", "base000"),
    );
    let notes = attach(&f, "notes.txt", b"look at the cache");
    f.agents.push_script(super::super::done("Checked."));
    let r = run(
        &f,
        &h.key,
        start(&h.project.id, "rs_child", vec![fork.clone(), notes]),
    )
    .await;
    ok_value(r);

    // Taken in under the fork ref, then the space started on its tip.
    assert_eq!(
        f.git.bundles.lock().unwrap().clone(),
        vec![BundleCall {
            import: true,
            name: "refs/theodore/fork/rs_child".into(),
            tip: Sha::new("fa4e111"),
            exclude: vec![Sha::new("base000")],
        }]
    );
    let local = local_of(&f, "rs_child");
    let started = settled(&f, &local).await;
    assert_eq!(
        started.base_sha,
        Sha::new("fa4e111"),
        "its diff base is the fork"
    );
    assert_eq!(
        started.base, "main",
        "it still ships against the base branch"
    );
    // The bundle isn't a file for the agent; the other attachment still is.
    let ctx = Path::new(&started.worktree).join(".context");
    assert!(!ctx.join(FORK_BUNDLE_NAME).exists());
    assert!(ctx.join("notes.txt").exists());
    // Fetched and gone from the cloud.
    assert!(
        f.fleet.blob_calls().iter().any(
            |c| format!("{c:?}").contains(&fork.blob_id) && format!("{c:?}").contains("Delete")
        ),
        "the bundle's blob was deleted"
    );
}

#[tokio::test]
async fn a_bundle_the_host_cant_take_in_refuses_the_start_and_runs_nothing() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    // The fork isn't in the base's history: a turn doesn't "merge the base in".
    f.git
        .set_merge_base("fa4e111", "base000", Sha::new("base000"));
    let fork = attach(
        &f,
        FORK_BUNDLE_NAME,
        &bundle("refs/theodore/fork/rs_child", "fa4e111", "base000"),
    );
    f.git
        .bundle_errors
        .lock()
        .unwrap()
        .push_back(theodore_ports::GitError::Refused(
            "couldn't take the bundle in (is the base it builds on here?)".into(),
        ));
    let r = run(&f, &h.key, start(&h.project.id, "rs_child", vec![fork])).await;
    assert_eq!(err_code(r), codes::INVALID);
    assert!(
        f.store
            .fleet_hosted_all()
            .unwrap()
            .iter()
            .all(|r| r.space != "rs_child"),
        "no space was made"
    );
}

#[tokio::test]
async fn read_file_of_a_bundle_path_hands_the_spaces_work_back_sealed_for_the_origin() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    // The fork isn't in the base's history: a turn doesn't "merge the base in".
    f.git
        .set_merge_base("fa4e111", "base000", Sha::new("base000"));
    let fork = attach(
        &f,
        FORK_BUNDLE_NAME,
        &bundle("refs/theodore/fork/rs_child", "fa4e111", "base000"),
    );
    f.agents.push_script(super::super::done("Checked."));
    ok_value(run(&f, &h.key, start(&h.project.id, "rs_child", vec![fork])).await);
    let local = local_of(&f, "rs_child");
    let child = settled(&f, &local).await;

    let path = format!("{BUNDLE_PATH_PREFIX}fa4e111");
    let value = ok_value(
        run(
            &f,
            &h.key,
            RemoteOp::ReadFile {
                space: "rs_child".into(),
                path,
                max_bytes: 1 << 20,
            },
        )
        .await,
    );
    let blob: BlobRef = serde_json::from_value(value["blob"].clone()).unwrap();
    let chunks = f.fleet.blob_chunks(&blob.blob_id).expect("uploaded");
    // Opens with the origin's seed only, and holds the child's head over
    // what the origin already has.
    let bytes = open_blob(h.key.seed(), &blob, &chunks).unwrap();
    assert_eq!(
        String::from_utf8(bytes).unwrap(),
        format!(
            "BUNDLE refs/theodore/bundle/{local} {} fa4e111",
            child.head_sha.as_str()
        )
    );
    assert!(open_blob(DeviceKey::generate().unwrap().seed(), &blob, &chunks).is_err());

    // Not a commit id: refused, nothing bundled.
    let before = f.git.bundles.lock().unwrap().len();
    for bad in ["", "zz", "--all", "fa4e111 ^main"] {
        let r = run(
            &f,
            &h.key,
            RemoteOp::ReadFile {
                space: "rs_child".into(),
                path: format!("{BUNDLE_PATH_PREFIX}{bad}"),
                max_bytes: 1 << 20,
            },
        )
        .await;
        assert_eq!(err_code(r), codes::INVALID, "{bad:?}");
    }
    assert_eq!(f.git.bundles.lock().unwrap().len(), before);
    wait_until("quiet", || space(&f, &local).run.is_none()).await;
}

#[tokio::test]
async fn a_bundle_path_reads_only_a_space_here_and_never_a_plain_files_rules() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let own = own_space(&f, &h, "Pick a store", SpaceMode::Edit).await;
    // A space of this computer's own reads as any file would (Ask).
    let ok = run(
        &f,
        &h.key,
        RemoteOp::ReadFile {
            space: own.id.clone(),
            path: format!("{BUNDLE_PATH_PREFIX}ba5e000"),
            max_bytes: 1 << 20,
        },
    )
    .await;
    ok_value(ok);
    // One that isn't here.
    let r = run(
        &f,
        &h.key,
        RemoteOp::ReadFile {
            space: "nope".into(),
            path: format!("{BUNDLE_PATH_PREFIX}ba5e000"),
            max_bytes: 1 << 20,
        },
    )
    .await;
    assert_eq!(err_code(r), codes::UNKNOWN_SPACE);
}
