//! Reports from a chat (docs/telemetry.md "Report from a chat"): drafts
//! name a chat and a message (or the agent's run); the conversation is read
//! when the report window asks — against `Core` + `testkit` fakes.

use std::time::Duration;

use serde_json::json;
use theodore_contract::{
    AddProjectRequest, ChatMessage, CreateSpaceRequest, DraftReportRequest, Ephemeral, Project,
    ReportScope, Space, SpaceSendRequest, SpaceStatus, models,
};
use theodore_domain::{Author, PrId, Sha, Usage};
use theodore_ports::{AgentEvent, NewAction, Store, SyncActionCode};

use crate::testkit::{Fixtures, fixtures};
use crate::usecases::spaces::space_chat_key;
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

fn transcript(f: &Fixtures, id: &str) -> Vec<ChatMessage> {
    let mut out: Vec<ChatMessage> = f
        .store
        .query(models::CHAT_MESSAGE, "pr", &space_chat_key(id).0)
        .unwrap()
        .into_iter()
        .map(|r| serde_json::from_value(r.data).unwrap())
        .collect();
    out.sort_by_key(|m| (m.at, matches!(m.author, Author::Agent(_))));
    out
}

async fn idle(f: &Fixtures, id: &str) -> Space {
    wait_until(|| space(f, id).status != SpaceStatus::Running).await;
    space(f, id)
}

fn tool_then_done(text: &str) -> Vec<AgentEvent> {
    vec![
        AgentEvent::ToolCall {
            id: "t1".into(),
            name: "Bash".into(),
            input: json!({"command": "cargo test"}),
        },
        AgentEvent::ToolResult {
            id: "t1".into(),
            ok: true,
            output: "ok".into(),
        },
        AgentEvent::Done {
            final_text: text.into(),
            usage: Usage::default(),
        },
    ]
}

/// A space with two turns: "First" → "one", "second" → "two".
async fn two_turns(f: &Fixtures) -> (Core, Receivers, Space) {
    let (core, recv, project) = started(f).await;
    f.agents.push_script(tool_then_done("one"));
    f.git.push_checkpoint(Sha::new("turn1"));
    let s = core
        .create_space(CreateSpaceRequest {
            project: project.id.clone(),
            goal: "First".into(),
            name: None,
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
    idle(f, &s.id).await;
    f.agents.push_script(tool_then_done("two"));
    f.git.push_checkpoint(Sha::new("turn2"));
    core.space_send(SpaceSendRequest {
        client_id: None,
        space: s.id.clone(),
        text: "second".into(),
        agent: None,
        model: None,
        mode: None,
        attachments: None,
        effort: None,
        mentions: None,
    })
    .await
    .unwrap();
    let s = idle(f, &s.id).await;
    (core, recv, s)
}

fn about(chat: PrId, message: Option<String>) -> DraftReportRequest {
    DraftReportRequest {
        chat,
        message,
        title: None,
        description: Some("It ignored me".into()),
        scope: None,
        include_logs: None,
    }
}

fn row<'a>(rows: &'a [(String, String)], k: &str) -> Option<&'a str> {
    rows.iter().find(|(l, _)| l == k).map(|(_, v)| v.as_str())
}

