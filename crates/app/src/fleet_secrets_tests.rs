//! Secrets from another device (docs/fleet.md "Secrets"): the value is
//! sealed for the host's device key and rides a signed `answer_secret`
//! request, so the cloud relays ciphertext only; the host opens it and
//! stores it like a desktop entry. A child of `fleet_tests`, for its harness.

use std::time::Duration;

use theodore_contract::{FleetStartRequest, SpaceMode, SpaceSecretAnswer};
use theodore_fleet_protocol::{
    DeviceKey, ProjectRef, RemoteAsk, RemoteOp, RemoteQuestion, ReplyOutcome, SealedSecret,
    StartedSpace, codes, open_secret, put_ask_id, seal_secret,
};
use theodore_ports::{FleetInbound, Secrets, Store, project_secret_key};

use super::{
    ME, TARGET, asks, connect, deliver, eventually, local_of, my_key, now, refusal, requests, run,
    sealed, signed_ask, signed_reply, space, start, start_op, summary, target, trust, wait_until,
};
use crate::testkit::fixtures;

const VALUE: &str = "zz-not-a-known-prefix-9f8e7d6c5b4a";
const SPACE: &str = "rs_1";

fn assert_refused(outcome: ReplyOutcome, code: &str) {
    match outcome {
        ReplyOutcome::Err { code: c, .. } => assert_eq!(c, code),
        other => panic!("not refused: {other:?}"),
    }
}

fn secret_op(f: &crate::testkit::Fixtures, ask_id: &str, value: &str, save: bool) -> RemoteOp {
    RemoteOp::AnswerSecret {
        space: SPACE.into(),
        ask_id: ask_id.into(),
        save,
        sealed: seal_secret(&my_key(f), SPACE, ask_id, value).unwrap(),
    }
}

/// Everything this device wrote to its store (its whole sync log), as one
/// string.
fn whole_store(f: &crate::testkit::Fixtures) -> String {
    format!("{:?}", f.store.since(0, 1_000_000).unwrap())
}

#[tokio::test]
async fn a_sealed_value_from_another_device_is_stored_by_the_host() {
    let f = fixtures();
    let (core, _recv, project, origin) = target(&f).await;
    f.agents.hang_next_run();
    run(&f, &origin, start_op(&project.id, SPACE)).await;
    let local = local_of(&f, SPACE);
    wait_until("running", || space(&f, &local).run.is_some()).await;
    let run_id = space(&f, &local).run.unwrap();

    let asking = tokio::spawn({
        let (core, local, run_id) = (core.clone(), local.clone(), run_id.clone());
        async move {
            core.space_tool_secret_request(&local, &run_id, "STRIPE_API_KEY", "to call Stripe")
                .await
        }
    });
    wait_until("the ask", || asks(&f).iter().any(|a| a.space == SPACE)).await;
    let ask = asks(&f).into_iter().find(|a| a.space == SPACE).unwrap();
    // The other devices get a question with no options: the name and why.
    assert_eq!(
        ask.questions,
        vec![RemoteQuestion {
            question: "STRIPE_API_KEY: to call Stripe".into(),
            options: vec![],
            multi: false,
        }]
    );

    // A plain answer can't answer it, nor a value sealed for another
    // device, another question or another space.
    let other = DeviceKey::generate().unwrap();
    let for_other = RemoteOp::AnswerSecret {
        space: SPACE.into(),
        ask_id: ask.ask_id.clone(),
        save: true,
        sealed: seal_secret(&other.public_key(), SPACE, &ask.ask_id, VALUE).unwrap(),
    };
    assert_refused(run(&f, &origin, for_other).await, codes::INVALID);
    let (id, env) = sealed(
        &f,
        &origin,
        secret_op(&f, "another-ask", VALUE, true),
        now(&f),
    );
    deliver(&f, env);
    assert_eq!(refusal(&f, &id).await, codes::UNKNOWN_SPACE);
    let lifted = RemoteOp::AnswerSecret {
        space: SPACE.into(),
        ask_id: ask.ask_id.clone(),
        save: true,
        sealed: seal_secret(&my_key(&f), SPACE, "another-ask", VALUE).unwrap(),
    };
    assert_refused(run(&f, &origin, lifted).await, codes::INVALID);
    let malformed = RemoteOp::AnswerSecret {
        space: SPACE.into(),
        ask_id: ask.ask_id.clone(),
        save: true,
        sealed: SealedSecret {
            eph_pk: "AA==".into(),
            nonce: "AA==".into(),
            ciphertext: "AA==".into(),
        },
    };
    let (id, env) = sealed(&f, &origin, malformed, now(&f));
    deliver(&f, env);
    assert_eq!(refusal(&f, &id).await, codes::INVALID);
    // Still waiting, nothing stored.
    assert!(space(&f, &local).question.is_some());
    assert!(
        f.secrets
            .get(&project_secret_key(&project.id, "STRIPE_API_KEY"))
            .unwrap()
            .is_none()
    );

    // The right one: stored in the keychain under the project.
    let ok = run(&f, &origin, secret_op(&f, &ask.ask_id, VALUE, true)).await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    let told = asking.await.unwrap().unwrap();
    assert!(told.starts_with("stored as $STRIPE_API_KEY"), "{told}");
    assert!(!told.contains(VALUE));
    assert_eq!(
        f.secrets
            .get(&project_secret_key(&project.id, "STRIPE_API_KEY"))
            .unwrap()
            .as_deref(),
        Some(VALUE)
    );
    assert_eq!(space(&f, &local).question, None);
    // A second answer finds nothing waiting.
    let (id, env) = sealed(
        &f,
        &origin,
        secret_op(&f, &ask.ask_id, VALUE, true),
        now(&f),
    );
    deliver(&f, env);
    assert_eq!(refusal(&f, &id).await, codes::UNKNOWN_SPACE);

    // The hub and the store saw ciphertext only: no frame this device sent,
    // no row it wrote holds the value.
    let frames = serde_json::to_string(&f.fleet.sent()).unwrap();
    assert!(!frames.contains(VALUE));
    assert!(!whole_store(&f).contains(VALUE));
    core.space_stop(&local).await.unwrap();
}

