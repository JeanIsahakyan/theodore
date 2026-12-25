//! The backends the MCP server calls into, implemented by `app` (plan
//! §8.3): `review-tools` over a PR, `space-tools` over a space, and the
//! code tools (docs/code-intel.md §7) in either. Everything here is scoped
//! by a run context.

use async_trait::async_trait;
use theodore_domain::{AgentId, Commit, FileStatus, FindingId, Group, Hunk, PrId, RunId, Severity};
pub use theodore_ports::{
    Answer, AppStatus, BaseChange, CheckOutcome, CodeHit, CodeSymbol, CodeSymbolKind, Diagnostic,
    FleetToolDevice, FleetToolRead, FleetToolSpace, FleetToolWait, LanguageStatus, LocalAnswer,
    LocalSpaceAsk, LocalSpaceItem, LocalSpaceList, LocalSpaceMerge, LocalSpaceRead,
    LocalSpaceStart, LocalSpaceWait, LogKind, LogTail, NewReviewComment, Position, ProgressStep,
    ProgressStepState, ReviewItem, ShipMerge, ShipOutcome, ShipToolAction, SpaceDiff, SpaceInfo,
    SpaceToolError, TerminalTail, TheodoreVersion, UpdateStart, UpdaterState, UserAnswer,
    UserQuestion,
};

/// Which server a run talks to, and so which tools it sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ToolSet {
    /// `review-tools`: a PR run (skill, chat, fix). On a space's PR
    /// ([`RunContext::space`] set) also the read-only `read_logs` and
    /// `app_status`.
    Review,
    /// `space-tools`: a space's agent turn.
    Space,
    /// `code-tools`: the code tools and nothing else, on one worktree
    /// (`theodore code-tools-mcp`, the agent-tools eval). Edits with
    /// [`CodeTools::Edit`].
    Code,
}

/// The `review-tools` tools.
pub const REVIEW_TOOL_NAMES: &[&str] = &[
    "get_pr_context",
    "get_group",
    "get_base_file",
    "add_finding",
    "propose_patch",
];
/// Added to `review-tools` on a space's PR: nothing that runs anything.
pub const REVIEW_SPACE_TOOL_NAMES: &[&str] = &["read_logs", "app_status"];
/// The `space-tools` tools.
pub const SPACE_TOOL_NAMES: &[&str] = &[
    "run_check",
    "start_app",
    "stop_app",
    "app_status",
    "read_logs",
    "read_terminal",
    "space_info",
    "ship",
    "get_space_diff",
    "get_review_comments",
    "add_review_comment",
    "set_base",
    "update_progress",
    "ask_user",
    "secret_request",
    "theodore_version",
    "theodore_update",
];

/// The fleet tools (docs/fleet.md "Agents use it too"): `space-tools`
/// only, and listed only while [`SpaceToolsBackend::fleet_available`].
pub const FLEET_TOOL_NAMES: &[&str] = &[
    "fleet_devices",
    "fleet_start_space",
    "fleet_send",
    "fleet_wait",
    "fleet_read",
    "fleet_stop",
];

/// The fleet tools that act on another device: a space turn in Edit or
/// Run of a space of this device's own only ([`RunContext::fleet_steers`]).
/// The rest (`fleet_devices`, `fleet_read`, `fleet_wait`) only read.
pub const FLEET_STEER_TOOL_NAMES: &[&str] = &["fleet_start_space", "fleet_send", "fleet_stop"];

/// The local-space tools that only read (docs/spaces.md "Sub-spaces"):
/// every space turn of a space of this device's own, whatever its mode.
/// `space_ask` runs an agent in the other space, read only, and changes
/// nothing there.
pub const LOCAL_SPACE_READ_TOOL_NAMES: &[&str] = &["spaces_list", "space_read", "space_ask"];

/// The sub-space tools: listed only while
/// [`SpaceToolsBackend::sub_spaces_enabled`] (`spaces.sub_spaces`).
pub const SUB_SPACE_TOOL_NAMES: &[&str] = &[
    "space_start",
    "space_send",
    "space_wait",
    "space_stop",
    "space_answer",
    "space_merge",
    "space_archive",
    "space_unarchive",
];

