//! Any space on a computer (docs/fleet.md "Any space on a computer"): a
//! trusted device lists, reads, asks, messages and answers this computer's
//! spaces and merges their sub-spaces, through the gate like any request;
//! a space hosted here for another device starts sub-spaces within that
//! device's rights, mirrored to it. A child of `fleet_tests`, for its
//! harness.

use theodore_contract::{
    AskedBy, CreateSpaceRequest, FleetAuto, FleetAutoRequest, FleetConfirm, FleetConfirmAction,
    FleetConfirmAnswer, FleetSettingsRequest, Project, Space, SpaceMode, SpaceNote, SpaceStatus,
    models,
};
use theodore_domain::Sha;
use theodore_fleet_protocol::{
    DeviceKey, DeviceKind, FleetMode, MirroredSubSpace, QueuedMessageAction, RemoteOp,
    RemoteSpaceEvent, ReplyOutcome, SUB_SPACE_MODEL, codes,
};
use theodore_ports::{AgentEvent, Clock, LocalSpaceStart, SpaceToolError, Store};

use super::{
    ORIGIN, STRANGER, claim_result, claimed, client, connect, deliver, done, events, last_mirror,
    local_of, mirrored, observed, project, refusal, reply_of, retitle, run, sealed, sealed_from,
    space, start, start_with, summary, trust, wait_until, which_store,
};
use crate::testkit::{Fixtures, fixtures};
use crate::usecases::fleet_host::HostedTool;
use crate::usecases::fleet_mirror::KEPT_EVERY_MS;
use crate::{Core, Receivers};

struct Host {
    core: Core,
    _recv: Receivers,
    project: Project,
    key: DeviceKey,
    _spaces: tempfile::TempDir,
}

/// Connected, accepting up to `max`, `ORIGIN` listed as `kind` and
/// trusted; worktrees are real folders (`space_ask` runs in one).
async fn host(f: &Fixtures, kind: DeviceKind, max: SpaceMode) -> Host {
    let spaces = tempfile::tempdir().unwrap();
    f.git.set_space_root(spaces.path());
    let (core, recv) = start(f);
    let project = project(f, &core).await;
    let key = DeviceKey::generate().unwrap();
    let origin = match kind {
        DeviceKind::Desktop => summary(ORIGIN, &key, "mac1", vec![]),
        other => client(ORIGIN, &key, "Claude", other),
    };
    connect(f, &core, true, vec![origin]).await;
    core.fleet_set_settings(FleetSettingsRequest {
        enabled: None,
        accept_remote: None,
        max_mode: Some(max),
        name: None,
    })
    .await
    .unwrap();
    trust(&core, ORIGIN).await;
    Host {
        core,
        _recv: recv,
        project,
        key,
        _spaces: spaces,
    }
}

/// A space of this computer's own in `mode`, its first turn over.
async fn own_space(f: &Fixtures, h: &Host, goal: &str, mode: SpaceMode) -> Space {
    f.agents.push_script(done("Built it on SQLite."));
    let s = h
        .core
        .create_space(CreateSpaceRequest {
            project: h.project.id.clone(),
            goal: goal.into(),
            name: None,
            branch: None,
            base: None,
            agent: None,
            model: None,
            start_from: None,
            effort: None,
            mode: Some(mode),
        })
        .await
        .unwrap();
    settled(f, &s.id).await
}

async fn settled(f: &Fixtures, id: &str) -> Space {
    wait_until("settled", || {
        let s = space(f, id);
        s.turns >= 1 && s.run.is_none() && s.status != SpaceStatus::Running
    })
    .await;
    space(f, id)
}

fn ok_value(o: ReplyOutcome) -> serde_json::Value {
    match o {
        ReplyOutcome::Ok { value } => value,
        err => panic!("expected ok, got {err:?}"),
    }
}

fn err_code(o: ReplyOutcome) -> String {
    match o {
        ReplyOutcome::Err { code, .. } => code,
        ok => panic!("expected a refusal, got {ok:?}"),
    }
}

/// Delivers `op` from `ORIGIN` and the cloud's yes to its claim; its id.
async fn claimed_request(f: &Fixtures, key: &DeviceKey, op: RemoteOp) -> String {
    let (id, env) = sealed(f, key, op, super::now(f));
    deliver(f, env);
    wait_until("the claim", || claimed(f, &id)).await;
    claim_result(f, &id, true);
    id
}

/// The one prompt waiting here, once it shows.
async fn the_prompt(core: &Core) -> FleetConfirm {
    wait_until("a prompt", || !core.fleet_confirms().is_empty()).await;
    core.fleet_confirms().remove(0)
}

async fn answer(core: &Core, id: &str, allow: bool) {
    core.fleet_confirm(FleetConfirmAnswer {
        id: id.to_string(),
        allow,
    })
    .await
    .unwrap();
}

fn tool_code(r: Result<impl std::fmt::Debug, SpaceToolError>) -> String {
    match r {
        Err(SpaceToolError::Unavailable(m)) => m.split(':').next().unwrap_or_default().to_string(),
        other => panic!("not refused: {other:?}"),
    }
}

fn list_op(project: Option<&str>) -> RemoteOp {
    RemoteOp::ListSpaces {
        project: project.map(str::to_string),
        cursor: None,
        limit: None,
    }
}

fn send_to(space: &str, message: &str) -> RemoteOp {
    RemoteOp::SendTo {
        space: space.into(),
        message: message.into(),
        attachments: vec![],
    }
}

// ── the gate ────────────────────────────────────────────────────────────

#[tokio::test]
async fn every_op_needs_trust_and_remote_on_even_reading() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let own = own_space(&f, &h, "Pick a store", SpaceMode::Edit).await;
    let ops = [
        list_op(None),
        RemoteOp::ReadSpace {
            space: own.id.clone(),
            messages: None,
        },
        RemoteOp::AskSpace {
            space: own.id.clone(),
            question: "Which store?".into(),
        },
        send_to(&own.id, "go"),
        RemoteOp::AnswerSpace {
            space: own.id.clone(),
            ask: "q".into(),
            answers: vec![],
        },
        RemoteOp::MergeChild {
            parent: own.id.clone(),
            child: "c".into(),
        },
    ];
    // From a device not trusted here: nothing, not even a list.
    let stranger = DeviceKey::generate().unwrap();
    for op in ops.clone() {
        let (id, env) = sealed_from(&f, STRANGER, &stranger, op);
        deliver(&f, env);
        assert_eq!(refusal(&f, &id).await, codes::UNTRUSTED_DEVICE);
        assert!(!claimed(&f, &id));
    }
    // Remote requests off: the same.
    h.core
        .fleet_set_settings(FleetSettingsRequest {
            enabled: None,
            accept_remote: Some(false),
            max_mode: None,
            name: None,
        })
        .await
        .unwrap();
    for op in ops {
        let (id, env) = sealed(&f, &h.key, op, super::now(&f));
        deliver(&f, env);
        assert_eq!(refusal(&f, &id).await, codes::REMOTE_OFF);
        assert!(!claimed(&f, &id));
    }
    assert_eq!(space(&f, &own.id).turns, own.turns, "nothing ran");
}

