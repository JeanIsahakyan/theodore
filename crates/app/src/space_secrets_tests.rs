//! `secret_request` and the project's secrets (docs/spaces.md "Secrets")
//! against `Core` + `testkit` fakes: the value goes to the keychain fake
//! (or memory for "Use once") and into the environment, never into a row,
//! the transcript, the agent's reply or a log line.

use std::time::Duration;

use serde_json::json;
use theodore_contract::{
    AddProjectRequest, CreateSpaceRequest, Project, Space, SpaceAnswerItem, SpaceAnswerRequest,
    SpaceSecretAnswer, SpaceSendRequest, models,
};
use theodore_domain::Sha;
use theodore_ports::{SpaceToolError, Store};

use crate::testkit::{Fixtures, fixtures};
use crate::{AppError, Core, Receivers};

async fn wait_until(mut cond: impl FnMut() -> bool) {
    // Up to 30 s of wall time, counted by the clock: sleeps stretch on a
    // loaded runner, and a condition met during the last stretch still counts.
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    if cond() {
        return;
    }
    panic!("condition not met in time");
}

async fn started(f: &Fixtures) -> (Core, Receivers, Project) {
    let (core, recv) = Core::start(f.deps());
    f.startup_refresh_done().await;
    let project = core
        .add_project(AddProjectRequest {
            repo: None,
            path: Some("/tmp/my-folder".into()),
        })
        .await
        .expect("add_project");
    wait_until(|| {
        f.store
            .get(models::PROJECT, &project.id)
            .unwrap()
            .is_some_and(|r| r.data["status"] == json!("ready"))
    })
    .await;
    f.git.set_resolve("main", Sha::new("base000"));
    (core, recv, project)
}

fn space(f: &Fixtures, id: &str) -> Space {
    serde_json::from_value(f.store.get(models::SPACE, id).unwrap().unwrap().data).unwrap()
}

/// A space with no turn yet (empty goal).
async fn new_space(core: &Core, project: &Project) -> Space {
    core.create_space(CreateSpaceRequest {
        project: project.id.clone(),
        goal: String::new(),
        name: Some("fix-login".into()),
        branch: None,
        base: None,
        agent: None,
        model: None,
        start_from: None,
        effort: None,
        mode: None,
    })
    .await
    .unwrap()
}

fn send(space: &Space, text: &str) -> SpaceSendRequest {
    SpaceSendRequest {
        client_id: None,
        space: space.id.clone(),
        text: text.into(),
        agent: None,
        model: None,
        mode: None,
        attachments: None,
        effort: None,
        mentions: None,
    }
}

const VALUE: &str = "zz-not-a-known-prefix-9f8e7d6c5b4a";

async fn running(f: &Fixtures, core: &Core, project: &Project) -> (Space, String) {
    let s = new_space(core, project).await;
    f.agents.hang_next_run();
    core.space_send(send(&s, "Long job")).await.unwrap();
    let run = space(f, &s.id).run.expect("running");
    (s, run)
}

/// The agent asks; returns the waiting card's id.
async fn request(
    f: &Fixtures,
    core: &Core,
    s: &Space,
    run: &str,
) -> (
    tokio::task::JoinHandle<Result<String, SpaceToolError>>,
    theodore_contract::SpaceQuestion,
) {
    let asking = tokio::spawn({
        let (core, id, run) = (core.clone(), s.id.clone(), run.to_string());
        async move {
            core.space_tool_secret_request(&id, &run, "STRIPE_API_KEY", "to call the Stripe API")
                .await
        }
    });
    wait_until(|| space(f, &s.id).question.is_some()).await;
    (asking, space(f, &s.id).question.unwrap())
}

fn answer(s: &Space, q: &str, value: &str, save: bool) -> SpaceSecretAnswer {
    SpaceSecretAnswer {
        space: s.id.clone(),
        question: q.into(),
        value: value.into(),
        save,
    }
}

fn env_of(env: &[(String, String)], key: &str) -> Option<String> {
    env.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
}