/// The sub-space tools that change something: a turn in Edit or Run only
/// ([`RunContext::sub_space_steers`]). `space_wait` only waits.
pub const SUB_SPACE_STEER_TOOL_NAMES: &[&str] = &[
    "space_start",
    "space_send",
    "space_stop",
    "space_answer",
    "space_merge",
    "space_archive",
    "space_unarchive",
];

/// Drafts a problem report about the run's chat (docs/telemetry.md
/// "Report from a chat"): a space turn's, or an AI panel question's —
/// never a skill or fix run's ([`RunContext::is_chat`]).
pub const REPORT_TOOL: &str = "report_problem";

/// The code tools, in both tool sets when the run has them
/// ([`RunContext::code`]): read-only.
pub const CODE_TOOL_NAMES: &[&str] = &[
    "find_symbol",
    "get_symbol",
    "references",
    "definition",
    "diagnostics",
    "code_status",
];
/// The code edits: `space-tools` only, and only with [`CodeTools::Edit`].
pub const CODE_EDIT_TOOL_NAMES: &[&str] = &[
    "replace_symbol_body",
    "insert_after_symbol",
    "rename_symbol",
];

/// Which code tools a run lists (docs/code-intel.md §7).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum CodeTools {
    /// None: code intelligence is off for the run's project or this build.
    #[default]
    Off,
    /// [`CODE_TOOL_NAMES`].
    Read,
    /// Plus [`CODE_EDIT_TOOL_NAMES`] on a space turn that may write
    /// (Edit, Run; never Ask).
    Edit,
}

/// The mode of the space turn calling (docs/spaces.md "Modes"), least to
/// most power: a cap is a comparison.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum TurnMode {
    Ask,
    Plan,
    Edit,
    Run,
}

/// What a space turn may do with the fleet tools (docs/fleet.md "Agents
/// use it too").
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum FleetTools {
    /// `fleet_devices`, `fleet_read`, `fleet_wait`: any run by default.
    #[default]
    Read,
    /// A space hosted here for another device: `Read`, and no
    /// `approve_tool`; `run_check` / `start_app` only in Run, `ship` only in
    /// Edit or Run ([`RunContext::hosted_allows`]; the core checks again).
    Hosted,
    /// Also start, send to and stop spaces elsewhere, within the turn's
    /// mode: a space of this device's own, in Edit or Run.
    Steer,
}

/// The `space-tools` a space hosted here for another device gets only in
/// Run mode: they run the project's commands.
pub const HOSTED_RUN_TOOL_NAMES: &[&str] = &["run_check", "start_app"];
/// The `space-tools` a space hosted here for another device gets only in
/// Edit or Run mode.
pub const HOSTED_EDIT_TOOL_NAMES: &[&str] = &["ship"];

/// Identifies the agent run calling the MCP server: which PR, which agent, which
/// invocation. One token maps to exactly one `RunContext` (see [`crate::McpHandle::register_run`]).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RunContext {
    pub run_id: RunId,
    /// A space turn's is the space's chat key (`space:<id>`).
    pub pr: PrId,
    pub agent: AgentId,
    /// The space this run belongs to: the space of a space turn, or the
    /// space whose PR a review run is on.
    pub space: Option<String>,
    pub tools: ToolSet,
    pub code: CodeTools,
    /// A space turn's mode; `None` for any other run.
    pub mode: Option<TurnMode>,
    pub fleet: FleetTools,
}

impl RunContext {
    /// A PR run outside any space.
    pub fn review(run_id: RunId, pr: PrId, agent: AgentId) -> Self {
        Self {
            run_id,
            pr,
            agent,
            space: None,
            tools: ToolSet::Review,
            code: CodeTools::Off,
            mode: None,
            fleet: FleetTools::Read,
        }
    }