#[tokio::test]
async fn a_trusted_device_lists_and_reads_every_space_here() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let a = own_space(&f, &h, "Pick a store", SpaceMode::Edit).await;
    let b = own_space(&f, &h, "Write the docs", SpaceMode::Plan).await;

    let list = ok_value(run(&f, &h.key, list_op(None)).await);
    let ids: Vec<&str> = list["spaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["space"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&a.id.as_str()) && ids.contains(&b.id.as_str()));
    assert_eq!(list["note"], theodore_ports::OTHER_SPACE_NOTE);
    let none = ok_value(run(&f, &h.key, list_op(Some("elsewhere"))).await);
    assert!(none["spaces"].as_array().unwrap().is_empty());

    let read = ok_value(
        run(
            &f,
            &h.key,
            RemoteOp::ReadSpace {
                space: a.id.clone(),
                messages: Some(5),
            },
        )
        .await,
    );
    assert_eq!(read["space"]["space"], a.id.as_str());
    assert_eq!(read["goal"], "Pick a store");
    assert!(
        read["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["text"] == "Built it on SQLite."),
        "{read}"
    );
    let gone = run(
        &f,
        &h.key,
        RemoteOp::ReadSpace {
            space: "nope".into(),
            messages: None,
        },
    )
    .await;
    assert_eq!(err_code(gone), codes::UNKNOWN_SPACE);
}

#[tokio::test]
async fn ask_space_answers_from_the_space_and_leaves_it_unchanged() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let a = own_space(&f, &h, "Pick a store", SpaceMode::Edit).await;
    let before = h.core.space_history(&a).await.unwrap().len();
    f.agents.push_tagged(
        |r| {
            r.prompt
                .contains("Question asked from the user's device \"mac1\"")
        },
        done("SQLite."),
    );
    let asked = ok_value(
        run(
            &f,
            &h.key,
            RemoteOp::AskSpace {
                space: a.id.clone(),
                question: "Which store?".into(),
            },
        )
        .await,
    );
    assert_eq!(asked["answer"], "SQLite.");
    assert_eq!(asked["space"]["space"], a.id.as_str());
    let after = space(&f, &a.id);
    assert_eq!((after.turns, after.mode), (a.turns, a.mode));
    assert_eq!(h.core.space_history(&after).await.unwrap().len(), before);
    let ask = f
        .agents
        .utility_requests()
        .into_iter()
        .find(|r| r.prompt.contains("Which store?"))
        .unwrap();
    assert_eq!(ask.mode, theodore_ports::AgentMode::ReadOnly);

    // The space's timeline notes the device that asked, not a space.
    let notes: Vec<SpaceNote> = f
        .store
        .query(
            models::SPACE_NOTE,
            "pr",
            &crate::usecases::spaces::space_chat_key(&a.id).0,
        )
        .unwrap()
        .into_iter()
        .map(|r| serde_json::from_value(r.data).unwrap())
        .collect();
    assert_eq!(notes.len(), 1);
    assert_eq!(
        notes[0].ask.from,
        AskedBy::Device {
            name: "mac1".into()
        }
    );
    assert_eq!(notes[0].ask.question, "Which store?");
    assert_eq!(notes[0].ask.answer.as_deref(), Some("SQLite."));
}

#[tokio::test]
async fn send_to_keeps_the_spaces_mode_queues_while_it_runs_and_stays_under_the_cap() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let plan = own_space(&f, &h, "Look around", SpaceMode::Plan).await;
    f.agents.push_script(done("1. a"));
    let sent = ok_value(run(&f, &h.key, send_to(&plan.id, "look again")).await);
    assert!(sent["message"].is_string());
    let row = settled(&f, &plan.id).await;
    assert_eq!(
        row.mode,
        SpaceMode::Plan,
        "never changed from another device"
    );
    assert_eq!(row.turns, plan.turns + 1);

    // While it works: queued (docs/fleet.md "Sends queue").
    f.agents.hang_next_run();
    h.core
        .space_send(crate::space_children_tests::send(&plan.id, "busy"))
        .await
        .unwrap();
    wait_until("running", || space(&f, &plan.id).run.is_some()).await;
    let queued = ok_value(run(&f, &h.key, send_to(&plan.id, "now")).await);
    assert_eq!(queued["queued"], true);
    assert_eq!(queued["position"], 1);
    h.core.space_stop(&plan.id).await.unwrap();

    // A Run space is above this computer's Edit cap.
    let wide = own_space(&f, &h, "Run it", SpaceMode::Run).await;
    let above = run(&f, &h.key, send_to(&wide.id, "go")).await;
    assert_eq!(err_code(above), codes::MODE_NOT_ALLOWED);
    assert_eq!(space(&f, &wide.id).turns, wide.turns);
}

/// Protocol 10 (docs/fleet.md "Sends queue"): a phone's Send now / Remove
/// on a message waiting in any space's queue, as the host's own.
#[tokio::test]
async fn queued_message_removes_or_sends_a_waiting_message_from_another_device() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let a = own_space(&f, &h, "Fix login", SpaceMode::Edit).await;
    f.agents.hang_next_run();
    h.core
        .space_send(crate::space_children_tests::send(&a.id, "busy"))
        .await
        .unwrap();
    wait_until("running", || space(&f, &a.id).run.is_some()).await;
    let first = ok_value(run(&f, &h.key, send_to(&a.id, "first")).await);
    let second = ok_value(run(&f, &h.key, send_to(&a.id, "second")).await);
    let (first, second) = (
        first["message"].as_str().unwrap().to_string(),
        second["message"].as_str().unwrap().to_string(),
    );
    let queued_op = |message: &str, action: QueuedMessageAction| RemoteOp::QueuedMessage {
        space: a.id.clone(),
        message: message.into(),
        action,
    };

    // Remove drops it from the queue; a second Remove finds nothing.
    let ok = run(&f, &h.key, queued_op(&first, QueuedMessageAction::Cancel)).await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    let queue = h.core.queued_messages(&a.id).await.unwrap();
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0].id, second);
    let gone = run(&f, &h.key, queued_op(&first, QueuedMessageAction::Cancel)).await;
    assert_eq!(err_code(gone), codes::UNKNOWN_SPACE);

    // A held message (its start failed, say) is released by Send now:
    // while the turn runs, back in line; it runs after the turn.
    h.core.hold_queue(&a.id, "test").await;
    assert!(
        h.core.queued_messages(&a.id).await.unwrap()[0]
            .queued
            .as_ref()
            .unwrap()
            .held
    );
    let ok = run(&f, &h.key, queued_op(&second, QueuedMessageAction::Send)).await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    assert!(
        !h.core.queued_messages(&a.id).await.unwrap()[0]
            .queued
            .as_ref()
            .unwrap()
            .held
    );
    f.agents.push_script(done("second done"));
    h.core.space_stop(&a.id).await.unwrap();
    // Not `settled` alone: between the stopped turn ending and the queued
    // one starting the space is briefly idle with one turn counted.
    wait_until("busy, then second", || {
        let s = space(&f, &a.id);
        s.turns == a.turns + 2 && s.run.is_none() && s.status != SpaceStatus::Running
    })
    .await;
    assert!(h.core.queued_messages(&a.id).await.unwrap().is_empty());
}

