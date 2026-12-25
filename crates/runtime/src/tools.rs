//! MCP `review-tools` and `space-tools` (plan §8.3): the backends over
//! `Core` (code tools included, docs/code-intel.md §7), and the per-run
//! token registry `app` uses when it spawns agents.

use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use theodore_app::{CodeEdits, CodeRoot, CodeScope, Core, RunTools};
use theodore_contract::{FileRequest, SpaceMode};
use theodore_domain::{
    AgentId, Anchor, Finding, FindingId, FindingState, Fix, FixStatus, Patch, PrId, RunId, Side,
    SkillId,
};
use theodore_mcp::{
    AppStatus, BackendError, BaseChange, CheckOutcome, CodeEditOutcome, CodeTools,
    CodeToolsBackend, FileSummary, FleetTools, GroupSummary, GroupWithHunks, LogKind, LogTail,
    McpHandle, McpServer, NewFinding, NewPatch, NewReviewComment, PrContext, ProgressStep,
    ReportOutcome, ReportRequest, ReportScope, ReviewItem, ReviewToolsBackend, RunContext,
    ShipOutcome, ShipToolAction, SpaceDiff, SpaceInfo, SpaceToolError, SpaceToolsBackend,
    TerminalTail, TheodoreVersion, ToolSet, TurnMode, UpdateStart,
};
use theodore_ports::{
    Answer, CodeHit, CodeSymbol, CodeSymbolKind, Diagnostic, LanguageStatus, McpEndpoint, Position,
    UserAnswer, UserQuestion,
};

/// Backend over the core. Created before the core exists (the core needs the
/// MCP endpoint registry), then `attach`ed once it is started.
#[derive(Default)]
pub struct CoreTools {
    core: OnceLock<Core>,
}

impl CoreTools {
    pub fn attach(&self, core: Core) {
        let _ = self.core.set(core);
    }

    fn space_core(&self) -> Result<&Core, SpaceToolError> {
        self.core
            .get()
            .ok_or_else(|| SpaceToolError::Unavailable("core not started".into()))
    }

    fn core(&self) -> Result<&Core, BackendError> {
        self.core
            .get()
            .ok_or_else(|| BackendError::Internal("core not started".into()))
    }

    async fn snapshot(&self, pr: &PrId) -> Result<theodore_app::PrSnapshot, BackendError> {
        self.core()?
            .snapshot(pr)
            .await
            .map_err(|e| BackendError::NotFound(e.to_string()))
    }
}

#[async_trait]
impl ReviewToolsBackend for CoreTools {
    async fn get_pr_context(&self, run: &RunContext) -> Result<PrContext, BackendError> {
        let s = self.snapshot(&run.pr).await?;
        Ok(PrContext {
            title: s.detail.summary.title.clone(),
            body: s.detail.body.clone(),
            commits: s.detail.commits.clone(),
            files: s
                .revision
                .files
                .iter()
                .map(|f| FileSummary {
                    path: f.path.clone(),
                    status: f.status,
                    additions: f.additions,
                    deletions: f.deletions,
                })
                .collect(),
            groups: s
                .grouping
                .iter()
                .flat_map(|g| g.groups.iter())
                .map(|g| GroupSummary {
                    id: g.id.0.clone(),
                    title: g.title.clone(),
                    why: g.why.clone(),
                    hunk_count: g.hunks.len(),
                })
                .collect(),
        })
    }

    async fn get_group(
        &self,
        run: &RunContext,
        group_id: &str,
    ) -> Result<GroupWithHunks, BackendError> {
        let s = self.snapshot(&run.pr).await?;
        let group = s
            .grouping
            .as_ref()
            .and_then(|g| g.groups.iter().find(|g| g.id.0 == group_id))
            .cloned()
            .ok_or_else(|| BackendError::NotFound(format!("group {group_id}")))?;
        let hunks = group
            .hunks
            .iter()
            .filter_map(|id| s.revision.hunks().find(|h| &h.id == id).cloned())
            .collect();
        Ok(GroupWithHunks { group, hunks })
    }