    /// The MCP server name the agent CLI registers this run's endpoint under.
    pub fn server_name(&self) -> &'static str {
        match self.tools {
            ToolSet::Review => theodore_ports::REVIEW_TOOLS,
            ToolSet::Space => theodore_ports::SPACE_TOOLS,
            ToolSet::Code => theodore_ports::CODE_TOOLS,
        }
    }

    /// Whether this run may list and call `tool`.
    pub fn allows(&self, tool: &str) -> bool {
        // The CLI's permission prompts, on every app server
        // (`crate::approve`); `code-tools` is never the prompt tool.
        // Never for a hosted space: its run has no user MCP servers to
        // approve.
        if tool == theodore_ports::APPROVE_TOOL {
            return self.tools != ToolSet::Code && self.fleet != FleetTools::Hosted;
        }
        if !self.hosted_allows(tool) {
            return false;
        }
        if CODE_TOOL_NAMES.contains(&tool) {
            return self.code != CodeTools::Off;
        }
        if CODE_EDIT_TOOL_NAMES.contains(&tool) {
            return self.code_edits();
        }
        if tool == REPORT_TOOL {
            return self.is_chat();
        }
        if FLEET_STEER_TOOL_NAMES.contains(&tool) {
            return self.fleet_steers();
        }
        if SUB_SPACE_STEER_TOOL_NAMES.contains(&tool) {
            return self.sub_space_steers();
        }
        if LOCAL_SPACE_READ_TOOL_NAMES.contains(&tool) || SUB_SPACE_TOOL_NAMES.contains(&tool) {
            return self.local_spaces();
        }
        match self.tools {
            ToolSet::Review => {
                REVIEW_TOOL_NAMES.contains(&tool)
                    || (self.space.is_some() && REVIEW_SPACE_TOOL_NAMES.contains(&tool))
            }
            ToolSet::Space => {
                self.space.is_some()
                    && (SPACE_TOOL_NAMES.contains(&tool) || FLEET_TOOL_NAMES.contains(&tool))
            }
            ToolSet::Code => false,
        }
    }

    /// What a space hosted here for another device may not list in its
    /// turn's mode; `true` for any other run.
    pub fn hosted_allows(&self, tool: &str) -> bool {
        if self.fleet != FleetTools::Hosted {
            return true;
        }
        if HOSTED_RUN_TOOL_NAMES.contains(&tool) {
            return self.mode == Some(TurnMode::Run);
        }
        if HOSTED_EDIT_TOOL_NAMES.contains(&tool) {
            return self.mode.is_some_and(|m| m >= TurnMode::Edit);
        }
        true
    }

    /// May start, send to and stop spaces on other devices: a space turn
    /// in Edit or Run, of a space that isn't hosted here for the fleet.
    pub fn fleet_steers(&self) -> bool {
        self.tools == ToolSet::Space
            && self.space.is_some()
            && self.fleet == FleetTools::Steer
            && self.mode.is_some_and(|m| m >= TurnMode::Edit)
    }

    /// May list, read and wait for other spaces on this computer: any
    /// space turn. A space hosted here for another device gets them too;
    /// the core keeps it to what that device may do here (it steers only
    /// its own sub-spaces and that device's spaces, and an Edit or Run from
    /// Claude via cloud waits for a person's yes).
    pub fn local_spaces(&self) -> bool {
        self.tools == ToolSet::Space && self.space.is_some()
    }

    /// May start, send to, stop and answer sub-spaces: [`Self::local_spaces`]
    /// in an Edit or Run turn.
    pub fn sub_space_steers(&self) -> bool {
        self.local_spaces() && self.mode.is_some_and(|m| m >= TurnMode::Edit)
    }

    /// A chat with the user: a space's turn, or an AI panel question
    /// (`ask:<message>`). Skill and fix runs aren't.
    pub fn is_chat(&self) -> bool {
        match self.tools {
            ToolSet::Space => self.space.is_some(),
            ToolSet::Review => self.run_id.0.starts_with(theodore_ports::CHAT_RUN_PREFIX),
            ToolSet::Code => false,
        }
    }

    /// The code edits: a space turn, or a `code-tools` run, with
    /// [`CodeTools::Edit`].
    pub fn code_edits(&self) -> bool {
        let writer = match self.tools {
            ToolSet::Review => false,
            ToolSet::Space => self.space.is_some(),
            ToolSet::Code => true,
        };
        writer && self.code == CodeTools::Edit
    }
}