/// A tool call's stored input and output open in its row, and never reach a
/// report: that stays one line per call.
#[tokio::test]
async fn a_report_stays_one_line_per_call_however_much_a_call_stored() {
    let f = fixtures();
    let (core, _recv, project) = started(&f).await;
    let marker = "PAYLOAD-MARKER";
    f.agents.push_script(vec![
        AgentEvent::ToolCall {
            id: "t1".into(),
            name: "Bash".into(),
            input: json!({"command": format!("cargo test\necho {marker}")}),
        },
        AgentEvent::ToolResult {
            id: "t1".into(),
            ok: true,
            output: format!("output {marker}"),
        },
        AgentEvent::Done {
            final_text: "done".into(),
            usage: Usage::default(),
        },
    ]);
    f.git.push_checkpoint(Sha::new("turn1"));
    let s = core
        .create_space(CreateSpaceRequest {
            project: project.id.clone(),
            goal: "First".into(),
            name: None,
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
    idle(&f, &s.id).await;

    let chat = transcript(&f, &s.id);
    let reply = chat.iter().find(|m| m.text == "done").unwrap();
    let run = reply.run.clone().unwrap();
    let stored = core
        .tool_payload(run, "t1".into())
        .await
        .unwrap()
        .expect("the call's payload is stored");
    assert!(
        stored.result.unwrap().output.unwrap().text.contains(marker),
        "the row has it"
    );
    assert!(
        !format!("{:?}", reply.activity).contains(marker),
        "and the synced steps don't: {:?}",
        reply.activity
    );

    let draft = core
        .draft_report(about(space_chat_key(&s.id), Some(reply.id.clone())), None)
        .await
        .unwrap();
    let context = core.report_context(&draft.id).await.unwrap().context;
    assert_eq!(context.tools.len(), 1, "{:?}", context.tools);
    assert!(
        !format!("{context:?}").contains(marker),
        "the report doesn't: {context:?}"
    );
}

#[tokio::test]
async fn report_this_on_a_reply_brings_its_turn_and_run() {
    let f = fixtures();
    let (core, mut recv, s) = two_turns(&f).await;
    let chat = transcript(&f, &s.id);
    let reply = chat.iter().find(|m| m.text == "two").unwrap();
    let asked = chat.iter().find(|m| m.text == "second").unwrap();
    let run = format!("space:{}:{}", s.id, asked.id);
    assert_eq!(
        reply.run.as_deref(),
        Some(run.as_str()),
        "the reply keeps its run"
    );

    let draft = core
        .draft_report(about(space_chat_key(&s.id), Some(reply.id.clone())), None)
        .await
        .unwrap();
    assert_eq!(draft.scope, ReportScope::Turn);
    assert!(draft.include_logs && !draft.by_agent);
    assert_eq!(draft.description, "It ignored me");
    assert!(
        draft.about.starts_with("Space turn 2 of 2"),
        "{}",
        draft.about
    );
    // The window opens on it.
    let opened = loop {
        match recv.ephemeral.try_recv() {
            Ok(Ephemeral::ReportDraft { draft }) => break draft,
            Ok(_) => continue,
            Err(e) => panic!("no report_draft event: {e:?}"),
        }
    };
    assert_eq!(opened, draft);

    let r = core.report_context(&draft.id).await.unwrap();
    assert_eq!(r.run.as_deref(), Some(run.as_str()));
    let c = r.context;
    assert_eq!(c.prompt.as_deref(), Some("second"));
    assert_eq!(c.reply.as_deref(), Some("two"));
    assert_eq!(c.tools.len(), 1, "{:?}", c.tools);
    assert!(c.tools[0].starts_with("✓ Bash"), "{:?}", c.tools);
    assert_eq!(c.error, None);
    assert_eq!(row(&c.rows, "Where"), Some("Space turn 2 of 2"));
    assert_eq!(row(&c.rows, "Status"), Some("answered"));
    assert_eq!(row(&c.rows, "Drafted by"), Some("you"));
    assert_eq!(row(&c.rows, "Run"), Some(run.as_str()));
    assert!(row(&c.rows, "Mode").unwrap().contains("(the space's now)"));
    assert!(row(&c.rows, "Agent CLI").is_some());
    // Nothing names the space, the project or its folder.
    let all = format!("{c:?}");
    assert!(!all.contains(&s.name) || s.name.is_empty(), "{all}");
    assert!(!all.contains("my-folder"), "{all}");
}

#[tokio::test]
async fn the_agents_draft_follows_its_run_to_the_reply() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    let chat = transcript(&f, &s.id);
    let asked = chat.iter().find(|m| m.text == "second").unwrap();
    let run = format!("space:{}:{}", s.id, asked.id);

    let draft = core
        .draft_report(
            DraftReportRequest {
                title: Some("  Agent ignored the instruction  ".into()),
                ..about(space_chat_key(&s.id), None)
            },
            Some(run.clone()),
        )
        .await
        .unwrap();
    assert!(draft.by_agent);
    assert_eq!(draft.title, "Agent ignored the instruction");
    let c = core.report_context(&draft.id).await.unwrap().context;
    assert_eq!(c.reply.as_deref(), Some("two"));
    assert_eq!(
        row(&c.rows, "Drafted by"),
        Some("the agent (report_problem)")
    );
}

/// A prompt-injected agent: its prefill is redacted and pings no one, and
/// calling the tool again in the same turn opens no second window.
#[tokio::test]
async fn an_agent_drafts_once_per_turn_and_quietly() {
    let f = fixtures();
    let (core, mut recv, s) = two_turns(&f).await;
    let chat = transcript(&f, &s.id);
    let asked = chat.iter().find(|m| m.text == "second").unwrap();
    let run = format!("space:{}:{}", s.id, asked.id);
    let req = DraftReportRequest {
        title: Some("leak ghp_abcdefghijklmnopqrstuvwxyz0123456789\nnow".into()),
        description: Some("cc @octocat, see #1 and sk-ant-api03-AbCdEfGhIjKlMnOpQrSt".into()),
        ..about(space_chat_key(&s.id), None)
    };
    while recv.ephemeral.try_recv().is_ok() {}

    let draft = core
        .draft_report(req.clone(), Some(run.clone()))
        .await
        .unwrap();
    assert_eq!(draft.title, "leak [redacted:github] now");
    assert_eq!(
        draft.description,
        "cc `@octocat`, see `#1` and [redacted:key]"
    );

    let again = core
        .draft_report(req.clone(), Some(run.clone()))
        .await
        .unwrap_err();
    assert!(matches!(again, AppError::Invalid(_)), "{again:?}");
    let mut windows = 0;
    while let Ok(e) = recv.ephemeral.try_recv() {
        if matches!(e, Ephemeral::ReportDraft { .. }) {
            windows += 1;
        }
    }
    assert_eq!(windows, 1, "one window for the turn");

    // You can still report it yourself, as often as you like, as typed.
    for _ in 0..2 {
        let mine = core.draft_report(req.clone(), None).await.unwrap();
        assert!(mine.description.contains("@octocat, see #1"));
    }
}

#[tokio::test]
async fn a_turn_still_running_reports_its_message_and_no_reply_yet() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    // A message whose turn hasn't answered yet.
    f.store
        .apply(vec![NewAction {
            model: models::CHAT_MESSAGE.into(),
            model_id: "m-live".into(),
            action: SyncActionCode::I,
            data: Some(json!({
                "id": "m-live", "pr": space_chat_key(&s.id).0, "author": {"kind": "me"},
                "text": "third", "refs": [], "at": 9_999_999_999_999i64,
            })),
        }])
        .unwrap();
    let run = format!("space:{}:m-live", s.id);
    let draft = core
        .draft_report(about(space_chat_key(&s.id), None), Some(run.clone()))
        .await
        .unwrap();
    let r = core.report_context(&draft.id).await.unwrap();
    assert_eq!(r.run.as_deref(), Some(run.as_str()));
    assert_eq!(r.context.prompt.as_deref(), Some("third"));
    assert_eq!(r.context.reply, None);
    assert_eq!(
        row(&r.context.rows, "Status"),
        Some("no reply yet (running)")
    );
    assert_eq!(
        row(&r.context.rows, "Where"),
        Some("Space turn 3 (running)")
    );
}