#[tokio::test]
async fn use_once_stays_in_memory_and_reaches_the_environment() {
    let f = fixtures();
    let (core, _recv, project, origin) = target(&f).await;
    f.agents.hang_next_run();
    run(&f, &origin, start_op(&project.id, SPACE)).await;
    let local = local_of(&f, SPACE);
    wait_until("running", || space(&f, &local).run.is_some()).await;
    let run_id = space(&f, &local).run.unwrap();
    let asking = tokio::spawn({
        let (core, local, run_id) = (core.clone(), local.clone(), run_id.clone());
        async move {
            core.space_tool_secret_request(&local, &run_id, "DB_URL", "to connect")
                .await
        }
    });
    wait_until("the ask", || !asks(&f).is_empty()).await;
    let ask = asks(&f).remove(0);
    let ok = run(&f, &origin, secret_op(&f, &ask.ask_id, VALUE, false)).await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    assert!(
        asking
            .await
            .unwrap()
            .unwrap()
            .contains("for this space only")
    );
    assert!(
        f.secrets
            .get(&project_secret_key(&project.id, "DB_URL"))
            .unwrap()
            .is_none()
    );
    let env = core.space_agent_env(&space(&f, &local)).await;
    assert!(env.iter().any(|(k, v)| k == "DB_URL" && v == VALUE));
    core.space_stop(&local).await.unwrap();
}