#[tokio::test]
async fn answer_space_answers_any_spaces_question() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let a = own_space(&f, &h, "Pick a store", SpaceMode::Edit).await;
    f.agents.hang_next_run();
    h.core
        .space_send(crate::space_children_tests::send(&a.id, "and now?"))
        .await
        .unwrap();
    wait_until("running", || space(&f, &a.id).run.is_some()).await;
    let run_id = space(&f, &a.id).run.unwrap();
    let asking = tokio::spawn({
        let (core, local) = (h.core.clone(), a.id.clone());
        async move { core.space_tool_ask(&local, &run_id, which_store()).await }
    });
    wait_until("the question", || space(&f, &a.id).question.is_some()).await;
    let ask = space(&f, &a.id).question.unwrap().id;
    let bad = run(
        &f,
        &h.key,
        RemoteOp::AnswerSpace {
            space: a.id.clone(),
            ask: ask.clone(),
            answers: vec![],
        },
    )
    .await;
    assert_eq!(err_code(bad), codes::INVALID);
    let ok = run(
        &f,
        &h.key,
        RemoteOp::AnswerSpace {
            space: a.id.clone(),
            ask,
            answers: vec![vec!["SQLite".into()]],
        },
    )
    .await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    assert_eq!(asking.await.unwrap().unwrap()[0].selected, ["SQLite"]);
}

// ── Claude via the cloud ────────────────────────────────────────────────

#[tokio::test]
async fn an_mcp_send_to_waits_for_a_person_and_auto_lets_it_through() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Mcp, SpaceMode::Edit).await;
    let a = own_space(&f, &h, "Fix login", SpaceMode::Edit).await;
    let plan = own_space(&f, &h, "Look around", SpaceMode::Plan).await;

    // A Plan space's message needs nobody.
    f.agents.push_script(done("1. a"));
    let ok = run(&f, &h.key, send_to(&plan.id, "look again")).await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    assert!(h.core.fleet_confirms().is_empty());

    // An Edit space's waits: pending until a person says yes.
    let id = claimed_request(&f, &h.key, send_to(&a.id, "go on")).await;
    let p = the_prompt(&h.core).await;
    assert_eq!(p.id, id);
    assert_eq!(p.action, FleetConfirmAction::Send);
    assert_eq!(p.mode, SpaceMode::Edit);
    assert_eq!(p.local_space.as_deref(), Some(a.id.as_str()));
    assert_eq!(p.text, "go on");
    assert_eq!(reply_of(&f, &id), None);
    assert_eq!(space(&f, &a.id).turns, a.turns, "nothing ran yet");
    f.agents.push_script(done("went on"));
    answer(&h.core, &id, true).await;
    wait_until("the reply", || reply_of(&f, &id).is_some()).await;
    assert!(matches!(reply_of(&f, &id), Some(ReplyOutcome::Ok { .. })));
    let row = settled(&f, &a.id).await;
    assert_eq!((row.turns, row.mode), (a.turns + 1, SpaceMode::Edit));

    // Denied: refused, nothing runs.
    let id = claimed_request(&f, &h.key, send_to(&a.id, "again")).await;
    answer(&h.core, &the_prompt(&h.core).await.id, false).await;
    assert_eq!(refusal(&f, &id).await, codes::DENIED);

    // Auto Edit: straight through.
    h.core
        .fleet_set_auto(FleetAutoRequest {
            device_id: ORIGIN.into(),
            auto: FleetAuto::Edit,
            until_ms: None,
            host_device: None,
        })
        .await
        .unwrap();
    f.agents.push_script(done("auto"));
    let ok = run(&f, &h.key, send_to(&a.id, "once more")).await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    assert!(h.core.fleet_confirms().is_empty());
}