    async fn get_base_file(
        &self,
        run: &RunContext,
        path: &str,
    ) -> Result<Option<String>, BackendError> {
        let core = self.core()?;
        let s = self.snapshot(&run.pr).await?;
        core.get_file(FileRequest {
            pr: run.pr.clone(),
            rev: s.revision.base.clone(),
            path: path.into(),
        })
        .await
        .map_err(|e| BackendError::Internal(e.to_string()))
    }

    async fn add_finding(
        &self,
        run: &RunContext,
        f: NewFinding,
    ) -> Result<FindingId, BackendError> {
        let core = self.core()?;
        let s = self.snapshot(&run.pr).await?;
        let finding = Finding {
            id: FindingId(uuid::Uuid::new_v4().to_string()),
            pr: run.pr.clone(),
            skill: SkillId(run.run_id.0.clone()),
            agents: vec![run.agent],
            anchor: Anchor {
                rev: s.revision.head.clone(),
                path: f.file,
                side: Side::New,
                line: f.line,
                start_line: None,
                start_side: None,
            },
            severity: f.severity,
            title: f.title,
            body: f.body,
            state: FindingState::Open,
            fix: None,
            outdated: false,
        };
        core.add_finding(run.pr.clone(), finding)
            .await
            .map_err(|e| BackendError::Invalid(e.to_string()))
    }

    async fn propose_patch(&self, run: &RunContext, p: NewPatch) -> Result<(), BackendError> {
        let core = self.core()?;
        core.attach_fix(
            &run.pr,
            &p.finding_id,
            Fix {
                status: FixStatus::Ready,
                patch: Some(Patch {
                    path: p.file,
                    before: p.before,
                    after: p.after,
                    note: p.note,
                    by: run.agent,
                }),
                commit: None,
            },
        )
        .await
        .map_err(|e| BackendError::Invalid(e.to_string()))
    }

    async fn report_problem(
        &self,
        run: &RunContext,
        req: ReportRequest,
    ) -> Result<ReportOutcome, BackendError> {
        // The server lists it only for chats; said again here.
        if !run.is_chat() {
            return Err(BackendError::Invalid(
                "report_problem is for chats with the user".into(),
            ));
        }
        let scope = req.scope.map(|s| match s {
            ReportScope::Message => theodore_contract::ReportScope::Message,
            ReportScope::Turn => theodore_contract::ReportScope::Turn,
            ReportScope::Space => theodore_contract::ReportScope::Space,
            ReportScope::Review => theodore_contract::ReportScope::Review,
        });
        let outcome = self
            .core()?
            .report_by_agent(
                theodore_contract::DraftReportRequest {
                    chat: run.pr.clone(),
                    message: None,
                    title: req.title,
                    description: req.description,
                    scope,
                    include_logs: req.include_logs,
                },
                run.run_id.0.clone(),
            )
            .await
            .map_err(|e| BackendError::Invalid(e.to_string()))?;
        Ok(match outcome {
            theodore_app::AgentReport::Drafted(d) => ReportOutcome::Drafted { draft: d.id },
            theodore_app::AgentReport::Filed(f) => ReportOutcome::Filed {
                number: f.number,
                url: f.url,
                existing: f.existing,
            },
        })
    }
}

/// The space tools over the core: the space is the one the run's token
/// was registered for (`theodore_mcp::RunContext::space`).
#[async_trait]
impl SpaceToolsBackend for CoreTools {
    async fn run_check(&self, space: &str, run_id: &RunId) -> Result<CheckOutcome, SpaceToolError> {
        self.space_core()?.space_tool_check(space, &run_id.0).await
    }

    async fn start_app(&self, space: &str) -> Result<AppStatus, SpaceToolError> {
        self.space_core()?.space_tool_start(space).await
    }