/// One file in the PR, as listed by `get_pr_context`.
#[derive(Debug, Clone)]
pub struct FileSummary {
    pub path: String,
    pub status: FileStatus,
    pub additions: u32,
    pub deletions: u32,
}

/// One group in the PR's current grouping, as listed by `get_pr_context`.
#[derive(Debug, Clone)]
pub struct GroupSummary {
    pub id: String,
    pub title: String,
    pub why: String,
    pub hunk_count: usize,
}

/// Everything `get_pr_context` returns.
#[derive(Debug, Clone)]
pub struct PrContext {
    pub title: String,
    pub body: String,
    pub commits: Vec<Commit>,
    pub files: Vec<FileSummary>,
    pub groups: Vec<GroupSummary>,
}

/// A group together with the hunks it contains, in reading order. The MCP
/// server renders these as unified diff text for `get_group`.
#[derive(Debug, Clone)]
pub struct GroupWithHunks {
    pub group: Group,
    pub hunks: Vec<Hunk>,
}

/// A new finding reported by an agent (`add_finding`).
#[derive(Debug, Clone)]
pub struct NewFinding {
    pub file: String,
    pub line: u32,
    pub severity: Severity,
    pub title: String,
    pub body: String,
}

/// A proposed fix attached to an existing finding (`propose_patch`).
#[derive(Debug, Clone)]
pub struct NewPatch {
    pub finding_id: FindingId,
    pub file: String,
    pub before: Vec<String>,
    pub after: Vec<String>,
    pub note: String,
}

/// What a chat report is about (`report_problem`'s `scope`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportScope {
    Message,
    Turn,
    Space,
    Review,
}

/// An agent's problem report (`report_problem`). Filed right away, or, with
/// the setting off, drafted in the report window for the user to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportRequest {
    pub title: Option<String>,
    pub description: Option<String>,
    /// Default: the run's turn.
    pub scope: Option<ReportScope>,
    /// Default: on (that run's log lines only).
    pub include_logs: Option<bool>,
}