#[tokio::test]
async fn an_mcp_merge_waits_for_a_person_then_merges_the_child() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Mcp, SpaceMode::Edit).await;
    let parent = own_space(&f, &h, "Split the work", SpaceMode::Edit).await;
    f.git.push_checkpoint(Sha::new("child1"));
    f.agents.push_script(done("ported"));
    let child = h
        .core
        .sub_space_start(
            &parent.id,
            SpaceMode::Edit,
            LocalSpaceStart {
                goal: "Port the parser".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let child = settled(&f, &child.space).await;
    assert_eq!(child.head_sha, Sha::new("child1"));

    // Not its child: refused at the gate.
    let other = own_space(&f, &h, "Elsewhere", SpaceMode::Edit).await;
    let wrong = run(
        &f,
        &h.key,
        RemoteOp::MergeChild {
            parent: parent.id.clone(),
            child: other.id.clone(),
        },
    )
    .await;
    assert_eq!(err_code(wrong), codes::INVALID);

    let op = RemoteOp::MergeChild {
        parent: parent.id.clone(),
        child: child.id.clone(),
    };
    let id = claimed_request(&f, &h.key, op).await;
    let p = the_prompt(&h.core).await;
    assert_eq!(p.action, FleetConfirmAction::Merge);
    assert_eq!(p.mode, SpaceMode::Edit);
    assert_eq!(p.local_space.as_deref(), Some(parent.id.as_str()));
    assert!(f.git.apply_calls.lock().unwrap().is_empty(), "nothing yet");
    answer(&h.core, &id, true).await;
    wait_until("the reply", || reply_of(&f, &id).is_some()).await;
    let merged = ok_value(reply_of(&f, &id).unwrap());
    assert_eq!(merged["to"], "child1");
    assert_eq!(merged["space"]["done"], true);
    assert_eq!(f.git.apply_calls.lock().unwrap().len(), 1);
}

// ── sub-spaces of a hosted space ────────────────────────────────────────

fn goal(text: &str) -> LocalSpaceStart {
    LocalSpaceStart {
        goal: text.into(),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_hosted_mcp_space_starts_sub_spaces_with_a_persons_yes_mirrored_to_its_origin() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Mcp, SpaceMode::Edit).await;
    f.agents.push_script(done("1. split"));
    let ok = run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Plan, None, 0),
    )
    .await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    let local = local_of(&f, "rs_h");
    settled(&f, &local).await;

    // Its Edit child waits for a person here.
    let starting = tokio::spawn({
        let (core, local) = (h.core.clone(), local.clone());
        async move {
            core.sub_space_start(&local, SpaceMode::Edit, goal("Port the parser"))
                .await
        }
    });
    let p = the_prompt(&h.core).await;
    assert_eq!(p.action, FleetConfirmAction::Start);
    assert_eq!(p.mode, SpaceMode::Edit);
    assert_eq!(p.device_id, ORIGIN);
    assert_eq!(p.local_space.as_deref(), Some(local.as_str()));
    assert_eq!(p.text, "Port the parser");
    assert!(!starting.is_finished());
    f.agents.push_script(done("ported"));
    answer(&h.core, &p.id, true).await;
    let child = starting.await.unwrap().unwrap();
    let row = settled(&f, &child.space).await;
    assert_eq!(row.parent.as_ref().unwrap().space, local);
    // Owned by the hosted space, hosted like it: the same limits.
    assert!(h.core.fleet_hosts_local(&row.id).await);
    assert!(
        h.core
            .fleet_hosted_may(&row, HostedTool::RunCheck)
            .await
            .is_err()
    );

    // The origin sees it in the hosted space's tree.
    let sub = |f: &Fixtures| {
        events(f, "rs_h")
            .into_iter()
            .rev()
            .filter_map(|(_, e)| match e {
                RemoteSpaceEvent::Mirror { model, id, data }
                    if model == SUB_SPACE_MODEL && id == row.id =>
                {
                    data.and_then(|d| serde_json::from_value::<MirroredSubSpace>(d).ok())
                }
                _ => None,
            })
            .next()
    };
    wait_until("mirrored", || sub(&f).is_some()).await;
    let m = sub(&f).unwrap();
    assert_eq!((m.parent.as_str(), m.mode), ("rs_h", FleetMode::Edit));
    assert_eq!(m.title, "Port the parser");

    // Denied: refused, nothing started.
    let n = h.core.list_spaces(None).await.unwrap().len();
    let starting = tokio::spawn({
        let (core, local) = (h.core.clone(), local.clone());
        async move {
            core.sub_space_start(&local, SpaceMode::Edit, goal("More"))
                .await
        }
    });
    answer(&h.core, &the_prompt(&h.core).await.id, false).await;
    assert_eq!(tool_code(starting.await.unwrap()), "sub_spaces.denied");
    assert_eq!(h.core.list_spaces(None).await.unwrap().len(), n);

    // A message to its own child in Edit asks too.
    let sending = tokio::spawn({
        let (core, local, child) = (h.core.clone(), local.clone(), row.id.clone());
        async move {
            core.sub_space_send(&local, SpaceMode::Edit, &child, "and tests", None)
                .await
        }
    });
    let p = the_prompt(&h.core).await;
    assert_eq!(p.action, FleetConfirmAction::Send);
    answer(&h.core, &p.id, false).await;
    assert_eq!(tool_code(sending.await.unwrap()), "sub_spaces.denied");

    // A Plan child needs nobody; nor does an Edit one under auto mode.
    f.agents.push_script(done("looked"));
    let plan = LocalSpaceStart {
        mode: Some("plan".into()),
        ..goal("Look around")
    };
    h.core
        .sub_space_start(&local, SpaceMode::Edit, plan)
        .await
        .unwrap();
    h.core
        .fleet_set_auto(FleetAutoRequest {
            device_id: ORIGIN.into(),
            auto: FleetAuto::Edit,
            until_ms: None,
            host_device: None,
        })
        .await
        .unwrap();
    f.agents.push_script(done("auto"));
    h.core
        .sub_space_start(&local, SpaceMode::Edit, goal("Auto"))
        .await
        .unwrap();
    assert!(h.core.fleet_confirms().is_empty());

    // It steers this computer's own spaces too, auto mode covering the
    // Edit here: that turn runs with its limits (more: "hosted ⇄ local").
    let own = own_space(&f, &h, "Mine", SpaceMode::Edit).await;
    f.agents.push_script(done("on it"));
    h.core
        .sub_space_send(&local, SpaceMode::Edit, &own.id, "x", None)
        .await
        .unwrap();
    turns(&f, &own.id, 2).await;
    assert!(!f.agents.last_request().unwrap().user_mcp);
}

#[tokio::test]
async fn a_hosted_computers_space_starts_sub_spaces_within_max_mode() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    f.agents.push_script(done("ok"));
    run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Edit, None, 0),
    )
    .await;
    let local = local_of(&f, "rs_h");
    settled(&f, &local).await;

    // No yes needed from a computer's space…
    f.agents.push_script(vec![AgentEvent::Done {
        final_text: "child".into(),
        usage: Default::default(),
    }]);
    h.core
        .sub_space_start(&local, SpaceMode::Edit, goal("Port it"))
        .await
        .unwrap();
    assert!(h.core.fleet_confirms().is_empty());
    // …but never above this computer's cap.
    let run_child = LocalSpaceStart {
        mode: Some("run".into()),
        ..goal("Run it")
    };
    let r = h
        .core
        .sub_space_start(&local, SpaceMode::Run, run_child)
        .await;
    assert_eq!(tool_code(r), "sub_spaces.mode");
    // Nor once that computer isn't trusted here any more.
    h.core
        .fleet_trust_device(theodore_contract::FleetTrustRequest {
            device_id: ORIGIN.into(),
            trusted: false,
            public_key: None,
        })
        .await
        .unwrap();
    let r = h
        .core
        .sub_space_start(&local, SpaceMode::Edit, goal("More"))
        .await;
    assert_eq!(tool_code(r), "sub_spaces.hosted");
}

// ── archive_space / unarchive_space (protocol 8) ────────────────────────

#[tokio::test]
async fn the_origin_archives_and_unarchives_a_space_hosted_for_it() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    f.agents.push_script(done("ok"));
    run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Edit, None, 0),
    )
    .await;
    let local = local_of(&f, "rs_h");
    settled(&f, &local).await;

    // A space it doesn't host.
    let ghost = run(
        &f,
        &h.key,
        RemoteOp::ArchiveSpace {
            space: "rs_ghost".into(),
        },
    )
    .await;
    assert_eq!(err_code(ghost), codes::UNKNOWN_SPACE);

    // Archived as the UI's Archive does: the worktree removed, the row
    // archived, the branch kept; no person asked (a computer's request).
    let archived = run(
        &f,
        &h.key,
        RemoteOp::ArchiveSpace {
            space: "rs_h".into(),
        },
    )
    .await;
    assert!(matches!(archived, ReplyOutcome::Ok { .. }), "{archived:?}");
    let row = space(&f, &local);
    assert_eq!(row.status, SpaceStatus::Archived);
    assert_eq!(f.git.removed_spaces(), vec![local.clone()]);
    assert!(!row.branch.is_empty());
    assert!(h.core.fleet_confirms().is_empty());
    // Still hosted: the origin's next op finds it.
    assert!(h.core.fleet_hosts_local(&local).await);

    let back = run(
        &f,
        &h.key,
        RemoteOp::UnarchiveSpace {
            space: "rs_h".into(),
        },
    )
    .await;
    assert!(matches!(back, ReplyOutcome::Ok { .. }), "{back:?}");
    assert_eq!(space(&f, &local).status, SpaceStatus::Idle);
}

