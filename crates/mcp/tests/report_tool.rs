//! `report_problem` (docs/telemetry.md "Report from a chat"): listed for a
//! chat run only — a space turn or an AI panel question, never a skill or
//! fix run — and it files the issue and says where, or (setting off) drafts.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use rmcp::ServiceExt;
use rmcp::model::{CallToolRequestParams, CallToolResult};
use rmcp::service::RunningService;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use serde_json::{Value, json};
use theodore_domain::{AgentId, FindingId, PrId, RunId};
use theodore_mcp::{
    BackendError, CodeTools, GroupWithHunks, McpServer, NewFinding, NewPatch, NoSpaceTools,
    PrContext, REPORT_TOOL, ReportOutcome, ReportRequest, ReportScope, ReviewToolsBackend,
    RunContext, ToolSet,
};

/// Records each report with the run that made it; answers as filed, or as
/// drafted when `review` is set (the user's setting).
#[derive(Default)]
struct Drafts {
    seen: Mutex<Vec<(String, ReportRequest)>>,
    review: bool,
}

#[async_trait]
impl ReviewToolsBackend for Drafts {
    async fn get_pr_context(&self, _: &RunContext) -> Result<PrContext, BackendError> {
        Err(BackendError::NotFound("none".into()))
    }
    async fn get_group(&self, _: &RunContext, _: &str) -> Result<GroupWithHunks, BackendError> {
        Err(BackendError::NotFound("none".into()))
    }
    async fn get_base_file(&self, _: &RunContext, _: &str) -> Result<Option<String>, BackendError> {
        Ok(None)
    }
    async fn add_finding(&self, _: &RunContext, _: NewFinding) -> Result<FindingId, BackendError> {
        Ok(FindingId::new("f"))
    }
    async fn propose_patch(&self, _: &RunContext, _: NewPatch) -> Result<(), BackendError> {
        Ok(())
    }
    async fn report_problem(
        &self,
        run: &RunContext,
        req: ReportRequest,
    ) -> Result<ReportOutcome, BackendError> {
        self.seen.lock().unwrap().push((run.run_id.0.clone(), req));
        Ok(if self.review {
            ReportOutcome::Drafted { draft: "d1".into() }
        } else {
            ReportOutcome::Filed {
                number: 42,
                url: "https://github.com/acme/theodore/issues/42".into(),
                existing: false,
            }
        })
    }
}

async fn connect(url: &str, token: &str) -> RunningService<rmcp::RoleClient, ()> {
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(url.to_string()).auth_header(token),
    );
    ().serve(transport).await.expect("connect")
}

async fn lists_report(client: &RunningService<rmcp::RoleClient, ()>) -> bool {
    client
        .list_all_tools()
        .await
        .expect("list tools")
        .iter()
        .any(|t| t.name == REPORT_TOOL)
}

async fn call(client: &RunningService<rmcp::RoleClient, ()>, args: Value) -> CallToolResult {
    let req =
        CallToolRequestParams::new(REPORT_TOOL).with_arguments(args.as_object().unwrap().clone());
    client.call_tool(req).await.expect("call")
}

fn space_run() -> RunContext {
    RunContext {
        run_id: RunId::new("space:s1:m1"),
        pr: PrId::new("space:s1"),
        agent: AgentId::Claude,
        space: Some("s1".into()),
        tools: ToolSet::Space,
        code: CodeTools::Off,
        mode: Some(theodore_mcp::TurnMode::Edit),
        fleet: theodore_mcp::FleetTools::Steer,
    }
}

#[tokio::test]
async fn chats_may_draft_a_report_and_other_runs_never_see_it() {
    let drafts = Arc::new(Drafts::default());
    let handle = McpServer::start_with_spaces(drafts.clone(), Arc::new(NoSpaceTools))
        .await
        .unwrap();
    let pr = PrId::new("github:o/r#1");
    let ask = RunContext::review(RunId::new("ask:q1"), pr.clone(), AgentId::Codex);
    let skill = RunContext::review(RunId::new("3f2a"), pr, AgentId::Claude);

    for (run, listed) in [(space_run(), true), (ask, true), (skill, false)] {
        let endpoint = handle.register_run(run.clone());
        let client = connect(&endpoint.url, &endpoint.token).await;
        assert_eq!(lists_report(&client).await, listed, "{run:?}");
        if !listed {
            let refused = client
                .call_tool(
                    CallToolRequestParams::new(REPORT_TOOL)
                        .with_arguments(json!({}).as_object().unwrap().clone()),
                )
                .await;
            assert!(refused.is_err(), "a skill run can't call it: {refused:?}");
        }
        drop(client);
    }
    handle.shutdown().await;
}

#[tokio::test]
async fn the_agent_files_and_hears_the_issue_number_and_link() {
    let drafts = Arc::new(Drafts::default());
    let handle = McpServer::start_with_spaces(drafts.clone(), Arc::new(NoSpaceTools))
        .await
        .unwrap();
    let endpoint = handle.register_run(space_run());
    let client = connect(&endpoint.url, &endpoint.token).await;

    let r = call(
        &client,
        json!({ "title": "Diff pane blank", "description": "It went blank after Undo.",
                "scope": "message", "include_logs": false }),
    )
    .await;
    assert_eq!(r.is_error, Some(false), "{r:?}");
    let body: Value =
        serde_json::from_str(&r.content[0].as_text().expect("text").text).expect("json");
    assert_eq!(body["number"], 42);
    assert_eq!(body["url"], "https://github.com/acme/theodore/issues/42");
    assert_eq!(body["existing"], false);
    assert!(body.get("draft").is_none(), "{body}");
    assert!(
        body["note"].as_str().unwrap().contains("issues/42"),
        "{body}"
    );
    // Nothing asked for: the defaults are the backend's (the run's turn).
    let r = call(&client, json!({})).await;
    assert_eq!(r.is_error, Some(false), "{r:?}");

    let seen = drafts.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(
        seen[0].0, "space:s1:m1",
        "the run is the token's, not the agent's"
    );
    assert_eq!(
        seen[0].1,
        ReportRequest {
            title: Some("Diff pane blank".into()),
            description: Some("It went blank after Undo.".into()),
            scope: Some(ReportScope::Message),
            include_logs: Some(false),
        }
    );
    assert_eq!(
        seen[1].1,
        ReportRequest {
            title: None,
            description: None,
            scope: None,
            include_logs: None,
        }
    );
    drop(client);
    handle.shutdown().await;
}

#[tokio::test]
async fn with_the_setting_off_it_drafts_and_the_agent_cannot_send() {
    let drafts = Arc::new(Drafts {
        review: true,
        ..Default::default()
    });
    let handle = McpServer::start_with_spaces(drafts, Arc::new(NoSpaceTools))
        .await
        .unwrap();
    let endpoint = handle.register_run(space_run());
    let client = connect(&endpoint.url, &endpoint.token).await;
    let r = call(&client, json!({ "title": "t", "description": "d" })).await;
    let body: Value =
        serde_json::from_str(&r.content[0].as_text().expect("text").text).expect("json");
    assert_eq!(body["draft"], "d1");
    assert!(body.get("number").is_none(), "{body}");
    assert!(
        body["note"]
            .as_str()
            .unwrap()
            .contains("you cannot send it"),
        "{body}"
    );
    drop(client);
    handle.shutdown().await;
}