/// What `report_problem` did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReportOutcome {
    /// The report window is open on a draft (id); the user decides.
    Drafted { draft: String },
    /// The issue is filed: a new one, or (`existing`) a comment on the open
    /// issue that is the same problem.
    Filed {
        number: u64,
        url: String,
        existing: bool,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum BackendError {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid request: {0}")]
    Invalid(String),
    #[error("internal: {0}")]
    Internal(String),
}

/// What the `review-tools` MCP server calls into. Implemented by `app` over
/// the real PR state; tests use an in-memory fake (see `tests/`).
#[async_trait]
pub trait ReviewToolsBackend: Send + Sync {
    async fn get_pr_context(&self, run: &RunContext) -> Result<PrContext, BackendError>;
    async fn get_group(
        &self,
        run: &RunContext,
        group_id: &str,
    ) -> Result<GroupWithHunks, BackendError>;
    /// File contents at the base revision, `None` if the file does not exist there
    /// (e.g. it was added in this PR).
    async fn get_base_file(
        &self,
        run: &RunContext,
        path: &str,
    ) -> Result<Option<String>, BackendError>;
    async fn add_finding(
        &self,
        run: &RunContext,
        finding: NewFinding,
    ) -> Result<FindingId, BackendError>;
    async fn propose_patch(&self, run: &RunContext, patch: NewPatch) -> Result<(), BackendError>;
    /// Reports a problem about `run`'s chat: files the GitHub issue (or
    /// comments on the open one that is the same problem) and returns its
    /// number and link; with the setting off, drafts it in the report
    /// window instead and returns the draft's id. Nothing partial on error.
    async fn report_problem(
        &self,
        run: &RunContext,
        req: ReportRequest,
    ) -> Result<ReportOutcome, BackendError> {
        let _ = (run, req);
        Err(BackendError::Invalid(
            "reporting isn't available here".into(),
        ))
    }
}

/// For a server without PRs (`code-tools`): every call fails, and no
/// `code-tools` run lists the tools.
pub struct NoReviewTools;

fn no_pr() -> BackendError {
    BackendError::Invalid("no PR here".into())
}

#[async_trait]
impl ReviewToolsBackend for NoReviewTools {
    async fn get_pr_context(&self, _: &RunContext) -> Result<PrContext, BackendError> {
        Err(no_pr())
    }
    async fn get_group(&self, _: &RunContext, _: &str) -> Result<GroupWithHunks, BackendError> {
        Err(no_pr())
    }
    async fn get_base_file(&self, _: &RunContext, _: &str) -> Result<Option<String>, BackendError> {
        Err(no_pr())
    }
    async fn add_finding(&self, _: &RunContext, _: NewFinding) -> Result<FindingId, BackendError> {
        Err(no_pr())
    }
    async fn propose_patch(&self, _: &RunContext, _: NewPatch) -> Result<(), BackendError> {
        Err(no_pr())
    }
}

/// What the `space-tools` server (and the read-only part of
/// `review-tools` on a space's PR) calls into: the space's configured
/// commands, never an arbitrary shell. Every call names the space the run
/// was registered for; the server never takes one from the agent.
#[async_trait]
pub trait SpaceToolsBackend: Send + Sync {
    /// Runs the space's `check` now. `run_id` is the turn, whose Stop
    /// stops the check too.
    async fn run_check(&self, space: &str, run_id: &RunId) -> Result<CheckOutcome, SpaceToolError>;
    /// Starts `run` unless it is running already.
    async fn start_app(&self, space: &str) -> Result<AppStatus, SpaceToolError>;
    /// Stops `run` and waits (a while) for it to exit.
    async fn stop_app(&self, space: &str) -> Result<AppStatus, SpaceToolError>;
    async fn app_status(&self, space: &str) -> Result<AppStatus, SpaceToolError>;
    /// The last `tail` lines of `kind` (a command's output, or Theodore's
    /// own errors for the space); the backend bounds `tail`.
    async fn read_logs(
        &self,
        space: &str,
        kind: LogKind,
        tail: usize,
    ) -> Result<LogTail, SpaceToolError>;
    /// `terminal` named, or else the space's most recently active one; its
    /// last `lines` lines. The backend bounds `lines`.
    async fn read_terminal(
        &self,
        space: &str,
        terminal: Option<&str>,
        lines: usize,
    ) -> Result<TerminalTail, SpaceToolError>;
    async fn space_info(&self, space: &str) -> Result<SpaceInfo, SpaceToolError>;

    // ── the change itself (`space_agent`); unavailable unless implemented ──

    /// Ships the space on behalf of the turn `run_id` (Theodore's own
    /// squash, push and PR; never forced).
    async fn ship(
        &self,
        space: &str,
        run_id: &RunId,
        action: ShipToolAction,
        title: Option<String>,
        base: Option<String>,
        body: Option<String>,
    ) -> Result<ShipOutcome, SpaceToolError> {
        let _ = (space, run_id, action, title, base, body);
        Err(unavailable())
    }
    /// The change vs its base's merge-base, uncommitted edits included.
    async fn space_diff(
        &self,
        space: &str,
        file: Option<&str>,
    ) -> Result<SpaceDiff, SpaceToolError> {
        let _ = (space, file);
        Err(unavailable())
    }
    async fn review_comments(
        &self,
        space: &str,
        file: Option<&str>,
    ) -> Result<Vec<ReviewItem>, SpaceToolError> {
        let _ = (space, file);
        Err(unavailable())
    }
    /// A finding on the space's own review, by `agent`.
    async fn add_review_comment(
        &self,
        space: &str,
        agent: AgentId,
        comment: NewReviewComment,
    ) -> Result<FindingId, SpaceToolError> {
        let _ = (space, agent, comment);
        Err(unavailable())
    }
    async fn set_base(
        &self,
        space: &str,
        run_id: &RunId,
        branch: &str,
    ) -> Result<BaseChange, SpaceToolError> {
        let _ = (space, run_id, branch);
        Err(unavailable())
    }
    /// Replaces the turn's progress tracker; no steps clears it.
    async fn update_progress(
        &self,
        space: &str,
        run_id: &RunId,
        steps: Vec<ProgressStep>,
        note: Option<String>,
    ) -> Result<(), SpaceToolError> {
        let _ = (space, run_id, steps, note);
        Err(unavailable())
    }
    /// Shows `questions` in the space and waits for your answers: until
    /// you answer, the turn (`run_id`) is stopped, or the wait times out.
    async fn ask_user(
        &self,
        space: &str,
        run_id: &RunId,
        questions: Vec<UserQuestion>,
    ) -> Result<Vec<UserAnswer>, SpaceToolError> {
        let _ = (space, run_id, questions);
        Err(unavailable())
    }
    /// Shows a masked field for the environment variable `name` and waits
    /// for the user to fill it: the value goes to the keychain, never
    /// through here. Returns what to tell the agent ("stored as $NAME").
    async fn secret_request(
        &self,
        space: &str,
        run_id: &RunId,
        name: &str,
        reason: &str,
    ) -> Result<String, SpaceToolError> {
        let _ = (space, run_id, name, reason);
        Err(unavailable())
    }
    /// `theodore_version`: the running build and where an update stands
    /// (docs/releasing.md "Graceful update").
    async fn theodore_version(&self, space: &str) -> Result<TheodoreVersion, SpaceToolError> {
        let _ = space;
        Err(unavailable())
    }
    /// `theodore_update`, from the turn `run_id`: restarts into a downloaded
    /// update (every running turn pauses and resumes after it), starts the
    /// download of an available one, or says Theodore is up to date.
    async fn theodore_update(
        &self,
        space: &str,
        run_id: &RunId,
    ) -> Result<UpdateStart, SpaceToolError> {
        let _ = (space, run_id);
        Err(unavailable())
    }

    // ── the fleet; listed only while `fleet_available` ──

    /// The fleet is on and connected right now: the fleet tools are listed.
    fn fleet_available(&self) -> bool {
        false
    }
    /// The user's other devices that take remote spaces now.
    async fn fleet_devices(&self, space: &str) -> Result<Vec<FleetToolDevice>, SpaceToolError> {
        let _ = space;
        Err(no_fleet())
    }
    /// Starts a space on `device` (id or name) in `project` (id or name);
    /// `space` is the caller, its parent. `turn` is the calling turn's
    /// mode: the new space's `mode` is at most that.
    async fn fleet_start_space(
        &self,
        space: &str,
        turn: TurnMode,
        device: &str,
        project: &str,
        goal: &str,
        mode: &str,
    ) -> Result<FleetToolSpace, SpaceToolError> {
        let _ = (space, turn, device, project, goal, mode);
        Err(no_fleet())
    }
    /// A message to `target`, a space `space` started; it runs at most in
    /// `turn`'s mode.
    async fn fleet_send(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        text: &str,
    ) -> Result<FleetToolSpace, SpaceToolError> {
        let _ = (space, turn, target, text);
        Err(no_fleet())
    }
    async fn fleet_wait(
        &self,
        space: &str,
        targets: &[String],
        timeout_ms: u64,
    ) -> Result<FleetToolWait, SpaceToolError> {
        let _ = (space, targets, timeout_ms);
        Err(no_fleet())
    }
    async fn fleet_read(
        &self,
        space: &str,
        target: &str,
        since: u64,
    ) -> Result<FleetToolRead, SpaceToolError> {
        let _ = (space, target, since);
        Err(no_fleet())
    }
    async fn fleet_stop(
        &self,
        space: &str,
        target: &str,
    ) -> Result<FleetToolSpace, SpaceToolError> {
        let _ = (space, target);
        Err(no_fleet())
    }

    // ── other spaces on this computer (docs/spaces.md "Sub-spaces") ──

    /// `spaces.sub_spaces`: the sub-space tools are listed.
    async fn sub_spaces_enabled(&self) -> bool {
        false
    }
    /// Spaces here, not archived; `space` is the caller.
    async fn local_list(
        &self,
        space: &str,
        project: Option<&str>,
        include_done: bool,
    ) -> Result<LocalSpaceList, SpaceToolError> {
        let _ = (space, project, include_done);
        Err(no_local())
    }
    /// Any space here, read only; its last `messages` messages.
    async fn local_read(
        &self,
        space: &str,
        target: &str,
        messages: usize,
    ) -> Result<LocalSpaceRead, SpaceToolError> {
        let _ = (space, target, messages);
        Err(no_local())
    }
    /// `target`'s answer to `question`, from its own agent's context,
    /// read only; `space` is the caller.
    async fn local_ask(
        &self,
        space: &str,
        target: &str,
        question: &str,
    ) -> Result<LocalSpaceAsk, SpaceToolError> {
        let _ = (space, target, question);
        Err(no_local())
    }
    /// A sub-space of `space`, whose turn runs in `turn`.
    async fn local_start(
        &self,
        space: &str,
        turn: TurnMode,
        req: LocalSpaceStart,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let _ = (space, turn, req);
        Err(no_local())
    }
    /// A message to `target`, any other local space, from `space`'s agent;
    /// at most `turn`'s mode. `urgent`: first in line if it has to queue.
    async fn local_send(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        message: &str,
        mode: Option<&str>,
        urgent: bool,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let _ = (space, turn, target, message, mode, urgent);
        Err(no_local())
    }
    /// Until one of `targets` settles, or `timeout_ms`.
    async fn local_wait(
        &self,
        space: &str,
        targets: &[String],
        timeout_ms: u64,
    ) -> Result<LocalSpaceWait, SpaceToolError> {
        let _ = (space, targets, timeout_ms);
        Err(no_local())
    }
    async fn local_stop(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let _ = (space, turn, target);
        Err(no_local())
    }
    /// Answers question set `ask` waiting in `target`, any other local
    /// space, as `space`'s agent.
    async fn local_answer(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        ask: &str,
        answers: Vec<LocalAnswer>,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let _ = (space, turn, target, ask, answers);
        Err(no_local())
    }
    /// Brings `target`'s change (a sub-space of `space`) into `space`'s
    /// worktree, three-way; `target` is then merged into its parent.
    async fn local_merge(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
    ) -> Result<LocalSpaceMerge, SpaceToolError> {
        let _ = (space, turn, target);
        Err(no_local())
    }
    /// Archives `target`, a sub-space under `space`, as the UI's Archive
    /// does; `force` archives work neither merged nor shipped.
    async fn local_archive(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
        force: bool,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let _ = (space, turn, target, force);
        Err(no_local())
    }
    /// Brings an archived sub-space under `space` back.
    async fn local_unarchive(
        &self,
        space: &str,
        turn: TurnMode,
        target: &str,
    ) -> Result<LocalSpaceItem, SpaceToolError> {
        let _ = (space, turn, target);
        Err(no_local())
    }
}

fn no_local() -> SpaceToolError {
    SpaceToolError::Unavailable("other spaces aren't available here".into())
}

fn no_fleet() -> SpaceToolError {
    SpaceToolError::Unavailable("the fleet isn't available here".into())
}

/// For servers started without spaces (tests, the CLI): every call fails.
pub struct NoSpaceTools;

#[async_trait]
impl SpaceToolsBackend for NoSpaceTools {
    async fn run_check(&self, _: &str, _: &RunId) -> Result<CheckOutcome, SpaceToolError> {
        Err(unavailable())
    }
    async fn start_app(&self, _: &str) -> Result<AppStatus, SpaceToolError> {
        Err(unavailable())
    }
    async fn stop_app(&self, _: &str) -> Result<AppStatus, SpaceToolError> {
        Err(unavailable())
    }
    async fn app_status(&self, _: &str) -> Result<AppStatus, SpaceToolError> {
        Err(unavailable())
    }
    async fn read_logs(&self, _: &str, _: LogKind, _: usize) -> Result<LogTail, SpaceToolError> {
        Err(unavailable())
    }
    async fn read_terminal(
        &self,
        _: &str,
        _: Option<&str>,
        _: usize,
    ) -> Result<TerminalTail, SpaceToolError> {
        Err(unavailable())
    }
    async fn space_info(&self, _: &str) -> Result<SpaceInfo, SpaceToolError> {
        Err(unavailable())
    }
}

fn unavailable() -> SpaceToolError {
    SpaceToolError::Unavailable("spaces are not available here".into())
}

/// What an edit tool changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeEditOutcome {
    /// Repo-relative.
    pub files: Vec<String>,
    pub edits: usize,
}