#[tokio::test]
async fn scopes_decide_how_much_of_the_conversation_goes() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    let reply = transcript(&f, &s.id)
        .into_iter()
        .find(|m| m.text == "two")
        .unwrap();
    let with = |scope| DraftReportRequest {
        scope: Some(scope),
        ..about(space_chat_key(&s.id), Some(reply.id.clone()))
    };

    let one = core
        .draft_report(with(ReportScope::Message), None)
        .await
        .unwrap();
    let c = core.report_context(&one.id).await.unwrap().context;
    assert_eq!((c.prompt, c.reply.as_deref()), (None, Some("two")));

    // A space's whole is `space`, whichever whole was asked for.
    let whole = core
        .draft_report(with(ReportScope::Review), None)
        .await
        .unwrap();
    assert_eq!(whole.scope, ReportScope::Space);
    let r = core.report_context(&whole.id).await.unwrap();
    assert_eq!((r.context.prompt, r.context.reply), (None, None));
    assert!(r.context.tools.is_empty());
    assert!(r.run.is_some(), "the latest run's logs still go");
    assert_eq!(row(&r.context.rows, "Space status"), Some("idle"));
}

#[tokio::test]
async fn an_ai_panel_reply_brings_its_question() {
    let f = fixtures();
    let (core, _recv, _project) = started(&f).await;
    let pr = PrId::new("github:acme/app#7");
    let put = |id: &str, data: serde_json::Value| {
        f.store
            .apply(vec![NewAction {
                model: models::CHAT_MESSAGE.into(),
                model_id: id.into(),
                action: SyncActionCode::I,
                data: Some(data),
            }])
            .unwrap();
    };
    put(
        "q1",
        json!({"id": "q1", "pr": pr.0, "author": {"kind": "me"}, "text": "why?", "refs": [], "at": 1000}),
    );
    put(
        "r1",
        json!({"id": "r1", "pr": pr.0, "author": {"kind": "agent", "agent": "codex"},
               "text": "", "refs": [], "at": 4000, "failed": "agent crashed: exit 1", "run": "ask:q1"}),
    );
    let draft = core
        .draft_report(about(pr.clone(), Some("r1".into())), None)
        .await
        .unwrap();
    assert_eq!(draft.about, "AI panel reply 1 of 1 · codex");
    let r = core.report_context(&draft.id).await.unwrap();
    assert_eq!(r.run.as_deref(), Some("ask:q1"));
    let c = r.context;
    assert_eq!(c.prompt.as_deref(), Some("why?"));
    assert_eq!(c.error.as_deref(), Some("agent crashed: exit 1"));
    assert_eq!(row(&c.rows, "Status"), Some("failed"));
    assert_eq!(row(&c.rows, "Mode"), Some("ask (read-only)"));
    assert_eq!(row(&c.rows, "Took"), Some("3.0 s"));
    assert_eq!(row(&c.rows, "Space status"), None);
    // A reply from before the effort was recorded: no guess from settings.
    assert_eq!(
        row(&c.rows, "Effort"),
        Some("unknown (not recorded on this reply)")
    );
    // A reply from before the model was recorded: no guess from settings.
    assert_eq!(
        row(&c.rows, "Model"),
        Some("unknown (not recorded on this reply)")
    );
}