/// This device as the follower: it seals for the host's pinned key, never
/// sends the plaintext, and keeps nothing.
#[tokio::test]
async fn a_follower_seals_for_the_hosts_key_and_keeps_nothing() {
    let f = fixtures();
    let (core, _recv) = start(&f);
    let host = DeviceKey::generate().unwrap();
    let app = ProjectRef {
        id: "local:app".into(),
        name: "app".into(),
    };
    connect(
        &f,
        &core,
        false,
        vec![summary(TARGET, &host, "mac1", vec![app])],
    )
    .await;
    trust(&core, TARGET).await;
    let started = core
        .fleet_start_space(FleetStartRequest {
            device_id: TARGET.into(),
            project_id: "local:app".into(),
            goal: "Port it".into(),
            mode: SpaceMode::Plan,
            agent: None,
            model: None,
            effort: None,
        })
        .await
        .unwrap();
    let start_req = requests(&f).remove(0);
    let req = start_req.open(&f.fleet.connect(0).public_key).unwrap();
    f.fleet.push(signed_reply(
        &host,
        TARGET,
        &req.req_id,
        ReplyOutcome::Ok {
            value: serde_json::to_value(StartedSpace {
                space: started.space.clone(),
                name: "port-it".into(),
                branch: "ada/port-it".into(),
            })
            .unwrap(),
        },
    ));
    f.fleet.push(FleetInbound::Message(signed_ask(
        &host,
        RemoteAsk {
            ask_id: "q9".into(),
            space: started.space.clone(),
            host_device: TARGET.into(),
            from: "mac1 · port-it".into(),
            questions: vec![RemoteQuestion {
                question: "STRIPE_API_KEY: to call Stripe".into(),
                options: vec![],
                multi: false,
            }],
        },
    )));
    eventually("the ask is here", || async {
        core.fleet_spaces()
            .await
            .unwrap()
            .iter()
            .any(|s| s.space == started.space)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let answering = tokio::spawn({
        let (core, space) = (core.clone(), started.space.clone());
        async move {
            core.answer_space_secret(SpaceSecretAnswer {
                space,
                question: "q9".into(),
                value: VALUE.into(),
                save: true,
            })
            .await
        }
    });
    let mut env = None;
    for _ in 0..400 {
        env = requests(&f)
            .into_iter()
            .find(|e| e.body.contains("answer_secret"));
        if env.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let env = env.expect("an answer_secret request");
    // The relay's whole view of it: signed JSON, no plaintext.
    assert!(!env.body.contains(VALUE));
    let sent = serde_json::to_string(&f.fleet.sent()).unwrap();
    assert!(!sent.contains(VALUE));
    let req = env.open(&f.fleet.connect(0).public_key).unwrap();
    assert_eq!(
        (req.origin_device.as_str(), req.target_device.as_str()),
        (ME, TARGET)
    );
    assert_eq!(req.target_key, host.public_key());
    let RemoteOp::AnswerSecret {
        space,
        ask_id,
        save,
        sealed,
    } = req.op
    else {
        panic!("not an answer_secret");
    };
    assert_eq!(
        (space.as_str(), ask_id.as_str(), save),
        (started.space.as_str(), "q9", true)
    );
    // Only the host's key opens it.
    assert_eq!(
        open_secret(host.seed(), &space, &ask_id, &sealed).unwrap(),
        VALUE
    );
    assert!(
        open_secret(
            DeviceKey::generate().unwrap().seed(),
            &space,
            &ask_id,
            &sealed
        )
        .is_err()
    );
    // This device stored nothing: no keychain entry, no row.
    assert!(
        f.secrets
            .get(&project_secret_key("local:app", "STRIPE_API_KEY"))
            .unwrap()
            .is_none()
    );
    assert!(!whole_store(&f).contains(VALUE));

    f.fleet.push(signed_reply(
        &host,
        TARGET,
        &req.req_id,
        ReplyOutcome::Ok {
            value: serde_json::json!({}),
        },
    ));
    answering.await.unwrap().unwrap();

    // The composer's "Store as secret instead": the same sealed path.
    let putting = tokio::spawn({
        let (core, space) = (core.clone(), started.space.clone());
        async move { core.fleet_put_secret(&space, "GITHUB_TOKEN", VALUE).await }
    });
    let mut env = None;
    for _ in 0..400 {
        env = requests(&f)
            .into_iter()
            .find(|e| e.body.contains("put_secret"));
        if env.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let env = env.expect("a put_secret request");
    assert!(!env.body.contains(VALUE));
    let put = env.open(&f.fleet.connect(0).public_key).unwrap();
    let RemoteOp::PutSecret {
        space,
        name,
        sealed,
    } = put.op
    else {
        panic!("not a put_secret");
    };
    assert_eq!(name, "GITHUB_TOKEN");
    assert_eq!(
        open_secret(host.seed(), &space, &put_ask_id(&name), &sealed).unwrap(),
        VALUE
    );
    f.fleet.push(signed_reply(
        &host,
        TARGET,
        &put.req_id,
        ReplyOutcome::Ok {
            value: serde_json::json!({}),
        },
    ));
    putting.await.unwrap().unwrap();
    assert!(!whole_store(&f).contains(VALUE));
}

/// "Store as secret instead" from another device: no card waits, the value is
/// sealed for this device and stored in the space's project keychain.
#[tokio::test]
async fn a_put_secret_lands_in_the_projects_keychain_and_only_for_this_device() {
    let f = fixtures();
    let (core, _recv, project, origin) = target(&f).await;
    f.agents.hang_next_run();
    run(&f, &origin, start_op(&project.id, SPACE)).await;
    let local = local_of(&f, SPACE);
    let put = |sealed_for: &str, name: &str, id: &str| RemoteOp::PutSecret {
        space: SPACE.into(),
        name: name.into(),
        sealed: seal_secret(sealed_for, SPACE, id, VALUE).unwrap(),
    };
    // A bad name is refused at the gate, a value for another key or another
    // variable at the opening.
    let (id, env) = sealed(
        &f,
        &origin,
        put(&my_key(&f), "not a name", &put_ask_id("not a name")),
        now(&f),
    );
    deliver(&f, env);
    assert_eq!(refusal(&f, &id).await, codes::INVALID);
    let other = DeviceKey::generate().unwrap();
    assert_refused(
        run(
            &f,
            &origin,
            put(
                &other.public_key(),
                "GITHUB_TOKEN",
                &put_ask_id("GITHUB_TOKEN"),
            ),
        )
        .await,
        codes::INVALID,
    );
    assert_refused(
        run(
            &f,
            &origin,
            put(&my_key(&f), "GITHUB_TOKEN", &put_ask_id("OTHER_NAME")),
        )
        .await,
        codes::INVALID,
    );
    assert!(
        f.secrets
            .get(&project_secret_key(&project.id, "GITHUB_TOKEN"))
            .unwrap()
            .is_none()
    );

    let ok = run(
        &f,
        &origin,
        put(&my_key(&f), "GITHUB_TOKEN", &put_ask_id("GITHUB_TOKEN")),
    )
    .await;
    assert!(matches!(ok, ReplyOutcome::Ok { .. }), "{ok:?}");
    assert_eq!(
        f.secrets
            .get(&project_secret_key(&project.id, "GITHUB_TOKEN"))
            .unwrap()
            .as_deref(),
        Some(VALUE)
    );
    assert_eq!(
        core.list_secrets(&project.id, None)
            .await
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect::<Vec<_>>(),
        ["GITHUB_TOKEN"]
    );
    assert!(
        !serde_json::to_string(&f.fleet.sent())
            .unwrap()
            .contains(VALUE)
    );
    assert!(!whole_store(&f).contains(VALUE));
    core.space_stop(&local).await.unwrap();
}

/// A phone's message with a key in it: the host stores the key as a project
/// secret and the row, the queue and the model hear `$NAME` only.
#[tokio::test]
async fn a_key_in_a_message_from_another_device_is_redacted_by_the_host() {
    let f = fixtures();
    let (core, _recv, project, origin) = target(&f).await;
    f.agents.hang_next_run();
    run(&f, &origin, start_op(&project.id, SPACE)).await;
    let local = local_of(&f, SPACE);
    wait_until("running", || space(&f, &local).run.is_some()).await;
    let key = "ghp_QwErTyUiOpAsDfGhJkLzXcVbNm0123456789";
    let sent = run(
        &f,
        &origin,
        RemoteOp::Send {
            client_id: Some("phone-1".into()),
            space: SPACE.into(),
            text: format!("use {key} for it"),
            mode: None,
            agent: None,
            model: None,
            effort: None,
            attachments: vec![],
        },
    )
    .await;
    assert!(matches!(sent, ReplyOutcome::Ok { .. }), "{sent:?}");
    assert!(!whole_store(&f).contains(key), "the key reached the store");
    assert!(whole_store(&f).contains("use $GITHUB_TOKEN for it"));
    assert_eq!(
        f.secrets
            .get(&project_secret_key(&project.id, "GITHUB_TOKEN"))
            .unwrap()
            .as_deref(),
        Some(key)
    );
    core.space_stop(&local).await.unwrap();
}