/// What the code tools call into: `app` over `CodeIntelPort`. The worktree
/// is the run's (its PR's, or its space's), never one the agent names;
/// edits are refused unless the run's space may write.
#[async_trait]
pub trait CodeToolsBackend: Send + Sync {
    async fn find_symbol(
        &self,
        run: &RunContext,
        name: &str,
        kind: Option<CodeSymbolKind>,
    ) -> Result<Answer<CodeSymbol>, BackendError>;
    /// The symbol and its source text.
    async fn get_symbol(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
    ) -> Result<(CodeSymbol, String), BackendError>;
    async fn references(
        &self,
        run: &RunContext,
        path: &str,
        at: Position,
    ) -> Result<Answer<CodeHit>, BackendError>;
    async fn definition(
        &self,
        run: &RunContext,
        path: &str,
        at: Position,
    ) -> Result<Answer<CodeHit>, BackendError>;
    async fn diagnostics(
        &self,
        run: &RunContext,
        path: Option<&str>,
    ) -> Result<Answer<Diagnostic>, BackendError>;
    async fn code_status(&self, run: &RunContext) -> Result<Vec<LanguageStatus>, BackendError>;
    async fn replace_symbol_body(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
        body: &str,
    ) -> Result<CodeEditOutcome, BackendError>;
    async fn insert_after_symbol(
        &self,
        run: &RunContext,
        path: &str,
        name: &str,
        text: &str,
    ) -> Result<CodeEditOutcome, BackendError>;
    async fn rename_symbol(
        &self,
        run: &RunContext,
        path: &str,
        at: Position,
        new_name: &str,
    ) -> Result<CodeEditOutcome, BackendError>;
}