    async fn stop_app(&self, space: &str) -> Result<AppStatus, SpaceToolError> {
        self.space_core()?.space_tool_stop(space).await
    }

    async fn app_status(&self, space: &str) -> Result<AppStatus, SpaceToolError> {
        self.space_core()?.space_tool_status(space).await
    }

    async fn read_logs(
        &self,
        space: &str,
        kind: LogKind,
        tail: usize,
    ) -> Result<LogTail, SpaceToolError> {
        self.space_core()?.space_tool_logs(space, kind, tail).await
    }

    async fn read_terminal(
        &self,
        space: &str,
        terminal: Option<&str>,
        lines: usize,
    ) -> Result<TerminalTail, SpaceToolError> {
        self.space_core()?
            .space_tool_read_terminal(space, terminal, lines)
            .await
    }

    async fn space_info(&self, space: &str) -> Result<SpaceInfo, SpaceToolError> {
        self.space_core()?.space_tool_info(space).await
    }

    async fn ship(
        &self,
        space: &str,
        run_id: &RunId,
        action: ShipToolAction,
        title: Option<String>,
        base: Option<String>,
        body: Option<String>,
    ) -> Result<ShipOutcome, SpaceToolError> {
        self.space_core()?
            .space_tool_ship(space, &run_id.0, action, title, base, body)
            .await
    }

    async fn space_diff(
        &self,
        space: &str,
        file: Option<&str>,
    ) -> Result<SpaceDiff, SpaceToolError> {
        self.space_core()?.space_tool_diff(space, file).await
    }

    async fn review_comments(
        &self,
        space: &str,
        file: Option<&str>,
    ) -> Result<Vec<ReviewItem>, SpaceToolError> {
        self.space_core()?.space_tool_comments(space, file).await
    }

    async fn add_review_comment(
        &self,
        space: &str,
        agent: AgentId,
        comment: NewReviewComment,
    ) -> Result<FindingId, SpaceToolError> {
        self.space_core()?
            .space_tool_comment(space, agent, comment)
            .await
    }

    async fn set_base(
        &self,
        space: &str,
        run_id: &RunId,
        branch: &str,
    ) -> Result<BaseChange, SpaceToolError> {
        self.space_core()?
            .space_tool_set_base(space, &run_id.0, branch)
            .await
    }

    async fn update_progress(
        &self,
        space: &str,
        run_id: &RunId,
        steps: Vec<ProgressStep>,
        note: Option<String>,
    ) -> Result<(), SpaceToolError> {
        self.space_core()?
            .space_tool_progress(space, &run_id.0, steps, note)
            .await
    }

    async fn ask_user(
        &self,
        space: &str,
        run_id: &RunId,
        questions: Vec<UserQuestion>,
    ) -> Result<Vec<UserAnswer>, SpaceToolError> {
        self.space_core()?
            .space_tool_ask(space, &run_id.0, questions)
            .await
    }

    async fn secret_request(
        &self,
        space: &str,
        run_id: &RunId,
        name: &str,
        reason: &str,
    ) -> Result<String, SpaceToolError> {
        self.space_core()?
            .space_tool_secret_request(space, &run_id.0, name, reason)
            .await
    }

    async fn theodore_version(&self, space: &str) -> Result<TheodoreVersion, SpaceToolError> {
        self.space_core()?.space_tool_theodore_version(space).await
    }

    async fn theodore_update(
        &self,
        space: &str,
        run_id: &RunId,
    ) -> Result<UpdateStart, SpaceToolError> {
        self.space_core()?
            .space_tool_theodore_update(space, &run_id.0)
            .await
    }

    fn fleet_available(&self) -> bool {
        self.core.get().is_some_and(|c| c.fleet_tools_available())
    }

    async fn fleet_devices(
        &self,
        _space: &str,
    ) -> Result<Vec<theodore_ports::FleetToolDevice>, SpaceToolError> {
        self.space_core()?.fleet_tool_devices().await
    }

