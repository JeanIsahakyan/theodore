//! `CoreApi`: one async method per command in `.context/commands.md`. Tauri
//! commands (`commands.rs`) delegate to `State<Arc<dyn CoreApi>>`; the real
//! implementation (`theodore-app`) is wired in by the integration slice.

use std::sync::Arc;

use async_trait::async_trait;
use theodore_app::RestartPaused;
use theodore_contract::{
    AccountSignInRequest, AccountSignInStart, AccountSignInState, AccountStatus, RestartReason,
};
use theodore_contract::{
    AddProjectRequest, AgentModel, AgentStatus, AppInfo, AskRequest, BlobResponse, Bootstrap,
    BootstrapScope, CommandError, CommitSuggestionsRequest, ConflictFile, DelegateRequest,
    DeviceLogin, DraftStateRequest, EditCommentRequest, FilePreviewAnswer, FilePreviewRequest,
    FileRequest, FindSymbolRequest, GetBlobRequest, HostAuthStatus, InterdiffEntry,
    InterdiffRequest, LinearIssue, LinearIssuesRequest, LinearStatus, LocalBranch, LoginState,
    MergeInfo, MergeRequest, OpenBranchRequest, OpenPrRequest, OpenPrResponse, Project,
    ReactRequest, ReplyRequest, RerunCheckRequest, ResolveRequest, ReviewersRequest,
    RevisionRequest, RunSkillRequest, SaveSkillRequest, SetLinearTokenRequest, SetTokenRequest,
    SkillBody, SkillInfo, SubmitReviewRequest, SymbolHit, SyncFrame, TaskDecision, Transaction,
    TransactionResult, TriageRequest, UpdateInfo,
};
use theodore_contract::{
    OpenTerminalRequest, ResizeTerminalRequest, SpaceTerminalInfo, TerminalMention,
    WriteTerminalRequest,
};
use theodore_contract::{SandboxFaultRequest, SandboxStatus};
use theodore_domain::{AgentId, HostKind, HostRepo, Person, PrId, Revision};
use theodore_ports::UpdaterPort;

fn not_ready() -> CommandError {
    CommandError {
        code: "not_ready".into(),
        message: "the core is not wired up yet".into(),
    }
}

/// One method per command. Implemented by `theodore-app` in the integration
/// slice; `NotReadyCoreApi` below stands in until then.
#[async_trait]
pub trait CoreApi: Send + Sync {
    async fn bootstrap(&self, scope: BootstrapScope) -> Result<Bootstrap, CommandError>;
    async fn catch_up(&self, since: u64) -> Result<SyncFrame, CommandError>;
    async fn transact(&self, tx: Transaction) -> Result<TransactionResult, CommandError>;
    async fn open_pr(&self, req: OpenPrRequest) -> Result<OpenPrResponse, CommandError>;
    async fn get_revision(&self, req: RevisionRequest) -> Result<Revision, CommandError>;
    async fn whitespace_changes(
        &self,
        req: RevisionRequest,
    ) -> Result<Vec<theodore_domain::whitespace::WhitespaceHunk>, CommandError>;
    async fn get_file(&self, req: FileRequest) -> Result<Option<String>, CommandError>;
    async fn regroup(&self, pr: PrId) -> Result<(), CommandError>;
    async fn run_skill(&self, req: RunSkillRequest) -> Result<String, CommandError>;
    async fn ask(&self, req: AskRequest) -> Result<String, CommandError>;
    /// Saves a file sent with a chat message; its id goes in
    /// `SpaceSendRequest.attachments` / `AskRequest.attachments`.
    async fn save_attachment(
        &self,
        req: theodore_contract::SaveAttachmentRequest,
    ) -> Result<theodore_contract::Attachment, CommandError>;
    /// A saved attachment as a `data:<mime>;base64,…` URL.
    async fn attachment_data(&self, id: String) -> Result<String, CommandError>;
    /// What's stored of a tool call, for its row when opened; `None`: nothing.
    async fn tool_payload(
        &self,
        run: String,
        call: String,
    ) -> Result<Option<theodore_contract::ToolPayload>, CommandError>;
    async fn cancel_run(&self, run: String) -> Result<(), CommandError>;
    async fn submit_review(&self, req: SubmitReviewRequest) -> Result<(), CommandError>;
    /// Each agent CLI and its sign-in; `recheck`: sign-ins checked again,
    /// not read from the cache.
    async fn detect_agents(&self, recheck: bool) -> Result<Vec<AgentStatus>, CommandError>;
    /// The models `agent` can run, for the model picker; `[]` when it
    /// can't list them, never an error.
    async fn agent_models(&self, agent: AgentId) -> Result<Vec<AgentModel>, CommandError>;
    async fn app_info(&self) -> Result<AppInfo, CommandError>;
    async fn check_update(&self) -> Result<Option<UpdateInfo>, CommandError>;
    async fn install_update(&self) -> Result<(), CommandError>;
    async fn refresh_inbox(&self) -> Result<(), CommandError>;
    async fn viewer(&self) -> Result<Person, CommandError>;
    async fn host_status(&self) -> Result<HostAuthStatus, CommandError>;
    async fn host_status_for(&self, host: HostKind) -> Result<HostAuthStatus, CommandError>;
    async fn set_host_token(&self, req: SetTokenRequest) -> Result<HostAuthStatus, CommandError>;
    async fn reply_thread(&self, req: ReplyRequest) -> Result<(), CommandError>;
    async fn resolve_thread(&self, req: ResolveRequest) -> Result<(), CommandError>;
    async fn list_skills(&self, pr: Option<PrId>) -> Result<Vec<SkillInfo>, CommandError>;
    async fn delegate_task(&self, req: DelegateRequest) -> Result<String, CommandError>;
    async fn decide_task(&self, req: TaskDecision) -> Result<(), CommandError>;
    async fn list_host_repos(&self) -> Result<Vec<HostRepo>, CommandError>;
    async fn add_project(&self, req: AddProjectRequest) -> Result<Project, CommandError>;
    async fn remove_project(&self, id: String) -> Result<(), CommandError>;
    async fn refresh_project(&self, id: String) -> Result<(), CommandError>;
    async fn list_branches(&self, project: String) -> Result<Vec<LocalBranch>, CommandError>;
    async fn open_branch(&self, req: OpenBranchRequest) -> Result<OpenPrResponse, CommandError>;
    async fn merge_info(&self, pr: PrId) -> Result<MergeInfo, CommandError>;
    async fn merge_pr(&self, req: MergeRequest) -> Result<(), CommandError>;
    async fn assignable_users(&self, pr: PrId) -> Result<Vec<Person>, CommandError>;
    async fn set_reviewers(&self, req: ReviewersRequest) -> Result<(), CommandError>;
    async fn set_draft(&self, req: DraftStateRequest) -> Result<(), CommandError>;
    async fn update_branch(&self, pr: PrId) -> Result<(), CommandError>;
    async fn react(&self, req: ReactRequest) -> Result<(), CommandError>;
    async fn edit_comment(&self, req: EditCommentRequest) -> Result<(), CommandError>;
    async fn commit_suggestions(&self, req: CommitSuggestionsRequest) -> Result<(), CommandError>;
    async fn get_skill(&self, id: String, pr: Option<PrId>) -> Result<SkillBody, CommandError>;
    async fn save_skill(&self, req: SaveSkillRequest) -> Result<SkillInfo, CommandError>;
    async fn interdiff(&self, req: InterdiffRequest) -> Result<Vec<InterdiffEntry>, CommandError>;
    /// Starts a GitHub OAuth device-flow login (plan "login").
    async fn login_start(&self) -> Result<DeviceLogin, CommandError>;
    /// Polls once for that login's outcome.
    async fn login_poll(&self) -> Result<LoginState, CommandError>;
    async fn rerun_check(&self, req: RerunCheckRequest) -> Result<(), CommandError>;
    async fn triage(&self, req: TriageRequest) -> Result<(), CommandError>;
    /// Validates the token via Linear's `viewer` query, then stores it
    /// (`token: None` disconnects).
    async fn set_linear_token(
        &self,
        req: SetLinearTokenRequest,
    ) -> Result<LinearStatus, CommandError>;
    async fn linear_status(&self) -> Result<LinearStatus, CommandError>;
    /// Issues linked to a PR by a key found in its title, head branch or body.
    async fn linear_issues(
        &self,
        req: LinearIssuesRequest,
    ) -> Result<Vec<LinearIssue>, CommandError>;
    /// Go-to-definition / find-references for a ⌘-clicked identifier
    /// (plan "symbols").
    async fn find_symbol(&self, req: FindSymbolRequest) -> Result<Vec<SymbolHit>, CommandError>;
    /// Raw bytes of a changed file at `base`/`head`, base64'd (plan "image diff").
    async fn get_blob(&self, req: GetBlobRequest) -> Result<BlobResponse, CommandError>;
    async fn file_preview(
        &self,
        req: FilePreviewRequest,
    ) -> Result<FilePreviewAnswer, CommandError>;
    /// Locally-detected conflicting paths (plan "conflicts"); `Unsupported`
    /// on a `git` older than 2.38 — the UI hides the list on that code.
    async fn conflicts(&self, pr: PrId) -> Result<Vec<ConflictFile>, CommandError>;
    /// A local folder project's checkout: current branch, uncommitted paths.
    async fn project_working_state(
        &self,
        project: String,
    ) -> Result<theodore_contract::ProjectWorkingState, CommandError>;
    /// Closes a branch review: its local rows and worktree. Rejects a host PR.
    async fn close_branch_review(&self, pr: PrId) -> Result<(), CommandError>;