/// For servers started without code intelligence: every call fails (and
/// no run lists the tools, [`CodeTools::Off`]).
pub struct NoCodeTools;

fn code_off() -> BackendError {
    BackendError::Invalid("code intelligence is off".into())
}

#[async_trait]
impl CodeToolsBackend for NoCodeTools {
    async fn find_symbol(
        &self,
        _: &RunContext,
        _: &str,
        _: Option<CodeSymbolKind>,
    ) -> Result<Answer<CodeSymbol>, BackendError> {
        Err(code_off())
    }
    async fn get_symbol(
        &self,
        _: &RunContext,
        _: &str,
        _: &str,
    ) -> Result<(CodeSymbol, String), BackendError> {
        Err(code_off())
    }
    async fn references(
        &self,
        _: &RunContext,
        _: &str,
        _: Position,
    ) -> Result<Answer<CodeHit>, BackendError> {
        Err(code_off())
    }
    async fn definition(
        &self,
        _: &RunContext,
        _: &str,
        _: Position,
    ) -> Result<Answer<CodeHit>, BackendError> {
        Err(code_off())
    }
    async fn diagnostics(
        &self,
        _: &RunContext,
        _: Option<&str>,
    ) -> Result<Answer<Diagnostic>, BackendError> {
        Err(code_off())
    }
    async fn code_status(&self, _: &RunContext) -> Result<Vec<LanguageStatus>, BackendError> {
        Err(code_off())
    }
    async fn replace_symbol_body(
        &self,
        _: &RunContext,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        Err(code_off())
    }
    async fn insert_after_symbol(
        &self,
        _: &RunContext,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        Err(code_off())
    }
    async fn rename_symbol(
        &self,
        _: &RunContext,
        _: &str,
        _: Position,
        _: &str,
    ) -> Result<CodeEditOutcome, BackendError> {
        Err(code_off())
    }
}