    async fn fleet_start_space(
        &self,
        space: &str,
        turn: TurnMode,
        device: &str,
        project: &str,
        goal: &str,
        mode: &str,
    ) -> Result<theodore_ports::FleetToolSpace, SpaceToolError> {
        self.space_core()?
            .fleet_tool_start(space, space_mode(turn), device, project, goal, mode)
            .await
    }

    async fn fleet_send(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        text: &str,
    ) -> Result<theodore_ports::FleetToolSpace, SpaceToolError> {
        self.space_core()?
            .fleet_tool_send(space, space_mode(turn), target, text)
            .await
    }

    async fn fleet_wait(
        &self,
        space: &str,
        targets: &[String],
        timeout_ms: u64,
    ) -> Result<theodore_ports::FleetToolWait, SpaceToolError> {
        self.space_core()?
            .fleet_tool_wait(space, targets, timeout_ms)
            .await
    }

    async fn fleet_read(
        &self,
        space: &str,
        target: &str,
        since: u64,
    ) -> Result<theodore_ports::FleetToolRead, SpaceToolError> {
        self.space_core()?
            .fleet_tool_read(space, target, since)
            .await
    }

    async fn fleet_stop(
        &self,
        space: &str,
        target: &str,
    ) -> Result<theodore_ports::FleetToolSpace, SpaceToolError> {
        self.space_core()?.fleet_tool_stop(space, target).await
    }

    async fn sub_spaces_enabled(&self) -> bool {
        match self.core.get() {
            Some(c) => c.sub_spaces_enabled().await,
            None => false,
        }
    }

    async fn local_list(
        &self,
        space: &str,
        project: Option<&str>,
        include_done: bool,
    ) -> Result<theodore_ports::LocalSpaceList, SpaceToolError> {
        self.space_core()?
            .sub_space_list(space, project, include_done)
            .await
    }

    async fn local_read(
        &self,
        space: &str,
        target: &str,
        messages: usize,
    ) -> Result<theodore_ports::LocalSpaceRead, SpaceToolError> {
        self.space_core()?
            .sub_space_read(space, target, messages)
            .await
    }

    async fn local_ask(
        &self,
        space: &str,
        target: &str,
        question: &str,
    ) -> Result<theodore_ports::LocalSpaceAsk, SpaceToolError> {
        self.space_core()?
            .sub_space_ask(space, target, question)
            .await
    }

    async fn local_start(
        &self,
        space: &str,
        turn: TurnMode,
        req: theodore_ports::LocalSpaceStart,
    ) -> Result<theodore_ports::LocalSpaceItem, SpaceToolError> {
        self.space_core()?
            .sub_space_start(space, space_mode(turn), req)
            .await
    }

    async fn local_send(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        message: &str,
        mode: Option<&str>,
        urgent: bool,
    ) -> Result<theodore_ports::LocalSpaceItem, SpaceToolError> {
        self.space_core()?
            .sub_space_send_urgent(space, space_mode(turn), target, message, mode, urgent)
            .await
    }

    async fn local_wait(
        &self,
        space: &str,
        targets: &[String],
        timeout_ms: u64,
    ) -> Result<theodore_ports::LocalSpaceWait, SpaceToolError> {
        self.space_core()?
            .sub_space_wait(space, targets, timeout_ms)
            .await
    }

    async fn local_stop(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
    ) -> Result<theodore_ports::LocalSpaceItem, SpaceToolError> {
        self.space_core()?
            .sub_space_stop(space, space_mode(turn), target)
            .await
    }

    async fn local_answer(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        ask: &str,
        answers: Vec<theodore_ports::LocalAnswer>,
    ) -> Result<theodore_ports::LocalSpaceItem, SpaceToolError> {
        self.space_core()?
            .sub_space_answer(space, space_mode(turn), target, ask, answers)
            .await
    }