    /// The channel the updater polls: `updates.channel` (`"stable"` or
    /// `"beta"`), always `"staging"` in a staging build
    /// (`updater::effective_channel`). Not a wire command; the shell calls
    /// it directly.
    async fn update_channel(&self) -> String {
        "stable".into()
    }

    /// The account gate (plan §6.12 "Sign-in required"): `Err` with code
    /// `account_required` while signed out where signing in is required.
    /// Not a wire command; `gate::guard` asks it before every command off
    /// `gate::ALLOWED_SIGNED_OUT`. Open by default.
    async fn account_gate(&self) -> Result<(), CommandError> {
        Ok(())
    }

    /// Space turns in flight: what "Restart to update" pauses and resumes
    /// (docs/spaces.md §7 "Restart with turns running").
    async fn running_turns(&self) -> usize {
        0
    }

    /// A host write still queued: "Restart to update" waits for it.
    async fn outbox_pending(&self) -> bool {
        false
    }

    /// Pauses every running turn for a restart (`restart`): each is
    /// interrupted at a safe point, checkpointed and marked to resume on
    /// the next launch. Returns once they ended or the budget passed.
    async fn pause_for_restart(&self, _reason: RestartReason) -> RestartPaused {
        RestartPaused::default()
    }

    /// The window came to the front (`true`) or went to the background.
    /// Not a wire command; the shell reports its own window events. In
    /// the background every poll slows down; coming back refreshes the PR
    /// on screen once (docs/plan.md §6.6.1).
    fn window_focused(&self, _focused: bool) {}

    /// The shell's updater, for the agent tools `theodore_version` and
    /// `theodore_update`. Not a wire command; the shell sets it at setup.
    fn set_updater(&self, _updater: Arc<dyn UpdaterPort>) {}

    /// `false` in sandbox mode: no update checks (no network at all).
    async fn updates_enabled(&self) -> bool {
        true
    }

    /// Stops every space's running `run` command and waits briefly for
    /// each. Not a wire command; the shell calls it on a clean app exit
    /// (`RunEvent::Exit`) so quitting normally never orphans a space's
    /// server the way an unclean exit can (docs/spaces.md "Crash recovery").
    async fn stop_all_space_commands(&self) {}