#[tokio::test]
async fn save_to_project_stores_in_the_keychain_and_reaches_the_environment_not_the_agent() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let (s, run) = running(&f, &core, &project).await;
    let (asking, q) = request(&f, &core, &s, &run).await;

    // The card carries the name and the reason, no value, no options to click through.
    let ask = q.secret.clone().expect("a secret card");
    assert_eq!(
        (ask.name.as_str(), ask.reason.as_str()),
        ("STRIPE_API_KEY", "to call the Stripe API")
    );

    // Another agent (or a mirror) can't answer it with options.
    let by_option = core
        .answer_space_question(SpaceAnswerRequest {
            space: s.id.clone(),
            question: q.id.clone(),
            answers: vec![SpaceAnswerItem {
                selected: vec!["Use once".into()],
                other: None,
            }],
        })
        .await;
    assert!(
        matches!(by_option, Err(AppError::Invalid(_))),
        "{by_option:?}"
    );
    // An empty value is refused, the wait goes on.
    assert!(
        core.answer_space_secret(answer(&s, &q.id, "  ", true))
            .await
            .is_err()
    );

    core.answer_space_secret(answer(&s, &q.id, VALUE, true))
        .await
        .unwrap();
    let told = asking.await.unwrap().unwrap();
    assert!(told.starts_with("stored as $STRIPE_API_KEY"), "{told}");
    assert!(!told.contains(VALUE));
    assert_eq!(space(&f, &s.id).question, None);

    // In the keychain, under the project; listed by name only.
    assert_eq!(
        core.list_project_secrets(&project.id).await.unwrap(),
        ["STRIPE_API_KEY"]
    );
    use theodore_ports::Secrets;
    assert_eq!(
        f.secrets
            .get(&theodore_ports::project_secret_key(
                &project.id,
                "STRIPE_API_KEY"
            ))
            .unwrap()
            .as_deref(),
        Some(VALUE)
    );

    // In the environment of the space's agent turns and commands.
    let env = core.space_agent_env(&space(&f, &s.id)).await;
    assert_eq!(env_of(&env, "STRIPE_API_KEY").as_deref(), Some(VALUE));

    // Nowhere else: not a row of the space, not its transcript.
    let row =
        serde_json::to_string(&f.store.get(models::SPACE, &s.id).unwrap().unwrap().data).unwrap();
    assert!(!row.contains(VALUE));
    let history = core.space_history(&space(&f, &s.id)).await.unwrap();
    assert!(!serde_json::to_string(&history).unwrap().contains(VALUE));
    for model in [models::SPACE, models::PROJECT] {
        for r in f.store.all(model).unwrap() {
            assert!(!r.data.to_string().contains(VALUE), "{model}");
        }
    }

    // A log line or a command's output that repeats it is masked, whatever its shape.
    let line = format!("curl -H 'Authorization: {VALUE}'");
    assert!(!theodore_telemetry::redact::scrub_secrets(&line).contains(VALUE));
    core.push_log(
        &s.id,
        theodore_contract::SpaceCommandKind::Run,
        format!("key is {VALUE}"),
        false,
    );
    let logs = core.space_logs(&s.id).await.unwrap();
    assert!(logs.iter().all(|l| !l.line.contains(VALUE)), "{logs:?}");

    // Asked again: it's there, no card.
    let again = core
        .space_tool_secret_request(&s.id, &run, "STRIPE_API_KEY", "again")
        .await
        .unwrap();
    assert!(again.contains("already stored"));
    assert_eq!(space(&f, &s.id).question, None);

    core.space_stop(&s.id).await.unwrap();
}

#[tokio::test]
async fn use_once_stays_in_memory_for_this_space() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let (s, run) = running(&f, &core, &project).await;
    let (asking, q) = request(&f, &core, &s, &run).await;
    core.answer_space_secret(answer(&s, &q.id, VALUE, false))
        .await
        .unwrap();
    let told = asking.await.unwrap().unwrap();
    assert!(told.contains("for this space only"), "{told}");
    assert!(
        core.list_project_secrets(&project.id)
            .await
            .unwrap()
            .is_empty()
    );
    let env = core.space_agent_env(&space(&f, &s.id)).await;
    assert_eq!(env_of(&env, "STRIPE_API_KEY").as_deref(), Some(VALUE));
    // Another space of the project doesn't get it.
    let other = new_space(&core, &project).await;
    let env = core.space_agent_env(&other).await;
    assert_eq!(env_of(&env, "STRIPE_API_KEY"), None);
    core.space_stop(&s.id).await.unwrap();
}