#[tokio::test]
async fn an_archived_sub_space_leaves_the_followers_tree_and_comes_back_unarchived() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    f.agents.push_script(done("ok"));
    run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Edit, None, 0),
    )
    .await;
    let local = local_of(&f, "rs_h");
    settled(&f, &local).await;
    f.agents.push_script(done("child"));
    let child = h
        .core
        .sub_space_start(&local, SpaceMode::Edit, goal("Port it"))
        .await
        .unwrap()
        .space;
    settled(&f, &child).await;

    // The latest `sub_space` mirror of the child: `Some(None)` a delete.
    let latest = || last_mirror(&f, "rs_h", SUB_SPACE_MODEL, &child);
    mirrored(&f, &h.core).await;
    assert!(latest().flatten().is_some());

    // Archived on this computer: followers forget it.
    h.core.archive_space(&child).await.unwrap();
    assert_eq!(space(&f, &child).status, SpaceStatus::Archived);
    mirrored(&f, &h.core).await;
    assert_eq!(latest(), Some(None));

    // Back: a row again, as it is now.
    h.core.unarchive_space(&child).await.unwrap();
    mirrored(&f, &h.core).await;
    let m: MirroredSubSpace = serde_json::from_value(latest().unwrap().unwrap()).unwrap();
    assert_eq!((m.parent.as_str(), m.status.as_str()), ("rs_h", "idle"));
}

/// A change of a row sent less than its interval ago is held, then sent by
/// the observer's timer alone: no other frame is needed to push it out, and
/// a delete is no different.
#[tokio::test]
async fn a_held_delete_goes_when_due_on_the_timer_alone() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    f.agents.push_script(done("ok"));
    run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Edit, None, 0),
    )
    .await;
    let local = local_of(&f, "rs_h");
    settled(&f, &local).await;
    f.agents.push_script(done("child"));
    let child = h
        .core
        .sub_space_start(&local, SpaceMode::Edit, goal("Port it"))
        .await
        .unwrap()
        .space;
    settled(&f, &child).await;
    mirrored(&f, &h.core).await;
    let latest = || last_mirror(&f, "rs_h", SUB_SPACE_MODEL, &child);

    // The interval is over, and the child changes first: that goes at once,
    // so the archive right after it has to wait.
    f.clock.advance(KEPT_EVERY_MS);
    retitle(&h.core, &child, "Ported").await;
    observed(&h.core).await;
    assert_eq!(latest().flatten().unwrap()["title"], "Ported");
    let sent_at = f.clock.now();
    h.core.archive_space(&child).await.unwrap();
    assert_eq!(observed(&h.core).await, Some(sent_at + KEPT_EVERY_MS));
    assert!(latest().flatten().is_some(), "held");
    // Not a moment early; then on its own.
    f.clock.advance(KEPT_EVERY_MS - 1);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert!(latest().flatten().is_some(), "still held");
    f.clock.advance(1);
    wait_until("the held delete", || latest() == Some(None)).await;
}

#[tokio::test]
async fn a_running_hosted_space_is_not_archived_until_stopped() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    f.agents.hang_next_run();
    run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Edit, None, 0),
    )
    .await;
    let local = local_of(&f, "rs_h");
    wait_until("running", || {
        space(&f, &local).status == SpaceStatus::Running
    })
    .await;

    let busy = run(
        &f,
        &h.key,
        RemoteOp::ArchiveSpace {
            space: "rs_h".into(),
        },
    )
    .await;
    assert_eq!(err_code(busy), codes::BUSY);
    assert!(f.git.removed_spaces().is_empty());

    // Stop, then archive: what the phone's "Stop and archive" sends.
    let stopped = run(
        &f,
        &h.key,
        RemoteOp::Stop {
            space: "rs_h".into(),
        },
    )
    .await;
    assert!(matches!(stopped, ReplyOutcome::Ok { .. }), "{stopped:?}");
    wait_until("stopped", || {
        space(&f, &local).status != SpaceStatus::Running
    })
    .await;
    let archived = run(
        &f,
        &h.key,
        RemoteOp::ArchiveSpace {
            space: "rs_h".into(),
        },
    )
    .await;
    assert!(matches!(archived, ReplyOutcome::Ok { .. }), "{archived:?}");
    assert_eq!(space(&f, &local).status, SpaceStatus::Archived);
}

#[tokio::test]
async fn claude_via_the_cloud_never_archives_and_a_stranger_is_refused() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Mcp, SpaceMode::Edit).await;
    f.agents.push_script(done("ok"));
    run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Plan, None, 0),
    )
    .await;
    let local = local_of(&f, "rs_h");
    settled(&f, &local).await;

    for op in [
        RemoteOp::ArchiveSpace {
            space: "rs_h".into(),
        },
        RemoteOp::UnarchiveSpace {
            space: "rs_h".into(),
        },
    ] {
        let denied = run(&f, &h.key, op.clone()).await;
        assert_eq!(err_code(denied), codes::DENIED, "{op:?}");
        assert!(h.core.fleet_confirms().is_empty(), "no prompt either");

        let stranger = DeviceKey::generate().unwrap();
        let (id, env) = sealed_from(&f, STRANGER, &stranger, op);
        deliver(&f, env);
        assert_eq!(refusal(&f, &id).await, codes::UNTRUSTED_DEVICE);
    }
    assert_eq!(space(&f, &local).status, SpaceStatus::Idle);
    assert!(f.git.removed_spaces().is_empty());
}

#[path = "fleet_queue_tests.rs"]
mod queue;

#[path = "fleet_files_tests.rs"]
mod files;

#[path = "space_remote_host_tests.rs"]
mod remote_host;

#[tokio::test]
async fn list_spaces_lists_top_level_spaces_paged_and_read_space_names_the_sub_spaces() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let parent = own_space(&f, &h, "Split the work", SpaceMode::Edit).await;
    f.agents.push_script(done("ported"));
    let child = h
        .core
        .sub_space_start(&parent.id, SpaceMode::Edit, goal("Port the parser"))
        .await
        .unwrap();
    settled(&f, &child.space).await;
    let other = own_space(&f, &h, "Write the docs", SpaceMode::Edit).await;

    // One row a page: every top-level space, the sub-space only counted.
    let mut rows = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..5 {
        let page = ok_value(
            run(
                &f,
                &h.key,
                RemoteOp::ListSpaces {
                    project: None,
                    cursor: cursor.clone(),
                    limit: Some(1),
                },
            )
            .await,
        );
        rows.extend(page["spaces"].as_array().unwrap().iter().cloned());
        cursor = page["next_cursor"].as_str().map(str::to_string);
        assert_eq!(page["truncated"], cursor.is_some());
        if cursor.is_none() {
            break;
        }
    }
    let ids: Vec<&str> = rows.iter().map(|r| r["space"].as_str().unwrap()).collect();
    assert_eq!(ids.len(), 2, "{ids:?}");
    assert!(ids.contains(&parent.id.as_str()) && ids.contains(&other.id.as_str()));
    let row = rows.iter().find(|r| r["space"] == parent.id).unwrap();
    assert_eq!(row["sub_spaces"]["total"], 1);
    assert!(row.get("goal").is_none() && row.get("parent").is_none());

    // The parent's read names it, under its parent.
    let read = ok_value(
        run(
            &f,
            &h.key,
            RemoteOp::ReadSpace {
                space: parent.id.clone(),
                messages: None,
            },
        )
        .await,
    );
    let tree = read["sub_spaces"].as_array().unwrap();
    assert_eq!(tree.len(), 1);
    assert_eq!(tree[0]["space"], child.space);
    assert_eq!(tree[0]["parent"]["space"], parent.id);
    // A bad cursor is refused, not read as the first page.
    let bad = run(
        &f,
        &h.key,
        RemoteOp::ListSpaces {
            project: None,
            cursor: Some("x".into()),
            limit: None,
        },
    )
    .await;
    assert_eq!(err_code(bad), codes::INVALID);
}