    async fn local_merge(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
    ) -> Result<theodore_ports::LocalSpaceMerge, SpaceToolError> {
        self.space_core()?
            .sub_space_merge(space, space_mode(turn), target)
            .await
    }

    async fn local_archive(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        force: bool,
    ) -> Result<theodore_ports::LocalSpaceItem, SpaceToolError> {
        self.space_core()?
            .sub_space_archive(space, space_mode(turn), target, force)
            .await
    }

    async fn local_unarchive(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
    ) -> Result<theodore_ports::LocalSpaceItem, SpaceToolError> {
        self.space_core()?
            .sub_space_unarchive(space, space_mode(turn), target)
            .await
    }
}

/// The worktree a run's code tools work on: its space's on a space turn,
/// its PR's otherwise.
fn code_scope(run: &RunContext) -> CodeScope {
    match (run.tools, &run.space) {
        (ToolSet::Space, Some(space)) => CodeScope::Space(space.clone()),
        _ => CodeScope::Pr(run.pr.clone()),
    }
}

fn code_error(e: theodore_app::AppError) -> BackendError {
    match e {
        theodore_app::AppError::NotFound(m) => BackendError::NotFound(m),
        theodore_app::AppError::Invalid(m) => BackendError::Invalid(m),
        other => BackendError::Internal(other.to_string()),
    }
}

fn edited(r: Result<CodeEdits, theodore_app::AppError>) -> Result<CodeEditOutcome, BackendError> {
    r.map(|e| CodeEditOutcome {
        files: e.files,
        edits: e.edits,
    })
    .map_err(code_error)
}

/// Refused here too, before `app` checks the space's mode again.
fn may_edit(run: &RunContext) -> Result<(), BackendError> {
    if run.code_edits() {
        Ok(())
    } else {
        Err(BackendError::Invalid(
            "code edits are off for this run".into(),
        ))
    }
}

#[async_trait]
impl CodeToolsBackend for CoreTools {
    async fn find_symbol(
        &self,
        run: &RunContext,
        name: &str,
        kind: Option<CodeSymbolKind>,
    ) -> Result<Answer<CodeSymbol>, BackendError> {
        self.core()?
            .code_find_symbol(&code_scope(run), name, kind)
            .await
            .map_err(code_error)
    }

    async fn get_symbol(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
    ) -> Result<(CodeSymbol, String), BackendError> {
        self.core()?
            .code_get_symbol(&code_scope(run), path, name)
            .await
            .map_err(code_error)
    }

    async fn references(
        &self,
        run: &RunContext,
        path: &str,
        at: Position,
    ) -> Result<Answer<CodeHit>, BackendError> {
        self.core()?
            .code_references(&code_scope(run), path, at)
            .await
            .map_err(code_error)
    }

    async fn definition(
        &self,
        run: &RunContext,
        path: &str,
        at: Position,
    ) -> Result<Answer<CodeHit>, BackendError> {
        self.core()?
            .code_definition(&code_scope(run), path, at)
            .await
            .map_err(code_error)
    }

    async fn diagnostics(
        &self,
        run: &RunContext,
        path: Option<&str>,
    ) -> Result<Answer<Diagnostic>, BackendError> {
        self.core()?
            .code_diagnostics(&code_scope(run), path)
            .await
            .map_err(code_error)
    }

    async fn code_status(&self, run: &RunContext) -> Result<Vec<LanguageStatus>, BackendError> {
        self.core()?
            .code_status(&code_scope(run))
            .await
            .map_err(code_error)
    }

    async fn replace_symbol_body(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
        body: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        may_edit(run)?;
        edited(
            self.core()?
                .code_replace_symbol(&code_scope(run), path, name, body)
                .await,
        )
    }

    async fn insert_after_symbol(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
        text: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        may_edit(run)?;
        edited(
            self.core()?
                .code_insert_after_symbol(&code_scope(run), path, name, text)
                .await,
        )
    }