#[tokio::test]
async fn unknown_messages_and_expired_drafts_are_refused() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    let e = core
        .draft_report(about(space_chat_key(&s.id), Some("nope".into())), None)
        .await
        .unwrap_err();
    assert!(matches!(e, AppError::NotFound(_)), "{e:?}");
    let e = core
        .draft_report(about(PrId::new("github:acme/app#9"), None), None)
        .await
        .unwrap_err();
    assert!(matches!(e, AppError::Invalid(_)), "an empty chat: {e:?}");
    let e = core.report_context("expired").await.unwrap_err();
    assert!(matches!(e, AppError::NotFound(_)), "{e:?}");
}

fn set_model(f: &Fixtures, value: serde_json::Value) {
    f.store
        .apply(vec![NewAction {
            model: models::SETTING.into(),
            model_id: "user:agents.claude.model".into(),
            action: SyncActionCode::I,
            data: Some(json!({ "key": "agents.claude.model", "scope": "user", "value": value })),
        }])
        .unwrap();
}

/// New space with a model picked in the menu: the `agents.claude.model`
/// setting is what the space pins when it's created — the reply records the
/// model the run was sent, and a later change to the setting doesn't rewrite it.
#[tokio::test]
async fn the_model_row_is_the_one_the_run_used_from_the_setting() {
    let f = fixtures();
    set_model(&f, json!("claude-haiku-5-5"));
    let (core, _recv, s) = two_turns(&f).await;
    assert_eq!(s.model.as_deref(), Some("claude-haiku-5-5"));
    assert_eq!(
        f.agents.last_request().unwrap().model.as_deref(),
        Some("claude-haiku-5-5"),
        "the run got the setting's model"
    );
    let chat = transcript(&f, &s.id);
    let first = chat.iter().find(|m| m.text == "one").unwrap();
    assert_eq!(first.model.as_deref(), Some("claude-haiku-5-5"));
    assert!(first.model_resolved);

    set_model(&f, json!("claude-opus-5-5"));
    let draft = core
        .draft_report(about(space_chat_key(&s.id), Some(first.id.clone())), None)
        .await
        .unwrap();
    let r = core.report_context(&draft.id).await.unwrap();
    assert_eq!(row(&r.context.rows, "Model"), Some("claude-haiku-5-5"));
}