/// A chat of `n` message pairs, each reply `chars` long, stored as a long
/// space's would be.
fn long_chat(f: &Fixtures, space: &str, n: usize, chars: usize) {
    use theodore_ports::{NewAction, SyncActionCode};
    let pr = crate::usecases::spaces::space_chat_key(space).0;
    let actions = (0..n * 2)
        .map(|i| NewAction {
            model: models::CHAT_MESSAGE.into(),
            model_id: format!("long-{i}"),
            action: SyncActionCode::I,
            data: Some(serde_json::json!({
                "id": format!("long-{i}"),
                "pr": pr,
                "author": if i % 2 == 0 { serde_json::json!({"kind": "me"}) }
                          else { serde_json::json!({"kind": "agent", "agent": "claude"}) },
                "text": format!("{i}: {}", "word ".repeat(chars / 5)),
                "refs": [],
                "at": 2_000_000 + i as i64,
            })),
        })
        .collect();
    f.store.apply(actions).unwrap();
}

/// A space with 600 turns (1 200 messages of ~6 KB) reads as its latest
/// messages only, in a reply that stays under the value cap: the phone's
/// 15 s wait is never spent on the size of the chat.
#[tokio::test]
async fn read_space_of_a_600_turn_space_replies_with_the_latest_messages_within_the_cap() {
    use theodore_fleet_protocol::REPLY_VALUE_MAX_BYTES;
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let big = own_space(&f, &h, "A long conversation", SpaceMode::Edit).await;
    long_chat(&f, &big.id, 600, 6_000);
    let started = std::time::Instant::now();
    let read = ok_value(
        run(
            &f,
            &h.key,
            RemoteOp::ReadSpace {
                space: big.id.clone(),
                messages: Some(50),
            },
        )
        .await,
    );
    let took = started.elapsed();
    let messages = read["messages"].as_array().unwrap();
    // The reply is cut to fit (oldest messages first), never the newest.
    assert!(
        !messages.is_empty() && messages.len() <= 50,
        "{}",
        messages.len()
    );
    // The newest ones, oldest first.
    assert!(
        messages.last().unwrap()["text"]
            .as_str()
            .unwrap()
            .starts_with("1199: ")
    );
    let bytes = serde_json::to_string(&read).unwrap().len();
    assert!(bytes < REPLY_VALUE_MAX_BYTES, "{bytes} bytes");
    assert!(took < std::time::Duration::from_secs(5), "{took:?}");
}

#[tokio::test]
async fn list_spaces_names_the_fleet_id_of_a_space_hosted_here() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Edit).await;
    let own = own_space(&f, &h, "Pick a store", SpaceMode::Edit).await;
    f.agents.push_script(done("ok"));
    run(
        &f,
        &h.key,
        start_with(&h.project.id, "rs_h", FleetMode::Edit, None, 0),
    )
    .await;
    let local = local_of(&f, "rs_h");
    settled(&f, &local).await;

    let list = ok_value(run(&f, &h.key, list_op(None)).await);
    let row = |id: &str| {
        list["spaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["space"] == id)
            .cloned()
            .unwrap_or_else(|| panic!("{id} not listed: {list}"))
    };
    // Hosted for the fleet: its `rs_` id, so its follower lists it once.
    assert_eq!(row(&local)["fleet_space"], "rs_h");
    // This computer's own: no such field at all.
    assert!(row(&own.id).get("fleet_space").is_none());
}

// ── hosted ⇄ local (space_hosted_turn) ──────────────────────────────────

/// A space hosted here for `ORIGIN`, started in `mode`, its first turn
/// over; its local id.
async fn hosted_space(f: &Fixtures, h: &Host, rs: &str, mode: FleetMode) -> String {
    f.agents.push_script(done("ok"));
    let ok = run(f, &h.key, start_with(&h.project.id, rs, mode, None, 0)).await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    let local = local_of(f, rs);
    settled(f, &local).await;
    local
}

/// `id` once `n` turns ran and none runs.
async fn turns(f: &Fixtures, id: &str, n: u32) -> Space {
    wait_until("the turns", || {
        let s = space(f, id);
        s.turns >= n && s.run.is_none() && s.status != SpaceStatus::Running
    })
    .await;
    space(f, id)
}

/// The tools the latest turn of `space` was registered with.
fn last_tools(f: &Fixtures, space: &str) -> crate::testkit::ToolRegistration {
    f.tools
        .registered()
        .into_iter()
        .rev()
        .find(|r| r.space.as_deref() == Some(space))
        .unwrap()
}

/// The agent request whose prompt says `text`, once it ran.
async fn request_with(f: &Fixtures, text: &str) -> theodore_ports::AgentRequest {
    wait_until("the run", || {
        f.agents.requests().iter().any(|r| r.prompt.contains(text))
    })
    .await;
    f.agents
        .requests()
        .into_iter()
        .rev()
        .find(|r| r.prompt.contains(text))
        .unwrap()
}

async fn remote_requests(h: &Host, on: bool) {
    h.core
        .fleet_set_settings(FleetSettingsRequest {
            enabled: None,
            accept_remote: Some(on),
            max_mode: None,
            name: None,
        })
        .await
        .unwrap();
}

async fn untrust(h: &Host) {
    h.core
        .fleet_trust_device(theodore_contract::FleetTrustRequest {
            device_id: ORIGIN.into(),
            trusted: false,
            public_key: None,
        })
        .await
        .unwrap();
}

fn may(r: Result<(), SpaceToolError>) -> bool {
    r.is_ok()
}

#[tokio::test]
async fn a_local_space_messages_a_hosted_one_which_keeps_its_own_limits() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Run).await;
    let hosted = hosted_space(&f, &h, "rs_h", FleetMode::Edit).await;
    let own = own_space(&f, &h, "Mine", SpaceMode::Edit).await;
    f.agents.push_script(done("on it"));
    h.core
        .sub_space_send(&own.id, SpaceMode::Edit, &hosted, "Use SQLite", None)
        .await
        .unwrap();
    let row = turns(&f, &hosted, 2).await;
    // Told as from the sending space's agent…
    let sent = h
        .core
        .space_history(&row)
        .await
        .unwrap()
        .into_iter()
        .find(|m| m.text == "Use SQLite")
        .unwrap();
    assert_eq!(sent.from_space.unwrap().space, own.id);
    // …and run with the hosted space's own limits.
    let req = request_with(&f, "Use SQLite").await;
    assert!(!req.user_mcp);
    assert_eq!(req.mode, theodore_ports::AgentMode::Edit);
    let tools = last_tools(&f, &hosted);
    assert_eq!(tools.fleet, Some(crate::deps::FleetTools::Hosted));
    assert!(!may(h
        .core
        .fleet_hosted_may(
            &row,
            HostedTool::Ship(theodore_ports::ShipToolAction::MergeLocally)
        )
        .await));
    // The sender's own limits are its own: nothing changed for it.
    assert!(!h.core.fleet_hosts_local(&own.id).await);
    assert!(h.core.acting_for(&own.id).await.is_none());
}

