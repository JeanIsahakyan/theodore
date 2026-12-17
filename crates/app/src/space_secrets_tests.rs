//! `secret_request` and the project's secrets (docs/spaces.md "Secrets")
//! against `Core` + `testkit` fakes: the value goes to the keychain fake
//! (or memory for "Use once") and into the environment, never into a row,
//! the transcript, the agent's reply or a log line.

use std::time::Duration;

use serde_json::json;
use theodore_contract::{
    AddProjectRequest, CreateSpaceRequest, Project, SecretScope, Space, SpaceAnswerItem,
    SpaceAnswerRequest, SpaceSecretAnswer, SpaceSendRequest, models,
};
use theodore_domain::Sha;
use theodore_ports::{SpaceToolError, Store};

use crate::testkit::{Fixtures, fixtures};
use crate::{AppError, Core, Receivers};

/// The project-scope names Settings lists.
async fn names_of(core: &Core, project: &str) -> Vec<String> {
    core.list_secrets(project, None)
        .await
        .unwrap()
        .into_iter()
        .filter(|e| e.scope == SecretScope::Project)
        .map(|e| e.name)
        .collect()
}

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
    assert_eq!(names_of(&core, &project.id).await, ["STRIPE_API_KEY"]);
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
    assert!(names_of(&core, &project.id).await.is_empty());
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
    core.set_secret(
        SecretScope::Project,
        &project.id,
        None,
        "B_KEY",
        "vb-secret-1",
    )
    .await
    .unwrap();
    core.set_secret(
        SecretScope::Project,
        &project.id,
        None,
        "A_KEY",
        "va-secret-1",
    )
    .await
    .unwrap();
    core.set_secret(
        SecretScope::Project,
        &project.id,
        None,
        "A_KEY",
        "va-secret-2",
    )
    .await
    .unwrap();
    assert_eq!(names_of(&core, &project.id).await, ["A_KEY", "B_KEY"]);
    use theodore_ports::Secrets;
    assert_eq!(
        f.secrets
            .get(&theodore_ports::project_secret_key(&project.id, "A_KEY"))
            .unwrap()
            .as_deref(),
        Some("va-secret-2")
    );
    assert!(
        core.set_secret(SecretScope::Project, &project.id, None, "bad name", "x")
            .await
            .is_err()
    );
    assert!(
        core.set_secret(SecretScope::Project, &project.id, None, "C_KEY", " ")
            .await
            .is_err()
    );
    core.delete_secret(SecretScope::Project, &project.id, None, "A_KEY")
        .await
        .unwrap();
    assert_eq!(names_of(&core, &project.id).await, ["B_KEY"]);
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

// ── Sent keys, masking, scopes (issue #340, second slice) ──────────────────

const OUT_VALUE: &str = "zz-only-the-mask-test-uses-this-1a2b3c";
const SENT_KEY: &str = "ghp_QwErTyUiOpAsDfGhJkLzXcVbNm0123456789";

fn history_text(history: &[theodore_contract::ChatMessage]) -> String {
    serde_json::to_string(history).unwrap()
}

#[tokio::test]
async fn a_key_in_a_sent_message_is_stored_and_replaced_before_history_and_model() {
    use theodore_ports::Secrets;
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let s = new_space(&core, &project).await;
    core.space_send(send(&s, &format!("deploy with {SENT_KEY} please")))
        .await
        .unwrap();
    wait_until(|| space(&f, &s.id).status != theodore_contract::SpaceStatus::Running).await;

    let history = core.space_history(&space(&f, &s.id)).await.unwrap();
    let all = history_text(&history);
    assert!(!all.contains(SENT_KEY), "the key reached the history");
    assert!(all.contains("deploy with $GITHUB_TOKEN please"), "{all}");
    // Not sent to the model, not in any row.
    let asked = f.agents.requests();
    assert!(asked.iter().all(|r| !r.prompt.contains(SENT_KEY)));
    assert!(asked.iter().any(|r| r.prompt.contains("$GITHUB_TOKEN")));
    for model in [models::SPACE, models::PROJECT, models::CHAT_MESSAGE] {
        for r in f.store.all(model).unwrap() {
            assert!(!r.data.to_string().contains(SENT_KEY), "{model}");
        }
    }
    // Kept in the keychain, under the project, and in the next turn's env.
    assert_eq!(
        f.secrets
            .get(&theodore_ports::project_secret_key(
                &project.id,
                "GITHUB_TOKEN"
            ))
            .unwrap()
            .as_deref(),
        Some(SENT_KEY)
    );
    let env = core.space_agent_env(&space(&f, &s.id)).await;
    assert_eq!(env_of(&env, "GITHUB_TOKEN").as_deref(), Some(SENT_KEY));
}