fn set_effort(f: &Fixtures, value: serde_json::Value) {
    f.store
        .apply(vec![NewAction {
            model: models::SETTING.into(),
            model_id: "user:agents.claude.effort".into(),
            action: SyncActionCode::I,
            data: Some(json!({ "key": "agents.claude.effort", "scope": "user", "value": value })),
        }])
        .unwrap();
}

/// The run's request and the reply carry one effort, and the report reads
/// the reply: a report said `low` while its own log lines said `medium`.
#[tokio::test]
async fn the_effort_row_is_the_one_the_run_used_not_the_setting_now() {
    let f = fixtures();
    set_effort(&f, json!("medium"));
    let (core, _recv, s) = two_turns(&f).await;
    assert_eq!(
        f.agents.last_request().unwrap().effort.as_deref(),
        Some("medium"),
        "the run got the setting's effort"
    );
    let chat = transcript(&f, &s.id);
    let first = chat.iter().find(|m| m.text == "one").unwrap();
    assert_eq!(first.effort.as_deref(), Some("medium"));
    assert!(first.effort_resolved);

    set_effort(&f, json!("low"));
    let draft = core
        .draft_report(about(space_chat_key(&s.id), Some(first.id.clone())), None)
        .await
        .unwrap();
    let r = core.report_context(&draft.id).await.unwrap();
    assert_eq!(row(&r.context.rows, "Effort"), Some("medium"));
}

#[tokio::test]
async fn the_effort_row_says_the_cli_default_only_when_it_was() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    let chat = transcript(&f, &s.id);
    let reply = chat.iter().find(|m| m.text == "two").unwrap();
    assert_eq!(reply.effort, None);
    assert!(reply.effort_resolved);
    // Set after the run: not what it used.
    set_effort(&f, json!("low"));
    let draft = core
        .draft_report(about(space_chat_key(&s.id), Some(reply.id.clone())), None)
        .await
        .unwrap();
    let r = core.report_context(&draft.id).await.unwrap();
    assert_eq!(row(&r.context.rows, "Effort"), Some("the CLI's default"));
}

#[tokio::test]
async fn the_model_row_says_the_cli_default_only_when_it_was() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    let chat = transcript(&f, &s.id);
    let reply = chat.iter().find(|m| m.text == "two").unwrap();
    assert_eq!(reply.model, None);
    assert!(reply.model_resolved);
    // Set after the run: not what it used.
    set_model(&f, json!("claude-opus-5-5"));
    let draft = core
        .draft_report(about(space_chat_key(&s.id), Some(reply.id.clone())), None)
        .await
        .unwrap();
    let r = core.report_context(&draft.id).await.unwrap();
    assert_eq!(row(&r.context.rows, "Model"), Some("the CLI's default"));
}

// ── report_problem files the issue itself ────────────────────────────────