    async fn rename_symbol(
        &self,
        run: &RunContext,
        path: &str,
        at: Position,
        new_name: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        may_edit(run)?;
        edited(
            self.core()?
                .code_rename_symbol(&code_scope(run), path, at, new_name)
                .await,
        )
    }
}

/// The code tools on one fixed worktree (`theodore code-tools-mcp`, the
/// agent-tools eval): the app's queries and edits (`CodeRoot`), whatever
/// run calls. Edits only for a run that may make them.
pub struct RootCodeTools {
    root: CodeRoot,
}

impl RootCodeTools {
    pub fn new(root: CodeRoot) -> Self {
        Self { root }
    }
}

#[async_trait]
impl CodeToolsBackend for RootCodeTools {
    async fn find_symbol(
        &self,
        _: &RunContext,
        name: &str,
        kind: Option<CodeSymbolKind>,
    ) -> Result<Answer<CodeSymbol>, BackendError> {
        self.root.find_symbol(name, kind).await.map_err(code_error)
    }

    async fn get_symbol(
        &self,
        _: &RunContext,
        path: &str,
        name: &str,
    ) -> Result<(CodeSymbol, String), BackendError> {
        self.root.get_symbol(path, name).await.map_err(code_error)
    }

    async fn references(
        &self,
        _: &RunContext,
        path: &str,
        at: Position,
    ) -> Result<Answer<CodeHit>, BackendError> {
        self.root.references(path, at).await.map_err(code_error)
    }

    async fn definition(
        &self,
        _: &RunContext,
        path: &str,
        at: Position,
    ) -> Result<Answer<CodeHit>, BackendError> {
        self.root.definition(path, at).await.map_err(code_error)
    }

    async fn diagnostics(
        &self,
        _: &RunContext,
        path: Option<&str>,
    ) -> Result<Answer<Diagnostic>, BackendError> {
        self.root.diagnostics(path).await.map_err(code_error)
    }

    async fn code_status(&self, _: &RunContext) -> Result<Vec<LanguageStatus>, BackendError> {
        self.root.status().await.map_err(code_error)
    }

    async fn replace_symbol_body(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
        body: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        may_edit(run)?;
        edited(self.root.replace_symbol(path, name, body).await)
    }

    async fn insert_after_symbol(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
        text: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        may_edit(run)?;
        edited(self.root.insert_after_symbol(path, name, text).await)
    }

    async fn rename_symbol(
        &self,
        run: &RunContext,
        path: &str,
        at: Position,
        new_name: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        may_edit(run)?;
        edited(self.root.rename_symbol(path, at, new_name).await)
    }
}

fn turn_mode(m: SpaceMode) -> TurnMode {
    match m {
        SpaceMode::Ask => TurnMode::Ask,
        SpaceMode::Plan => TurnMode::Plan,
        SpaceMode::Edit => TurnMode::Edit,
        SpaceMode::Run => TurnMode::Run,
    }
}

fn space_mode(m: TurnMode) -> SpaceMode {
    match m {
        TurnMode::Ask => SpaceMode::Ask,
        TurnMode::Plan => SpaceMode::Plan,
        TurnMode::Edit => SpaceMode::Edit,
        TurnMode::Run => SpaceMode::Run,
    }
}

fn mcp_fleet(f: theodore_app::FleetTools) -> FleetTools {
    match f {
        theodore_app::FleetTools::Hosted => FleetTools::Hosted,
        theodore_app::FleetTools::Steer => FleetTools::Steer,
    }
}

fn mcp_code(code: theodore_app::CodeTools) -> CodeTools {
    match code {
        theodore_app::CodeTools::Off => CodeTools::Off,
        theodore_app::CodeTools::Read => CodeTools::Read,
        theodore_app::CodeTools::Edit => CodeTools::Edit,
    }
}