#[tokio::test]
async fn a_hosted_space_messages_a_local_one_whose_turn_runs_with_the_hosted_limits() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Run).await;
    let hosted = hosted_space(&f, &h, "rs_h", FleetMode::Edit).await;
    // Run here: the hosted turn sends from Edit, so that turn runs in Edit.
    let own = own_space(&f, &h, "Mine", SpaceMode::Run).await;
    f.agents.hang_next_run();
    h.core
        .sub_space_send(&hosted, SpaceMode::Edit, &own.id, "Build it", None)
        .await
        .unwrap();
    let req = request_with(&f, "Build it").await;
    assert_eq!(
        req.mode,
        theodore_ports::AgentMode::Edit,
        "min(turn, its own)"
    );
    assert!(!req.user_mcp, "none of the user's own MCP servers");
    assert!(
        req.prompt.contains("This turn runs for a space hosted"),
        "{}",
        req.prompt
    );
    assert!(req.prompt.contains("from the agent of another space"));
    let tools = last_tools(&f, &own.id);
    assert_eq!(tools.fleet, Some(crate::deps::FleetTools::Hosted));
    assert_eq!(tools.mode, Some(SpaceMode::Edit));
    let row = space(&f, &own.id);
    assert_eq!(row.mode, SpaceMode::Run, "its stored mode is unchanged");

    // In that turn: the hosted tool limits, in the turn's mode.
    let ship = |a| HostedTool::Ship(a);
    use theodore_ports::ShipToolAction as A;
    assert!(!may(h
        .core
        .fleet_hosted_may(&row, ship(A::MergeLocally))
        .await));
    assert!(!may(h
        .core
        .fleet_hosted_may(&row, HostedTool::RunCheck)
        .await));
    assert!(may(h.core.fleet_hosted_may(&row, ship(A::OpenPr)).await));
    let child = h
        .core
        .sub_space_start(&own.id, SpaceMode::Edit, goal("x"))
        .await;
    assert_eq!(
        tool_code(child),
        "sub_spaces.hosted",
        "no sub-spaces of its own"
    );
    // It reaches only what the device does: not a space hosted for another.
    f.agents.push_script(done("elsewhere"));
    let other = own_space(&f, &h, "Elsewhere", SpaceMode::Edit).await;
    h.core
        .fleet()
        .hosting
        .insert(other.id.clone(), "dev_e".into());
    let r = h
        .core
        .sub_space_send(&own.id, SpaceMode::Edit, &other.id, "x", None)
        .await;
    assert_eq!(tool_code(r), "sub_spaces.hosted");
    h.core.space_stop(&own.id).await.unwrap();
    turns(&f, &own.id, 2).await;

    // The user's own next turn: its own limits again.
    f.agents.push_script(done("mine"));
    h.core
        .space_send(crate::space_children_tests::send(&own.id, "My turn"))
        .await
        .unwrap();
    let row = turns(&f, &own.id, 3).await;
    let req = request_with(&f, "My turn").await;
    assert!(req.user_mcp);
    assert_eq!(req.mode, theodore_ports::AgentMode::Run);
    assert!(!req.prompt.contains("This turn runs for a space hosted"));
    assert_eq!(
        last_tools(&f, &own.id).fleet,
        Some(crate::deps::FleetTools::Steer)
    );
    assert!(may(h
        .core
        .fleet_hosted_may(&row, ship(A::MergeLocally))
        .await));
    assert!(h.core.acting_for(&own.id).await.is_none());
}

#[tokio::test]
async fn an_mcp_origins_send_into_a_local_space_still_needs_a_person() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Mcp, SpaceMode::Edit).await;
    let hosted = hosted_space(&f, &h, "rs_h", FleetMode::Plan).await;
    let own = own_space(&f, &h, "Mine", SpaceMode::Edit).await;
    let sending = tokio::spawn({
        let (core, hosted, own) = (h.core.clone(), hosted.clone(), own.id.clone());
        async move {
            core.sub_space_send(&hosted, SpaceMode::Edit, &own, "Build it", None)
                .await
        }
    });
    let p = the_prompt(&h.core).await;
    assert_eq!(p.action, FleetConfirmAction::Send);
    assert_eq!(p.mode, SpaceMode::Edit);
    assert_eq!(p.space_name.as_deref(), Some("Mine"));
    answer(&h.core, &p.id, false).await;
    assert_eq!(tool_code(sending.await.unwrap()), "sub_spaces.denied");
    assert_eq!(space(&f, &own.id).turns, own.turns, "nothing ran");

    // A daemon has nobody to ask.
    h.core.set_fleet_daemon(true);
    let r = h
        .core
        .sub_space_send(&hosted, SpaceMode::Edit, &own.id, "Build it", None)
        .await;
    assert_eq!(tool_code(r), "sub_spaces.denied");
    h.core.set_fleet_daemon(false);

    // Allowed: it runs, with the hosted limits.
    let sending = tokio::spawn({
        let (core, hosted, own) = (h.core.clone(), hosted.clone(), own.id.clone());
        async move {
            core.sub_space_send(&hosted, SpaceMode::Edit, &own, "Build it", None)
                .await
        }
    });
    f.agents.push_script(done("built"));
    answer(&h.core, &the_prompt(&h.core).await.id, true).await;
    sending.await.unwrap().unwrap();
    turns(&f, &own.id, own.turns + 1).await;
    assert!(!request_with(&f, "Build it").await.user_mcp);
}

#[tokio::test]
async fn a_device_no_longer_trusted_or_remote_requests_off_keeps_them_apart() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Run).await;
    let hosted = hosted_space(&f, &h, "rs_h", FleetMode::Edit).await;
    let own = own_space(&f, &h, "Mine", SpaceMode::Edit).await;
    let turn = SpaceMode::Edit;
    let both = |h: &Host| {
        let (core, hosted, own) = (h.core.clone(), hosted.clone(), own.id.clone());
        async move {
            let to_local = core.sub_space_send(&hosted, turn, &own, "x", None).await;
            let to_hosted = core.sub_space_send(&own, turn, &hosted, "x", None).await;
            let answer = core
                .sub_space_answer(&hosted, turn, &own, "q", vec![])
                .await;
            let ask = core.sub_space_ask(&own, &hosted, "?").await;
            [
                tool_code(to_local),
                tool_code(to_hosted),
                tool_code(answer),
                tool_code(ask),
            ]
        }
    };
    remote_requests(&h, false).await;
    assert_eq!(both(&h).await, ["sub_spaces.hosted"; 4]);
    remote_requests(&h, true).await;
    untrust(&h).await;
    assert_eq!(both(&h).await, ["sub_spaces.hosted"; 4]);
    assert_eq!(space(&f, &own.id).turns, own.turns);
    assert_eq!(space(&f, &hosted).turns, 1);
}