    /// The two sharing choices and what each would send (docs/telemetry.md).
    async fn telemetry_status(&self) -> Result<theodore_contract::TelemetryStatus, CommandError> {
        Err(not_ready())
    }
    /// Records the user's sharing choices and applies them to the sinks.
    async fn set_telemetry(
        &self,
        _req: theodore_contract::TelemetryChoice,
    ) -> Result<theodore_contract::TelemetryStatus, CommandError> {
        Err(not_ready())
    }
    /// Builds a problem report (redacted logs + app info) on disk.
    async fn report_problem(&self) -> Result<theodore_contract::ProblemReport, CommandError> {
        Err(not_ready())
    }
    /// Where a problem report issue would go, as whom, or why it can't.
    async fn issue_target(&self) -> Result<theodore_contract::IssueTarget, CommandError> {
        Err(not_ready())
    }
    /// Exactly the issue `submit_issue` would post for `req`.
    async fn preview_issue(
        &self,
        _req: theodore_contract::IssueRequest,
    ) -> Result<theodore_contract::IssuePreview, CommandError> {
        Err(not_ready())
    }
    /// Posts the problem report as a public GitHub issue.
    async fn submit_issue(
        &self,
        _req: theodore_contract::IssueRequest,
    ) -> Result<theodore_contract::ReportedIssue, CommandError> {
        Err(not_ready())
    }
    /// "Report this" / `/report`: a problem report about a chat, prefilled;
    /// the report window opens on it. Nothing is sent.
    async fn draft_report(
        &self,
        _req: theodore_contract::DraftReportRequest,
    ) -> Result<theodore_contract::ReportDraft, CommandError> {
        Err(not_ready())
    }
    /// A report's attached files, copied into one folder under the reports
    /// folder for the user to add on GitHub. Nothing is uploaded.
    async fn stage_report_files(
        &self,
        _attachments: Vec<String>,
    ) -> Result<theodore_contract::StagedReportFiles, CommandError> {
        Err(not_ready())
    }

    /// Settings → Sandbox (docs/sandbox.md); `None` outside sandbox mode.
    async fn sandbox_status(&self) -> Result<Option<SandboxStatus>, CommandError> {
        Ok(None)
    }
    /// Turns one sandbox fault on or off.
    async fn sandbox_set_fault(
        &self,
        _req: SandboxFaultRequest,
    ) -> Result<SandboxStatus, CommandError> {
        Err(not_sandbox())
    }
    /// Fires one scripted sandbox timeline event now.
    async fn sandbox_fire_event(&self, _id: String) -> Result<SandboxStatus, CommandError> {
        Err(not_sandbox())
    }

    // ── spaces (docs/spaces.md) ──────────────────────────────────────────