/// The running MCP server plus `RunTools` for `app`.
pub struct McpRunTools {
    handle: Mutex<Option<McpHandle>>,
}

impl McpRunTools {
    pub async fn start(
        review: Arc<dyn ReviewToolsBackend>,
        spaces: Arc<dyn SpaceToolsBackend>,
        code: Arc<dyn CodeToolsBackend>,
    ) -> anyhow::Result<Self> {
        let handle = McpServer::start_with_code(review, spaces, code).await?;
        Ok(Self {
            handle: Mutex::new(Some(handle)),
        })
    }

    pub async fn shutdown(&self) {
        let h = self.handle.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(h) = h {
            h.shutdown().await;
        }
    }

    fn register_ctx(&self, ctx: RunContext) -> McpEndpoint {
        let guard = self.handle.lock().unwrap_or_else(|p| p.into_inner());
        let name = ctx.server_name().to_string();
        match guard.as_ref() {
            Some(h) => h.register_run(ctx),
            None => McpEndpoint {
                url: String::new(),
                token: String::new(),
                name,
            },
        }
    }
}

impl RunTools for McpRunTools {
    fn register(
        &self,
        run_id: &str,
        pr: &PrId,
        agent: AgentId,
        space: Option<&str>,
        code: theodore_app::CodeTools,
    ) -> McpEndpoint {
        let mut ctx = RunContext::review(RunId(run_id.into()), pr.clone(), agent);
        ctx.space = space.map(str::to_string);
        // A PR run never edits through the code tools.
        ctx.code = match mcp_code(code) {
            CodeTools::Edit => CodeTools::Read,
            c => c,
        };
        self.register_ctx(ctx)
    }

    fn register_space(
        &self,
        run_id: &str,
        space: &str,
        agent: AgentId,
        code: theodore_app::CodeTools,
        mode: SpaceMode,
        fleet: theodore_app::FleetTools,
    ) -> McpEndpoint {
        self.register_ctx(RunContext {
            run_id: RunId(run_id.into()),
            pr: theodore_app::space_chat_key(space),
            agent,
            space: Some(space.to_string()),
            tools: ToolSet::Space,
            code: mcp_code(code),
            mode: Some(turn_mode(mode)),
            fleet: mcp_fleet(fleet),
        })
    }

    fn rebind(&self, endpoint: &McpEndpoint, run_id: &str) {
        let guard = self.handle.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(h) = guard.as_ref() {
            h.rebind_run(&endpoint.token, run_id);
        }
    }

    fn unregister(&self, endpoint: &McpEndpoint) {
        let guard = self.handle.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(h) = guard.as_ref() {
            h.unregister_run(&endpoint.token);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The server name the agent registers follows the run: a space turn's
    /// endpoint is `space-tools`, a PR run's (on a space's PR or not)
    /// `review-tools`.
    #[tokio::test]
    async fn space_turns_and_pr_runs_get_their_own_server() {
        let backend = Arc::new(CoreTools::default());
        let tools = McpRunTools::start(backend.clone(), backend.clone(), backend)
            .await
            .unwrap();
        let pr = PrId("github:o/r#1".into());
        let off = theodore_app::CodeTools::Off;
        let space = tools.register_space(
            "space:s1:m1",
            "s1",
            AgentId::Claude,
            off,
            SpaceMode::Edit,
            theodore_app::FleetTools::Steer,
        );
        let on_space_pr = tools.register("r1", &pr, AgentId::Claude, Some("s1"), off);
        let plain = tools.register("r2", &pr, AgentId::Claude, None, off);
        assert_eq!(space.name, "space-tools");
        assert_eq!(on_space_pr.name, "review-tools");
        assert_eq!(plain.name, "review-tools");
        assert_ne!(space.token, plain.token);
        assert_eq!(
            space.url, plain.url,
            "one server, the token picks the tools"
        );
        tools.shutdown().await;
    }
}