#[tokio::test]
async fn a_second_key_of_the_same_kind_gets_its_own_name_and_a_repeat_reuses_it() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let s = new_space(&core, &project).await;
    let other = "ghp_ZYXWVUTSRQPONMLKJIHGFEDCBA9876543210";
    let text = core
        .redact_sent_keys(&s.id, format!("a {SENT_KEY} b {other} c {SENT_KEY}"))
        .await
        .unwrap();
    assert_eq!(text, "a $GITHUB_TOKEN b $GITHUB_TOKEN_2 c $GITHUB_TOKEN");
}

#[tokio::test]
async fn text_without_a_key_is_untouched() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let s = new_space(&core, &project).await;
    let plain = "fix crates/app/src/lib.rs, commit 3f786850e387550fdab836ed7e6dc881de23001b";
    assert_eq!(
        core.redact_sent_keys(&s.id, plain.into()).await.unwrap(),
        plain
    );
    assert!(names_of(&core, &project.id).await.is_empty());
}

#[tokio::test]
async fn a_key_queued_behind_a_running_turn_is_redacted_in_the_queue() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let (s, _run) = running(&f, &core, &project).await;
    core.space_send(send(&s, &format!("then use {SENT_KEY}")))
        .await
        .unwrap();
    let queued = core.queued_messages(&s.id).await.unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].text, "then use $GITHUB_TOKEN");
    assert!(!history_text(&queued).contains(SENT_KEY));
}

#[tokio::test]
async fn a_goal_with_a_key_is_redacted_on_the_space_too() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let s = core
        .create_space(CreateSpaceRequest {
            project: project.id.clone(),
            goal: format!("call the API with {SENT_KEY}"),
            name: Some("goal-key".into()),
            branch: None,
            base: None,
            agent: None,
            model: None,
            start_from: None,
            effort: None,
            mode: None,
        })
        .await
        .unwrap();
    assert!(!s.goal.contains(SENT_KEY), "{}", s.goal);
    assert!(s.goal.contains("$GITHUB_TOKEN"));
}

#[tokio::test]
async fn send_raw_keeps_the_text_once_and_a_remote_space_refuses_it() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let s = new_space(&core, &project).await;
    let text = format!("raw {SENT_KEY}");
    core.space_send_raw(send(&s, &text)).await.unwrap();
    wait_until(|| space(&f, &s.id).status != theodore_contract::SpaceStatus::Running).await;
    let history = core.space_history(&space(&f, &s.id)).await.unwrap();
    assert!(history_text(&history).contains(SENT_KEY));
    assert!(names_of(&core, &project.id).await.is_empty());
    // Once: the same text again is redacted.
    assert_eq!(
        core.redact_sent_keys(&s.id, text).await.unwrap(),
        "raw $GITHUB_TOKEN"
    );
}

#[tokio::test]
async fn stored_values_are_masked_as_their_name_in_what_the_agent_prints() {
    use theodore_ports::AgentEvent;
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    core.set_secret(
        SecretScope::Project,
        &project.id,
        None,
        "OUT_KEY",
        OUT_VALUE,
    )
    .await
    .unwrap();
    let s = new_space(&core, &project).await;
    f.agents.push_script(vec![
        AgentEvent::ToolCall {
            id: "t1".into(),
            name: "Bash".into(),
            input: json!({"command": format!("echo {OUT_VALUE}")}),
        },
        AgentEvent::ToolResult {
            id: "t1".into(),
            ok: true,
            output: format!("{OUT_VALUE}\n"),
        },
        AgentEvent::Text {
            text: format!("The key is {OUT_VALUE}."),
        },
        AgentEvent::Done {
            final_text: format!("The key is {OUT_VALUE}."),
            usage: Default::default(),
        },
    ]);
    core.space_send(send(&s, "print it")).await.unwrap();
    wait_until(|| space(&f, &s.id).status != theodore_contract::SpaceStatus::Running).await;
    let history = core.space_history(&space(&f, &s.id)).await.unwrap();
    let all = history_text(&history);
    assert!(!all.contains(OUT_VALUE), "{all}");
    assert!(all.contains("The key is ••••$OUT_KEY."), "{all}");
    for model in [models::SPACE, models::CHAT_MESSAGE] {
        for r in f.store.all(model).unwrap() {
            assert!(!r.data.to_string().contains(OUT_VALUE), "{model}");
        }
    }
}