#[tokio::test]
async fn a_queued_message_from_a_hosted_space_keeps_its_limits_when_it_runs() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Run).await;
    let hosted = hosted_space(&f, &h, "rs_h", FleetMode::Edit).await;
    let own = own_space(&f, &h, "Mine", SpaceMode::Run).await;
    let go = f.agents.pause_next_run();
    h.core
        .space_send(crate::space_children_tests::send(&own.id, "Mine first"))
        .await
        .unwrap();
    wait_until("running", || {
        space(&f, &own.id).status == SpaceStatus::Running
    })
    .await;
    h.core
        .sub_space_send(&hosted, SpaceMode::Edit, &own.id, "Then this", None)
        .await
        .unwrap();
    let queued = h.core.queued_messages(&own.id).await.unwrap();
    assert_eq!(queued.len(), 1, "waits for the running turn");
    let message = queued[0].id.clone();
    assert!(h.core.hosted_turn_of(&message).await.unwrap().is_some());

    f.agents.push_script(done("then done"));
    go.send(()).unwrap();
    let row = turns(&f, &own.id, 3).await;
    let req = request_with(&f, "Then this").await;
    assert!(!req.user_mcp);
    assert_eq!(req.mode, theodore_ports::AgentMode::Edit);
    assert_eq!(
        last_tools(&f, &own.id).fleet,
        Some(crate::deps::FleetTools::Hosted)
    );
    assert_eq!(row.mode, SpaceMode::Run);
    assert!(
        h.core.hosted_turn_of(&message).await.unwrap().is_none(),
        "the message's own record went with its turn"
    );

    // One that waits while the device stops being trusted is dropped.
    let go = f.agents.pause_next_run();
    h.core
        .space_send(crate::space_children_tests::send(&own.id, "Again mine"))
        .await
        .unwrap();
    wait_until("running", || {
        space(&f, &own.id).status == SpaceStatus::Running
    })
    .await;
    h.core
        .sub_space_send(&hosted, SpaceMode::Edit, &own.id, "And this", None)
        .await
        .unwrap();
    untrust(&h).await;
    go.send(()).unwrap();
    let row = turns(&f, &own.id, 4).await;
    let dropped = |f: &Fixtures| -> Vec<(String, String)> {
        f.store
            .query(models::CHAT_MESSAGE, "pr", &format!("space:{}", own.id))
            .unwrap()
            .into_iter()
            .filter_map(|r| serde_json::from_value::<theodore_contract::ChatMessage>(r.data).ok())
            .filter_map(|m| match m.notice {
                Some(theodore_contract::ChatNotice::RemoteDropped { from, reason }) => {
                    Some((from, reason))
                }
                _ => None,
            })
            .collect()
    };
    wait_until("dropped, a notice saying why", || !dropped(&f).is_empty()).await;
    let (from, reason) = dropped(&f).remove(0);
    assert_eq!(from, "space \"Fix it\"");
    assert!(reason.contains("isn't trusted here any more"), "{reason}");
    assert!(
        f.agents
            .requests()
            .iter()
            .all(|r| !r.prompt.contains("And this"))
    );
    assert!(h.core.queued_messages(&own.id).await.unwrap().is_empty());
    assert_eq!(row.turns, 4, "it never ran");
}

#[tokio::test]
async fn a_hosted_turn_cut_off_by_a_usage_limit_continues_with_its_limits() {
    use theodore_domain::{AgentId, AgentLimit, LimitStatus};
    use theodore_ports::Clock;
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Run).await;
    let hosted = hosted_space(&f, &h, "rs_h", FleetMode::Edit).await;
    let own = own_space(&f, &h, "Mine", SpaceMode::Run).await;
    // Another account to go on on.
    let work = h
        .core
        .add_agent_account(theodore_contract::AddAgentAccountRequest {
            agent: AgentId::Claude,
            label: "work".into(),
        })
        .await
        .unwrap()
        .account
        .id;
    f.agents
        .set_account_signed_in(AgentId::Claude, &work, Some(true));
    let resets = f.clock.now() + 3_600_000;
    f.agents.push_script(vec![
        AgentEvent::Limit {
            limit: AgentLimit {
                status: LimitStatus::Limited,
                resets_at: Some(resets),
                window: Some("five_hour".into()),
                used_pct: Some(100.0),
            },
        },
        AgentEvent::Error {
            message: "You've hit your session limit".into(),
            stderr_tail: String::new(),
        },
    ]);
    f.agents.push_script(done("finished"));
    h.core
        .sub_space_send(&hosted, SpaceMode::Edit, &own.id, "Build it", None)
        .await
        .unwrap();
    let continued = crate::usecases::space_limits::CONTINUE_TEXT;
    let cont = request_with(&f, continued).await;
    assert_eq!(cont.account.unwrap().id, work, "on the other account");
    assert!(!cont.user_mcp, "still without the user's own MCP servers");
    assert_eq!(cont.mode, theodore_ports::AgentMode::Edit);
    assert!(cont.prompt.contains("This turn runs for a space hosted"));
    let row = turns(&f, &own.id, own.turns + 2).await;
    assert_eq!(
        last_tools(&f, &own.id).fleet,
        Some(crate::deps::FleetTools::Hosted)
    );
    assert_eq!(row.mode, SpaceMode::Run);
}

#[tokio::test]
async fn a_kept_process_of_the_spaces_own_never_serves_a_hosted_turn() {
    let f = fixtures();
    let h = host(&f, DeviceKind::Desktop, SpaceMode::Run).await;
    let hosted = hosted_space(&f, &h, "rs_h", FleetMode::Edit).await;
    // Its own turn left its CLI kept (a background task).
    let live = f.agents.push_live_run(vec![
        AgentEvent::Lingering,
        AgentEvent::Done {
            final_text: "STARTED".into(),
            usage: Default::default(),
        },
    ]);
    let own = h
        .core
        .create_space(CreateSpaceRequest {
            project: h.project.id.clone(),
            goal: "Mine".into(),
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
    wait_until("kept", || h.core.has_parked(&own.id)).await;
    let before = f.agents.requests().len();

    f.agents.push_script(done("built"));
    h.core
        .sub_space_send(&hosted, SpaceMode::Edit, &own.id, "Build it", None)
        .await
        .unwrap();
    turns(&f, &own.id, 2).await;
    assert!(live.was_killed(), "the process of its own ended first");
    assert!(live.steered().is_empty(), "nothing went down its stdin");
    assert_eq!(f.agents.requests().len(), before + 1, "a new process");
    assert!(!f.agents.last_request().unwrap().user_mcp);
}