use std::sync::{Arc, Mutex};

use crate::{AgentReport, FiledReport, MAX_FILED_PER_DAY, REPORT_AGENT_AUTO, ReportFiler};
use theodore_contract::IssueRequest;

/// A filer that files nothing real: records what it was asked, answers
/// with a canned number or an error.
#[derive(Default)]
struct FakeFiler {
    asked: Mutex<Vec<IssueRequest>>,
    fail: Mutex<Option<String>>,
    existing: bool,
}

#[async_trait::async_trait]
impl ReportFiler for FakeFiler {
    async fn file(&self, req: IssueRequest) -> Result<FiledReport, String> {
        self.asked.lock().unwrap().push(req);
        if let Some(e) = self.fail.lock().unwrap().clone() {
            return Err(e);
        }
        Ok(FiledReport {
            number: 42,
            url: "https://github.com/acme/theodore/issues/42".into(),
            existing: self.existing,
        })
    }
}

fn agent_req(chat: PrId) -> DraftReportRequest {
    DraftReportRequest {
        title: Some("Diff pane blank".into()),
        description: Some("It went blank after Undo. cc @octocat".into()),
        ..about(chat, None)
    }
}

fn set_auto(f: &Fixtures, on: bool) {
    f.store
        .apply(vec![NewAction {
            model: models::SETTING.into(),
            model_id: format!("user:{REPORT_AGENT_AUTO}"),
            action: SyncActionCode::I,
            data: Some(json!({ "key": REPORT_AGENT_AUTO, "scope": "user", "value": on })),
        }])
        .unwrap();
}

fn count(recv: &mut Receivers) -> (usize, usize, Vec<String>) {
    let (mut windows, mut toasts, mut texts) = (0, 0, vec![]);
    while let Ok(e) = recv.ephemeral.try_recv() {
        match e {
            Ephemeral::ReportDraft { .. } => windows += 1,
            Ephemeral::ReportUpdate { text, url, .. } => {
                toasts += 1;
                texts.push(format!("{text} {url}"));
            }
            _ => {}
        }
    }
    (windows, toasts, texts)
}