#[tokio::test]
async fn bad_names_and_reasons_are_refused_before_the_user_sees_anything() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let (s, run) = running(&f, &core, &project).await;
    for (name, reason) in [("stripe", "why"), ("PATH", "why"), ("OK_NAME", "  ")] {
        let r = core
            .space_tool_secret_request(&s.id, &run, name, reason)
            .await;
        assert!(matches!(r, Err(SpaceToolError::Unavailable(_))), "{name}");
    }
    assert_eq!(space(&f, &s.id).question, None);
    core.space_stop(&s.id).await.unwrap();
}

#[tokio::test]
async fn an_unanswered_request_times_out_and_stop_releases_it() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let (s, run) = running(&f, &core, &project).await;
    let err = core
        .secret_request_within(&s.id, &run, "TOKEN", "why", Duration::from_millis(50))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("best judgment"), "{err}");
    assert_eq!(space(&f, &s.id).question, None);
    let (asking, _q) = request(&f, &core, &s, &run).await;
    core.space_stop(&s.id).await.unwrap();
    assert!(asking.await.unwrap().is_err());
}

#[tokio::test]
async fn settings_list_replace_and_delete_by_name() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    core.set_project_secret(&project.id, "B_KEY", "vb-secret-1")
        .await
        .unwrap();
    core.set_project_secret(&project.id, "A_KEY", "va-secret-1")
        .await
        .unwrap();
    core.set_project_secret(&project.id, "A_KEY", "va-secret-2")
        .await
        .unwrap();
    assert_eq!(
        core.list_project_secrets(&project.id).await.unwrap(),
        ["A_KEY", "B_KEY"]
    );
    use theodore_ports::Secrets;
    assert_eq!(
        f.secrets
            .get(&theodore_ports::project_secret_key(&project.id, "A_KEY"))
            .unwrap()
            .as_deref(),
        Some("va-secret-2")
    );
    assert!(
        core.set_project_secret(&project.id, "bad name", "x")
            .await
            .is_err()
    );
    assert!(
        core.set_project_secret(&project.id, "C_KEY", " ")
            .await
            .is_err()
    );
    core.delete_project_secret(&project.id, "A_KEY")
        .await
        .unwrap();
    assert_eq!(
        core.list_project_secrets(&project.id).await.unwrap(),
        ["B_KEY"]
    );
    assert_eq!(
        f.secrets
            .get(&theodore_ports::project_secret_key(&project.id, "A_KEY"))
            .unwrap(),
        None
    );
}

#[test]
fn a_secret_request_goes_over_the_fleet_as_a_question_without_options() {
    let q = theodore_contract::SpaceQuestion {
        id: "q".into(),
        run: "r".into(),
        questions: vec![theodore_contract::SpaceQuestionItem {
            question: "STRIPE_API_KEY: why".into(),
            options: vec!["Save to project".into(), "Use once".into()],
            multi: false,
        }],
        asked_at: 0,
        secret: Some(theodore_contract::SecretAsk {
            name: "STRIPE_API_KEY".into(),
            reason: "why".into(),
        }),
    };
    let wire = crate::usecases::fleet_host::wire_items(&q);
    assert_eq!(wire.len(), 1);
    assert!(wire[0].options.is_empty());
    // `NAME: reason`, so another device can show the masked card.
    assert_eq!(wire[0].question, "STRIPE_API_KEY: why");
    let plain = theodore_contract::SpaceQuestion {
        secret: None,
        ..q.clone()
    };
    assert_eq!(crate::usecases::fleet_host::wire_items(&plain), q.questions);
}