#[tokio::test]
async fn scopes_space_beats_project_beats_global() {
    use theodore_ports::Secrets;
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let s = new_space(&core, &project).await;
    let other = new_space(&core, &project).await;
    let set = |scope, space: Option<String>, v: &'static str| {
        let (core, project) = (core.clone(), project.id.clone());
        async move {
            core.set_secret(scope, &project, space.as_deref(), "DB_URL", v)
                .await
                .unwrap()
        }
    };
    set(SecretScope::Global, None, "global-value-1").await;
    let env_of_space = |id: &str| {
        let (core, row) = (core.clone(), space(&f, id));
        async move { env_of(&core.space_agent_env(&row).await, "DB_URL") }
    };
    assert_eq!(env_of_space(&s.id).await.as_deref(), Some("global-value-1"));
    set(SecretScope::Project, None, "project-value-1").await;
    assert_eq!(
        env_of_space(&s.id).await.as_deref(),
        Some("project-value-1")
    );
    set(SecretScope::Space, Some(s.id.clone()), "space-value-1").await;
    assert_eq!(env_of_space(&s.id).await.as_deref(), Some("space-value-1"));
    // The space's own is for that space only.
    assert_eq!(
        env_of_space(&other.id).await.as_deref(),
        Some("project-value-1")
    );

    // Settings list all three, names and scopes only.
    let mut listed = core.list_secrets(&project.id, Some(&s.id)).await.unwrap();
    listed.sort_by_key(|e| format!("{:?}", e.scope));
    assert_eq!(
        listed.iter().map(|e| e.scope).collect::<Vec<_>>(),
        [
            SecretScope::Global,
            SecretScope::Project,
            SecretScope::Space
        ]
    );
    assert!(listed.iter().all(|e| e.name == "DB_URL"));
    // Without a space, only the ones every space of the project has.
    assert_eq!(core.list_secrets(&project.id, None).await.unwrap().len(), 2);

    // Replace, then delete falls back one level at a time.
    set(SecretScope::Space, Some(s.id.clone()), "space-value-2").await;
    assert_eq!(env_of_space(&s.id).await.as_deref(), Some("space-value-2"));
    core.delete_secret(SecretScope::Space, &project.id, Some(&s.id), "DB_URL")
        .await
        .unwrap();
    assert_eq!(
        env_of_space(&s.id).await.as_deref(),
        Some("project-value-1")
    );
    core.delete_secret(SecretScope::Project, &project.id, None, "DB_URL")
        .await
        .unwrap();
    assert_eq!(env_of_space(&s.id).await.as_deref(), Some("global-value-1"));
    core.delete_secret(SecretScope::Global, &project.id, None, "DB_URL")
        .await
        .unwrap();
    assert_eq!(env_of_space(&s.id).await, None);
    assert_eq!(
        f.secrets
            .get(&theodore_ports::project_secrets_index_key(
                theodore_ports::GLOBAL_OWNER
            ))
            .unwrap(),
        None
    );
    // A space scope needs its space.
    assert!(
        core.set_secret(SecretScope::Space, &project.id, None, "X_KEY", "abcdefgh")
            .await
            .is_err()
    );
}

#[tokio::test]
async fn a_secret_request_is_already_stored_when_a_global_one_exists() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    core.set_secret(
        SecretScope::Global,
        &project.id,
        None,
        "STRIPE_API_KEY",
        VALUE,
    )
    .await
    .unwrap();
    let (s, run) = running(&f, &core, &project).await;
    let told = core
        .space_tool_secret_request(&s.id, &run, "STRIPE_API_KEY", "to call Stripe")
        .await
        .unwrap();
    assert!(told.contains("already stored"), "{told}");
    // stdin, not an argument: the pattern the agent is told.
    assert!(told.contains("printf %s \"$STRIPE_API_KEY\" |"), "{told}");
    assert!(!told.contains(VALUE));
}