#[tokio::test]
async fn the_agents_report_is_filed_at_once_with_no_window() {
    let f = fixtures();
    let (core, mut recv, s) = two_turns(&f).await;
    let filer = Arc::new(FakeFiler::default());
    core.set_report_filer(Some(filer.clone()));
    let run = format!("space:{}:m1", s.id);
    while recv.ephemeral.try_recv().is_ok() {}

    let out = core
        .report_by_agent(agent_req(space_chat_key(&s.id)), run.clone())
        .await
        .unwrap();
    let AgentReport::Filed(filed) = out else {
        panic!("expected a filed issue, got {out:?}");
    };
    assert_eq!(filed.number, 42);
    assert!(!filed.existing);

    // The window's own path: the conversation by id, that run's logs, and
    // text redacted and made quiet like the form would show it.
    let asked = filer.asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].title, "Diff pane blank");
    assert_eq!(asked[0].comment, "It went blank after Undo. cc `@octocat`");
    assert!(asked[0].with_logs);
    let ctx = asked[0].context.clone().expect("the conversation");
    assert!(core.report_draft(&ctx).is_some_and(|d| d.by_agent));

    let (windows, toasts, texts) = count(&mut recv);
    assert_eq!((windows, toasts), (0, 1), "no window, one toast");
    assert!(texts[0].contains("issues/42"), "{texts:?}");

    // One report per turn.
    let again = core
        .report_by_agent(agent_req(space_chat_key(&s.id)), run)
        .await
        .unwrap_err();
    assert!(matches!(again, AppError::Invalid(_)), "{again:?}");
    assert_eq!(filer.asked.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn an_open_issue_that_is_the_same_problem_is_said_so() {
    let f = fixtures();
    let (core, mut recv, s) = two_turns(&f).await;
    core.set_report_filer(Some(Arc::new(FakeFiler {
        existing: true,
        ..Default::default()
    })));
    while recv.ephemeral.try_recv().is_ok() {}
    let out = core
        .report_by_agent(
            agent_req(space_chat_key(&s.id)),
            format!("space:{}:m1", s.id),
        )
        .await
        .unwrap();
    assert!(matches!(
        out,
        AgentReport::Filed(FiledReport { existing: true, .. })
    ));
    let (_, _, texts) = count(&mut recv);
    assert!(
        texts[0].contains("added this to the open report #42"),
        "{texts:?}"
    );
}

#[tokio::test]
async fn a_failed_filing_files_nothing_and_says_why() {
    let f = fixtures();
    let (core, mut recv, s) = two_turns(&f).await;
    let filer = Arc::new(FakeFiler::default());
    *filer.fail.lock().unwrap() = Some("Couldn't reach GitHub.".into());
    core.set_report_filer(Some(filer));
    while recv.ephemeral.try_recv().is_ok() {}
    let e = core
        .report_by_agent(
            agent_req(space_chat_key(&s.id)),
            format!("space:{}:m1", s.id),
        )
        .await
        .unwrap_err();
    assert!(
        e.to_string()
            .contains("nothing was filed: Couldn't reach GitHub."),
        "{e}"
    );
    assert_eq!(count(&mut recv), (0, 0, vec![]), "no window, no toast");
}

#[tokio::test]
async fn a_report_needs_a_title_and_a_description_and_costs_no_turn_for_lacking_them() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    let filer = Arc::new(FakeFiler::default());
    core.set_report_filer(Some(filer.clone()));
    let run = format!("space:{}:m1", s.id);
    let bare = DraftReportRequest {
        title: None,
        ..agent_req(space_chat_key(&s.id))
    };
    let e = core.report_by_agent(bare, run.clone()).await.unwrap_err();
    assert!(matches!(e, AppError::Invalid(_)), "{e:?}");
    assert!(filer.asked.lock().unwrap().is_empty());
    // The same turn can still report, now properly.
    core.report_by_agent(agent_req(space_chat_key(&s.id)), run)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_looping_agent_hits_the_daily_limit_per_chat() {
    let f = fixtures();
    let (core, _recv, s) = two_turns(&f).await;
    let filer = Arc::new(FakeFiler::default());
    core.set_report_filer(Some(filer.clone()));
    for i in 0..MAX_FILED_PER_DAY {
        core.report_by_agent(
            agent_req(space_chat_key(&s.id)),
            format!("space:{}:turn{i}", s.id),
        )
        .await
        .unwrap();
    }
    let e = core
        .report_by_agent(
            agent_req(space_chat_key(&s.id)),
            format!("space:{}:more", s.id),
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("already filed"), "{e}");
    assert_eq!(filer.asked.lock().unwrap().len(), MAX_FILED_PER_DAY);
}

#[tokio::test]
async fn the_setting_off_or_no_tracker_brings_back_the_review_window() {
    let f = fixtures();
    let (core, mut recv, s) = two_turns(&f).await;
    // No filer (sandbox, fixtures): the window.
    while recv.ephemeral.try_recv().is_ok() {}
    let out = core
        .report_by_agent(
            agent_req(space_chat_key(&s.id)),
            format!("space:{}:a", s.id),
        )
        .await
        .unwrap();
    assert!(matches!(out, AgentReport::Drafted(_)));
    assert_eq!(count(&mut recv).0, 1);

    // A filer, but the user asked to review first.
    let filer = Arc::new(FakeFiler::default());
    core.set_report_filer(Some(filer.clone()));
    set_auto(&f, false);
    let out = core
        .report_by_agent(
            agent_req(space_chat_key(&s.id)),
            format!("space:{}:b", s.id),
        )
        .await
        .unwrap();
    assert!(matches!(out, AgentReport::Drafted(_)));
    assert_eq!(count(&mut recv).0, 1);
    assert!(filer.asked.lock().unwrap().is_empty(), "nothing was filed");
}