    /// Worktree + checkpoint ref at the base; sends `goal` as turn 1.
    async fn create_space(
        &self,
        _req: theodore_contract::CreateSpaceRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// New space's "From an issue" picker: the project's own open issues
    /// assigned to the viewer (`Capabilities::issues`; empty when the host
    /// doesn't support it).
    async fn project_issues(
        &self,
        _req: theodore_contract::ProjectIssuesRequest,
    ) -> Result<Vec<theodore_contract::SpaceIssue>, CommandError> {
        Err(not_ready())
    }
    /// Spaces of one project, or all.
    async fn list_spaces(
        &self,
        _project: Option<String>,
    ) -> Result<Vec<theodore_contract::Space>, CommandError> {
        Err(not_ready())
    }
    /// Starts one agent turn; returns the stored message id.
    async fn space_send(
        &self,
        _req: theodore_contract::SpaceSendRequest,
    ) -> Result<String, CommandError> {
        Err(not_ready())
    }
    /// "Send raw": a message with a key in it, as typed, once (after a
    /// second confirmation); a space on another computer always redacts.
    async fn space_send_raw(
        &self,
        _req: theodore_contract::SpaceSendRequest,
    ) -> Result<String, CommandError> {
        Err(not_ready())
    }
    /// "Send now": into the running turn, or queued like `space_send`.
    async fn space_send_now(
        &self,
        _req: theodore_contract::SpaceSendRequest,
    ) -> Result<String, CommandError> {
        Err(not_ready())
    }
    /// Send / Cancel / Edit on a queued message.
    async fn space_queued(
        &self,
        _req: theodore_contract::SpaceQueuedRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn space_stop(&self, _space: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Stop on one background task (docs/spaces.md "Background tasks").
    async fn space_stop_task(&self, _space: String, _task: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Skills a space's chat runs with `/<id>`: yours and the worktree's.
    async fn space_skills(&self, _space: String) -> Result<Vec<SkillInfo>, CommandError> {
        Err(not_ready())
    }
    /// Opens (or refreshes) the space's branch review.
    async fn space_review(
        &self,
        _req: theodore_contract::SpaceReviewRequest,
    ) -> Result<OpenPrResponse, CommandError> {
        Err(not_ready())
    }
    async fn archive_space(&self, _space: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Open PR / Push / Merge locally / Keep as branch.
    async fn ship_space(
        &self,
        _req: theodore_contract::ShipSpaceRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Merges the space's PR: default method, auto-merge when blocked.
    async fn merge_space(
        &self,
        _req: theodore_contract::MergeSpaceRequest,
    ) -> Result<theodore_contract::MergeSpaceResult, CommandError> {
        Err(not_ready())
    }
    /// The space page's poll of its PR's checks (one conditional fetch).
    async fn refresh_space_pr(&self, _space: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Continue after merge: a new branch on the base's fresh tip.
    async fn continue_space(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Undo last turn: back to the previous checkpoint (docs/spaces.md §7).
    async fn undo_space_turn(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// "Start fresh with summary": the next turn starts a new agent session
    /// seeded with a summary (docs/spaces.md "Context window").
    async fn fresh_space_session(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// "Back to here": the space back to right after a turn; later turns
    /// undone (docs/spaces.md §3).
    async fn rewind_space(
        &self,
        _req: theodore_contract::RewindSpaceRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Revert one file of the space's diff to the base or to before the
    /// last turn, as an undoable entry (docs/spaces.md §3).
    async fn revert_space_file(
        &self,
        _req: theodore_contract::RevertSpaceFileRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Recreates an archived space's worktree from its checkpoint ref.
    async fn unarchive_space(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Pin/unpin a space: pinned ones sort first (docs/spaces.md §3).
    async fn set_space_pinned(
        &self,
        _req: theodore_contract::SetSpacePinnedRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Every agent account with its sign-in and latest usage limit
    /// (docs/plan.md "Agent accounts and limits").
    async fn agent_accounts(
        &self,
    ) -> Result<Vec<theodore_contract::AgentAccountStatus>, CommandError> {
        Err(not_ready())
    }
    async fn add_agent_account(
        &self,
        _req: theodore_contract::AddAgentAccountRequest,
    ) -> Result<theodore_contract::AgentAccountStatus, CommandError> {
        Err(not_ready())
    }
    async fn remove_agent_account(
        &self,
        _req: theodore_contract::AgentAccountRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// One account's row again; `recheck` checks its sign-in anew.
    async fn check_agent_account(
        &self,
        _req: theodore_contract::AgentAccountRequest,
    ) -> Result<theodore_contract::AgentAccountStatus, CommandError> {
        Err(not_ready())
    }
    /// "Continue now" on a space paused for usage limits.
    async fn space_pause_continue(
        &self,
        _req: theodore_contract::SpacePauseRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// "Cancel" on a space paused for usage limits.
    async fn space_pause_cancel(
        &self,
        _req: theodore_contract::SpacePauseRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// What a space's next turn runs with, for that space only.
    async fn set_space_settings(
        &self,
        _req: theodore_contract::SetSpaceSettingsRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// The skills a new space of this project would see (New space's `/`).
    async fn project_skills(&self, _project: String) -> Result<Vec<SkillInfo>, CommandError> {
        Err(not_ready())
    }
    /// "Send to agent": review threads / drafts / findings as the next turn.
    async fn space_send_feedback(
        &self,
        _req: theodore_contract::SpaceFeedbackRequest,
    ) -> Result<String, CommandError> {
        Err(not_ready())
    }
    /// Commits the space's base has that it doesn't (no network).
    async fn space_base_status(
        &self,
        _space: String,
    ) -> Result<theodore_contract::SpaceBaseStatus, CommandError> {
        Err(not_ready())
    }
    /// Update from base: merge the base's tip into the space (or complete
    /// the merge being resolved).
    async fn update_space_from_base(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Abort the update from base being resolved.
    async fn abort_space_update(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// "Fix with agent": the space PR's failing checks' logs as the next
    /// turn (docs/spaces.md "Fix CI").
    async fn space_fix_ci(
        &self,
        _req: theodore_contract::SpaceFixCiRequest,
    ) -> Result<String, CommandError> {
        Err(not_ready())
    }
    /// Approve on a plan card: the next turn implements the plan.
    async fn approve_space_plan(&self, _space: String) -> Result<String, CommandError> {
        Err(not_ready())
    }
    /// Your answers to the agent's `ask_user` questions.
    async fn answer_space_question(
        &self,
        _req: theodore_contract::SpaceAnswerRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// The value for a `secret_request` card: into the keychain, or "Use
    /// once" in memory.
    async fn answer_space_secret(
        &self,
        _req: theodore_contract::SpaceSecretAnswer,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// The composer's "Store as secret instead": a project secret from the
    /// space's composer, here or on the space's computer.
    async fn put_space_secret(
        &self,
        _space: String,
        _name: String,
        _value: String,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// The secrets that apply to a project (and a space): names and
    /// scopes, never a value.
    async fn list_secrets(
        &self,
        _project: String,
        _space: Option<String>,
    ) -> Result<Vec<theodore_contract::SecretEntry>, CommandError> {
        Err(not_ready())
    }
    /// Adds or replaces a secret of a scope.
    async fn set_secret(
        &self,
        _scope: theodore_contract::SecretScope,
        _project: String,
        _space: Option<String>,
        _name: String,
        _value: String,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Deletes a secret of a scope.
    async fn delete_secret(
        &self,
        _scope: theodore_contract::SecretScope,
        _project: String,
        _space: Option<String>,
        _name: String,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// "Mirror into `<folder>`": on fresh, or resuming a paused one.
    async fn mirror_space(&self, _space: String) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// "Sync now": re-syncs a mirrored space into its folder by hand.
    async fn sync_mirror(&self, _space: String) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// "Mirror off": restores the folder, refused (unless `discard`) if it
    /// was edited meanwhile.
    async fn unmirror_space(
        &self,
        _req: theodore_contract::UnmirrorSpaceRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    // ── project config (docs/config.md) ──────────────────────────────────

    /// What a space runs, where each command comes from, trust.
    async fn space_config(
        &self,
        _space: String,
    ) -> Result<theodore_contract::SpaceConfigView, CommandError> {
        Err(not_ready())
    }
    /// "Run commands from this repo?": Allow / Not now.
    async fn space_trust(
        &self,
        _req: theodore_contract::SpaceTrustRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Retry a failed setup, or continue without it.
    async fn space_setup(
        &self,
        _req: theodore_contract::SpaceSetupRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// "Set up with agent": no `spaces:` commands yet — ask the space's
    /// agent to look at the repo and write them.
    async fn space_setup_assist(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// "Fix with agent": setup failed — ask the agent to fix the cause.
    async fn space_fix_setup(
        &self,
        _space: String,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// Starts or stops the space's `run` command.
    async fn space_run(
        &self,
        _req: theodore_contract::SpaceRunRequest,
    ) -> Result<theodore_contract::Space, CommandError> {
        Err(not_ready())
    }
    /// The last lines of the space's commands.
    async fn space_logs(
        &self,
        _space: String,
    ) -> Result<Vec<theodore_contract::SpaceLogLine>, CommandError> {
        Err(not_ready())
    }
    /// Starts a terminal in the space's worktree (docs/spaces.md "Terminal").
    async fn open_space_terminal(
        &self,
        _req: OpenTerminalRequest,
    ) -> Result<SpaceTerminalInfo, CommandError> {
        Err(not_ready())
    }
    /// Bytes typed or pasted into it.
    async fn write_space_terminal(&self, _req: WriteTerminalRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// A new size in cells.
    async fn resize_space_terminal(&self, _req: ResizeTerminalRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Kills its shell.
    async fn close_space_terminal(&self, _terminal: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// The space's open (or just-exited) terminals, with scrollback to seed
    /// `xterm.js`.
    async fn list_space_terminals(
        &self,
        _space: String,
    ) -> Result<Vec<SpaceTerminalInfo>, CommandError> {
        Err(not_ready())
    }
    /// `@terminal` in the composer: the space's most recently active
    /// terminal's last lines, `None` when it has none open.
    async fn space_terminal_mention(
        &self,
        _space: String,
    ) -> Result<Option<TerminalMention>, CommandError> {
        Err(not_ready())
    }
    /// A project's merged config, with each value's file.
    async fn project_config(
        &self,
        _project: String,
    ) -> Result<theodore_contract::EffectiveConfig, CommandError> {
        Err(not_ready())
    }
    /// `~/.theodore/config.yaml`: path and whether it exists.
    async fn global_config(&self) -> Result<theodore_contract::GlobalConfigInfo, CommandError> {
        Err(not_ready())
    }
    /// Project settings → Languages: each language of a project (docs/code-intel.md §9).
    async fn code_intel_status(
        &self,
        _project: String,
    ) -> Result<theodore_contract::CodeIntelStatus, CommandError> {
        Err(not_ready())
    }
    /// Downloads a language's grammar and server.
    async fn code_intel_install(&self, _language: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Project settings → Languages: a project's language servers in reviews / in spaces.
    async fn code_intel_set_lsp(
        &self,
        _req: theodore_contract::CodeIntelLspRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// No to an install suggestion; remembered.
    async fn code_intel_decline(&self, _language: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Project settings → Languages → Remove: deletes a language's server and
    /// grammar.
    async fn code_intel_remove(&self, _language: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Hover in a PR's diff.
    async fn code_intel_hover(
        &self,
        _req: theodore_contract::CodeHoverRequest,
    ) -> Result<Option<theodore_contract::CodeHover>, CommandError> {
        Err(not_ready())
    }
    /// Same, created from a commented template when missing.
    async fn ensure_global_config(
        &self,
    ) -> Result<theodore_contract::GlobalConfigInfo, CommandError> {
        Err(not_ready())
    }
    /// Settings → Projects → Config: each layer's file and YAML generated
    /// from the project's settings.
    async fn config_draft(
        &self,
        _project: String,
    ) -> Result<theodore_contract::ConfigDraft, CommandError> {
        Err(not_ready())
    }
    /// The editor's text checked (problems with lines) and previewed.
    async fn check_config(
        &self,
        _req: theodore_contract::CheckConfigRequest,
    ) -> Result<theodore_contract::ConfigCheck, CommandError> {
        Err(not_ready())
    }
    /// Saves the editor's text to a layer (a host repo through a PR).
    async fn save_config(
        &self,
        _req: theodore_contract::SaveConfigRequest,
    ) -> Result<theodore_contract::SaveConfigResult, CommandError> {
        Err(not_ready())
    }
    /// Theodore account (plan "Theodore account"): signed in or out, and
    /// whether the feature is configured at all.
    async fn account_status(&self) -> Result<AccountStatus, CommandError>;
    /// Starts a browser (PKCE; loopback or app URL scheme redirect) or
    /// device-code sign-in.
    async fn account_sign_in_start(
        &self,
        req: AccountSignInRequest,
    ) -> Result<AccountSignInStart, CommandError>;
    /// The outcome of the sign-in in progress (one device-code poll).
    async fn account_sign_in_poll(&self) -> Result<AccountSignInState, CommandError>;
    /// Drops the sign-in in progress (frees the loopback port).
    async fn account_sign_in_cancel(&self) -> Result<(), CommandError>;
    async fn account_sign_out(&self) -> Result<AccountStatus, CommandError>;
    /// Finishes a sign-in that reported `choose_organization`, in one of
    /// the offered organizations. Allowed signed out.
    async fn account_sign_in_choose_organization(
        &self,
        _organization_id: String,
    ) -> Result<AccountSignInState, CommandError> {
        Err(not_ready())
    }
    /// Moves the session to another of the user's organizations. On error
    /// the session is untouched.
    async fn account_switch_organization(
        &self,
        _organization_id: String,
    ) -> Result<AccountStatus, CommandError> {
        Err(not_ready())
    }
    /// The signed-in user's organizations (from the Theodore cloud).
    async fn account_organizations(
        &self,
    ) -> Result<Vec<theodore_contract::AccountOrganization>, CommandError> {
        Err(not_ready())
    }
    /// Teams: the team as known now (cached; no network call).
    async fn team_view(&self) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Asks the cloud for the team's state now (window focus).
    async fn team_refresh(&self) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Creates a team org and switches to it.
    async fn team_create(
        &self,
        _req: theodore_contract::TeamCreateRequest,
    ) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Leaves the team org, back to the personal one.
    async fn team_leave(&self) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Members, invites and seats.
    async fn team_members(&self) -> Result<theodore_contract::TeamMembers, CommandError> {
        Err(not_ready())
    }
    /// Invites someone by email (admins).
    async fn team_invite(
        &self,
        _req: theodore_contract::TeamInviteRequest,
    ) -> Result<theodore_contract::TeamInvite, CommandError> {
        Err(not_ready())
    }
    /// Revokes an invite (admins).
    async fn team_revoke_invite(&self, _id: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Changes a member's role (admins).
    async fn team_set_role(
        &self,
        _req: theodore_contract::TeamSetRoleRequest,
    ) -> Result<theodore_contract::TeamMember, CommandError> {
        Err(not_ready())
    }
    /// Removes a member (admins); one's own id leaves.
    async fn team_remove_member(&self, _user_id: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// The team inbox's repos (admins).
    async fn team_set_repos(
        &self,
        _repos: Vec<String>,
    ) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Assigns a PR's reviewer: a member or an agent review.
    async fn team_assign(
        &self,
        _req: theodore_contract::TeamAssignRequest,
    ) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Adds or edits an org skill (admins).
    async fn team_put_skill(
        &self,
        _req: theodore_contract::TeamSkillRequest,
    ) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Deletes an org skill (admins).
    async fn team_delete_skill(
        &self,
        _name: String,
    ) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// The org config checked with the app's own parser.
    async fn team_check_config(
        &self,
        _yaml: String,
    ) -> Result<theodore_contract::TeamConfigCheck, CommandError> {
        Err(not_ready())
    }
    /// Saves the org config; `None` clears it (admins).
    async fn team_set_config(
        &self,
        _yaml: Option<String>,
    ) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// Saves the org's policy (admins).
    async fn team_set_policy(
        &self,
        _policy: theodore_contract::TeamPolicy,
    ) -> Result<theodore_contract::TeamView, CommandError> {
        Err(not_ready())
    }
    /// A page of the org's audit (members: their own rows).
    async fn team_audit(
        &self,
        _query: theodore_contract::AuditQuery,
    ) -> Result<theodore_contract::AuditPage, CommandError> {
        Err(not_ready())
    }
    /// The team repos' open PRs, read with this member's host token.
    async fn team_inbox(&self) -> Result<Vec<theodore_contract::TeamRepoPrs>, CommandError> {
        Err(not_ready())
    }
    /// Every audit row matching `query` as a CSV or JSON file's bytes.
    async fn team_audit_export(
        &self,
        _req: theodore_contract::TeamAuditExportRequest,
    ) -> Result<Vec<u8>, CommandError> {
        Err(not_ready())
    }
    /// Every account signed in here, their organizations listed again
    /// (docs/cloud.md "Several accounts").
    async fn account_accounts(&self) -> Result<AccountStatus, CommandError> {
        Err(not_ready())
    }
    /// Makes another signed-in account active, in one of its organizations.
    async fn account_switch(
        &self,
        _req: theodore_contract::AccountSwitchRequest,
    ) -> Result<AccountStatus, CommandError> {
        Err(not_ready())
    }
    /// Signs one account out; the next one becomes active.
    async fn account_sign_out_of(&self, _user_id: String) -> Result<AccountStatus, CommandError> {
        Err(not_ready())
    }
    /// Deletes the active account in the cloud, then signs it out here.
    async fn account_delete(&self) -> Result<AccountStatus, CommandError> {
        Err(not_ready())
    }
    /// The active account's organization's plan and usage; `None` hides it.
    async fn account_plan(&self) -> Result<Option<theodore_contract::AccountPlan>, CommandError> {
        Err(not_ready())
    }
    /// A billing portal URL for the active account's organization.
    async fn account_billing_portal(&self) -> Result<String, CommandError> {
        Err(not_ready())
    }
    /// Settings → Cloud: the agents with a token in the cloud's vault.
    async fn cloud_secrets(&self) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
        Err(not_ready())
    }
    /// Stores (or replaces) one agent's token in the cloud.
    async fn cloud_secret_put(
        &self,
        _req: theodore_contract::CloudSecretPutRequest,
    ) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
        Err(not_ready())
    }
    /// Forgets one agent's token in the cloud.
    async fn cloud_secret_remove(
        &self,
        _agent: String,
    ) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
        Err(not_ready())
    }
    /// Links this computer's GitHub account for cloud spaces.
    async fn cloud_github_link(
        &self,
    ) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
        Err(not_ready())
    }
    /// Forgets the linked GitHub account.
    async fn cloud_github_unlink(
        &self,
    ) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
        Err(not_ready())
    }
    /// A `theodore://callback?…` sign-in redirect the OS opened the app
    /// with. Not a command: the shell's URL-scheme handler calls it. `true`
    /// when it belonged to the sign-in in progress (signed in or failed),
    /// `false` when ignored.
    async fn account_sign_in_callback(&self, _url: String) -> bool {
        false
    }
    /// Fleet (docs/fleet.md): this device's settings, connection and the
    /// user's devices.
    async fn fleet_status(&self) -> Result<theodore_contract::FleetStatus, CommandError> {
        Err(not_ready())
    }
    async fn fleet_set_settings(
        &self,
        _req: theodore_contract::FleetSettingsRequest,
    ) -> Result<theodore_contract::FleetStatus, CommandError> {
        Err(not_ready())
    }
    /// Pins (or unpins) a device's key on this device: the one compared.
    async fn fleet_trust_device(
        &self,
        _req: theodore_contract::FleetTrustRequest,
    ) -> Result<theodore_contract::FleetStatus, CommandError> {
        Err(not_ready())
    }
    /// Answers "Move these N spaces to <device>?" (docs/fleet.md "Hub reset").
    async fn fleet_rehome(
        &self,
        _device_id: String,
        _accept: bool,
    ) -> Result<theodore_contract::FleetStatus, CommandError> {
        Err(not_ready())
    }
    /// Removes another of the user's devices from the fleet.
    async fn fleet_remove_device(
        &self,
        _device_id: String,
    ) -> Result<theodore_contract::FleetStatus, CommandError> {
        Err(not_ready())
    }
    /// Sends this device's spaces' questions to a trusted phone or web app
    /// (a signed delegation), or stops.
    async fn fleet_delegate(
        &self,
        _device_id: String,
        _on: bool,
    ) -> Result<theodore_contract::FleetStatus, CommandError> {
        Err(not_ready())
    }
    /// Starts a space on another device; tracked as `starting`.
    async fn fleet_start_space(
        &self,
        _req: theodore_contract::FleetStartRequest,
        _machine: Option<theodore_contract::FleetMachineSize>,
    ) -> Result<theodore_contract::FleetRemoteSpace, CommandError> {
        Err(not_ready())
    }
    async fn fleet_send(
        &self,
        _req: theodore_contract::FleetSendRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn fleet_stop(&self, _space: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn fleet_answer(
        &self,
        _req: theodore_contract::FleetAnswerRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Spaces started from here, and hosted here for other devices.
    async fn fleet_spaces(&self) -> Result<Vec<theodore_contract::FleetRemoteSpace>, CommandError> {
        Err(not_ready())
    }
    async fn fleet_space_lines(
        &self,
        _space: String,
        _since: u64,
    ) -> Result<Vec<theodore_contract::FleetSpaceLine>, CommandError> {
        Err(not_ready())
    }
    /// Whether you're at this device: where questions go.
    async fn fleet_presence(
        &self,
        _req: theodore_contract::FleetPresenceRequest,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// A space's composer draft for the user's other devices
    /// (docs/fleet.md "Drafts"); `false`: not sent, the UI tries again.
    async fn fleet_draft_put(
        &self,
        _req: theodore_contract::FleetDraftPut,
    ) -> Result<bool, CommandError> {
        Ok(false)
    }
    /// Requests from Claude via the cloud waiting for Allow / Deny here.
    async fn fleet_confirms(&self) -> Result<Vec<theodore_contract::FleetConfirm>, CommandError> {
        Err(not_ready())
    }
    /// Allow or Deny a waiting request.
    async fn fleet_confirm(
        &self,
        _req: theodore_contract::FleetConfirmAnswer,
    ) -> Result<(), CommandError> {
        Err(not_ready())
    }
    /// Auto mode for a Claude via cloud device, here or on another
    /// computer.
    async fn fleet_set_auto(
        &self,
        _req: theodore_contract::FleetAutoRequest,
    ) -> Result<theodore_contract::FleetStatus, CommandError> {
        Err(not_ready())
    }
    async fn automation_status(&self) -> Result<theodore_contract::AutomationStatus, CommandError> {
        Err(not_ready())
    }
    async fn automation_connect(
        &self,
        _provider: theodore_contract::AutomationProvider,
    ) -> Result<String, CommandError> {
        Err(not_ready())
    }
    async fn automation_disconnect(
        &self,
        _req: theodore_contract::AutomationDisconnectRequest,
    ) -> Result<theodore_contract::AutomationStatus, CommandError> {
        Err(not_ready())
    }
    async fn automation_repos(
        &self,
    ) -> Result<Vec<theodore_contract::AutomationRepo>, CommandError> {
        Err(not_ready())
    }
    async fn automation_set_repo(
        &self,
        _req: theodore_contract::AutomationRepoRequest,
    ) -> Result<theodore_contract::AutomationRepo, CommandError> {
        Err(not_ready())
    }
    async fn automation_schedules(
        &self,
    ) -> Result<Vec<theodore_contract::AutomationSchedule>, CommandError> {
        Err(not_ready())
    }
    async fn automation_save_schedule(
        &self,
        _req: theodore_contract::AutomationScheduleRequest,
    ) -> Result<theodore_contract::AutomationSchedule, CommandError> {
        Err(not_ready())
    }
    async fn automation_delete_schedule(&self, _id: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn automation_runs(
        &self,
        _limit: u32,
    ) -> Result<Vec<theodore_contract::AutomationRun>, CommandError> {
        Err(not_ready())
    }
    async fn automation_stop_run(&self, _id: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn automation_set_local(
        &self,
        _on: bool,
    ) -> Result<theodore_contract::AutomationStatus, CommandError> {
        Err(not_ready())
    }
}

fn not_sandbox() -> CommandError {
    CommandError {
        code: "invalid".into(),
        message: "not running in sandbox mode".into(),
    }
}

/// Placeholder `CoreApi` mounted before `theodore-app` is wired in. Every
/// command rejects with `{code: "not_ready"}`.
pub struct NotReadyCoreApi;

#[async_trait]
impl CoreApi for NotReadyCoreApi {
    async fn bootstrap(&self, _scope: BootstrapScope) -> Result<Bootstrap, CommandError> {
        Err(not_ready())
    }
    async fn catch_up(&self, _since: u64) -> Result<SyncFrame, CommandError> {
        Err(not_ready())
    }
    async fn transact(&self, _tx: Transaction) -> Result<TransactionResult, CommandError> {
        Err(not_ready())
    }
    async fn open_pr(&self, _req: OpenPrRequest) -> Result<OpenPrResponse, CommandError> {
        Err(not_ready())
    }
    async fn get_revision(&self, _req: RevisionRequest) -> Result<Revision, CommandError> {
        Err(not_ready())
    }
    async fn whitespace_changes(
        &self,
        _req: RevisionRequest,
    ) -> Result<Vec<theodore_domain::whitespace::WhitespaceHunk>, CommandError> {
        Err(not_ready())
    }
    async fn get_file(&self, _req: FileRequest) -> Result<Option<String>, CommandError> {
        Err(not_ready())
    }
    async fn regroup(&self, _pr: PrId) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn run_skill(&self, _req: RunSkillRequest) -> Result<String, CommandError> {
        Err(not_ready())
    }
    async fn ask(&self, _req: AskRequest) -> Result<String, CommandError> {
        Err(not_ready())
    }
    async fn save_attachment(
        &self,
        _req: theodore_contract::SaveAttachmentRequest,
    ) -> Result<theodore_contract::Attachment, CommandError> {
        Err(not_ready())
    }
    async fn attachment_data(&self, _id: String) -> Result<String, CommandError> {
        Err(not_ready())
    }
    async fn tool_payload(
        &self,
        _run: String,
        _call: String,
    ) -> Result<Option<theodore_contract::ToolPayload>, CommandError> {
        Err(not_ready())
    }
    async fn cancel_run(&self, _run: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn submit_review(&self, _req: SubmitReviewRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn detect_agents(&self, _recheck: bool) -> Result<Vec<AgentStatus>, CommandError> {
        Err(not_ready())
    }
    async fn agent_models(&self, _agent: AgentId) -> Result<Vec<AgentModel>, CommandError> {
        Ok(Vec::new())
    }
    async fn app_info(&self) -> Result<AppInfo, CommandError> {
        Err(not_ready())
    }
    async fn check_update(&self) -> Result<Option<UpdateInfo>, CommandError> {
        Err(not_ready())
    }
    async fn install_update(&self) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn refresh_inbox(&self) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn viewer(&self) -> Result<Person, CommandError> {
        Err(not_ready())
    }
    async fn host_status(&self) -> Result<HostAuthStatus, CommandError> {
        Err(not_ready())
    }
    async fn host_status_for(&self, _host: HostKind) -> Result<HostAuthStatus, CommandError> {
        Err(not_ready())
    }
    async fn set_host_token(&self, _req: SetTokenRequest) -> Result<HostAuthStatus, CommandError> {
        Err(not_ready())
    }
    async fn reply_thread(&self, _req: ReplyRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn resolve_thread(&self, _req: ResolveRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn list_skills(&self, _pr: Option<PrId>) -> Result<Vec<SkillInfo>, CommandError> {
        Err(not_ready())
    }
    async fn delegate_task(&self, _req: DelegateRequest) -> Result<String, CommandError> {
        Err(not_ready())
    }
    async fn decide_task(&self, _req: TaskDecision) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn list_host_repos(&self) -> Result<Vec<HostRepo>, CommandError> {
        Err(not_ready())
    }
    async fn add_project(&self, _req: AddProjectRequest) -> Result<Project, CommandError> {
        Err(not_ready())
    }
    async fn remove_project(&self, _id: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn refresh_project(&self, _id: String) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn list_branches(&self, _project: String) -> Result<Vec<LocalBranch>, CommandError> {
        Err(not_ready())
    }
    async fn open_branch(&self, _req: OpenBranchRequest) -> Result<OpenPrResponse, CommandError> {
        Err(not_ready())
    }
    async fn merge_info(&self, _pr: PrId) -> Result<MergeInfo, CommandError> {
        Err(not_ready())
    }
    async fn merge_pr(&self, _req: MergeRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn assignable_users(&self, _pr: PrId) -> Result<Vec<Person>, CommandError> {
        Err(not_ready())
    }
    async fn set_reviewers(&self, _req: ReviewersRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn set_draft(&self, _req: DraftStateRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn update_branch(&self, _pr: PrId) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn react(&self, _req: ReactRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn edit_comment(&self, _req: EditCommentRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn commit_suggestions(&self, _req: CommitSuggestionsRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn get_skill(&self, _id: String, _pr: Option<PrId>) -> Result<SkillBody, CommandError> {
        Err(not_ready())
    }
    async fn save_skill(&self, _req: SaveSkillRequest) -> Result<SkillInfo, CommandError> {
        Err(not_ready())
    }
    async fn interdiff(&self, _req: InterdiffRequest) -> Result<Vec<InterdiffEntry>, CommandError> {
        Err(not_ready())
    }
    async fn login_start(&self) -> Result<DeviceLogin, CommandError> {
        Err(not_ready())
    }
    async fn login_poll(&self) -> Result<LoginState, CommandError> {
        Err(not_ready())
    }
    async fn rerun_check(&self, _req: RerunCheckRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn triage(&self, _req: TriageRequest) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn set_linear_token(
        &self,
        _req: SetLinearTokenRequest,
    ) -> Result<LinearStatus, CommandError> {
        Err(not_ready())
    }
    async fn linear_status(&self) -> Result<LinearStatus, CommandError> {
        Err(not_ready())
    }
    async fn linear_issues(
        &self,
        _req: LinearIssuesRequest,
    ) -> Result<Vec<LinearIssue>, CommandError> {
        Err(not_ready())
    }
    async fn find_symbol(&self, _req: FindSymbolRequest) -> Result<Vec<SymbolHit>, CommandError> {
        Err(not_ready())
    }
    async fn get_blob(&self, _req: GetBlobRequest) -> Result<BlobResponse, CommandError> {
        Err(not_ready())
    }
    async fn file_preview(
        &self,
        _req: FilePreviewRequest,
    ) -> Result<FilePreviewAnswer, CommandError> {
        Err(not_ready())
    }
    async fn conflicts(&self, _pr: PrId) -> Result<Vec<ConflictFile>, CommandError> {
        Err(not_ready())
    }
    async fn project_working_state(
        &self,
        _project: String,
    ) -> Result<theodore_contract::ProjectWorkingState, CommandError> {
        Err(not_ready())
    }
    async fn close_branch_review(&self, _pr: PrId) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn account_status(&self) -> Result<AccountStatus, CommandError> {
        Err(not_ready())
    }
    async fn account_sign_in_start(
        &self,
        _req: AccountSignInRequest,
    ) -> Result<AccountSignInStart, CommandError> {
        Err(not_ready())
    }
    async fn account_sign_in_poll(&self) -> Result<AccountSignInState, CommandError> {
        Err(not_ready())
    }
    async fn account_sign_in_cancel(&self) -> Result<(), CommandError> {
        Err(not_ready())
    }
    async fn account_sign_out(&self) -> Result<AccountStatus, CommandError> {
        Err(not_ready())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn not_ready_rejects_with_the_expected_code() {
        let core = NotReadyCoreApi;
        let err = core.app_info().await.unwrap_err();
        assert_eq!(err.code, "not_ready");

        let err = core.bootstrap(BootstrapScope::Global).await.unwrap_err();
        assert_eq!(err.code, "not_ready");
    }

    #[tokio::test]
    async fn default_methods_are_safe_before_the_core_is_wired_up() {
        let core = NotReadyCoreApi;
        assert_eq!(core.update_channel().await, "stable");
        assert_eq!(core.running_turns().await, 0);
        assert!(!core.outbox_pending().await);
        assert_eq!(
            core.pause_for_restart(RestartReason::Quit).await,
            RestartPaused::default()
        );
    }
}
