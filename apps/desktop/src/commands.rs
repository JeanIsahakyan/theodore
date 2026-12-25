//! Tauri commands (`.context/commands.md`). Each is a thin wrapper around
//! `State<Arc<dyn CoreApi>>`; argument names match the contract exactly so
//! the generated TS bindings line up with `ui/src/core/transport.ts`.

use std::sync::Arc;

use tauri::{AppHandle, State};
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
use theodore_domain::whitespace::WhitespaceHunk;
use theodore_domain::{AgentId, HostKind, HostRepo, Person, PrId, Revision};

use crate::core_api::CoreApi;
use crate::updater;

#[tauri::command]
#[specta::specta]
pub async fn bootstrap(
    op: crate::op::Op,
    scope: BootstrapScope,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Bootstrap, CommandError> {
    op.run(async move { core.bootstrap(scope).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn catch_up(
    op: crate::op::Op,
    since: u64,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<SyncFrame, CommandError> {
    op.run(async move { core.catch_up(since).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn transact(
    op: crate::op::Op,
    tx: Transaction,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<TransactionResult, CommandError> {
    op.run(async move { core.transact(tx).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn open_pr(
    op: crate::op::Op,
    req: OpenPrRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<OpenPrResponse, CommandError> {
    op.run(async move { core.open_pr(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_revision(
    op: crate::op::Op,
    req: RevisionRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Revision, CommandError> {
    op.run(async move { core.get_revision(req).await }).await
}

/// "Hide whitespace": the revision's whitespace-only lines (plan §4).
#[tauri::command]
#[specta::specta]
pub async fn whitespace_changes(
    op: crate::op::Op,
    req: RevisionRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<WhitespaceHunk>, CommandError> {
    op.run(async move { core.whitespace_changes(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn get_file(
    op: crate::op::Op,
    req: FileRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<String>, CommandError> {
    op.run(async move { core.get_file(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn regroup(
    op: crate::op::Op,
    pr: PrId,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.regroup(pr).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn run_skill(
    op: crate::op::Op,
    req: RunSkillRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.run_skill(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn ask(
    op: crate::op::Op,
    req: AskRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.ask(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn save_attachment(
    op: crate::op::Op,
    req: theodore_contract::SaveAttachmentRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Attachment, CommandError> {
    op.run(async move { core.save_attachment(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn attachment_data(
    op: crate::op::Op,
    id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.attachment_data(id).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn tool_payload(
    op: crate::op::Op,
    run: String,
    call: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<theodore_contract::ToolPayload>, CommandError> {
    op.run(async move { core.tool_payload(run, call).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn cancel_run(
    op: crate::op::Op,
    run: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.cancel_run(run).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn submit_review(
    op: crate::op::Op,
    req: SubmitReviewRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.submit_review(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn detect_agents(
    op: crate::op::Op,
    recheck: Option<bool>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<AgentStatus>, CommandError> {
    op.run(async move { core.detect_agents(recheck.unwrap_or(false)).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn agent_models(
    op: crate::op::Op,
    agent: AgentId,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<AgentModel>, CommandError> {
    op.run(async move { core.agent_models(agent).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn refresh_inbox(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.refresh_inbox().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn viewer(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Person, CommandError> {
    op.run(async move { core.viewer().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn host_status(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<HostAuthStatus, CommandError> {
    op.run(async move { core.host_status().await }).await
}

/// Connection state of a non-primary host (GitLab, Bitbucket).
#[tauri::command]
#[specta::specta]
pub async fn host_status_for(
    op: crate::op::Op,
    host: HostKind,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<HostAuthStatus, CommandError> {
    op.run(async move { core.host_status_for(host).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn set_host_token(
    op: crate::op::Op,
    req: SetTokenRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<HostAuthStatus, CommandError> {
    op.run(async move { core.set_host_token(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn reply_thread(
    op: crate::op::Op,
    req: ReplyRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.reply_thread(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn resolve_thread(
    op: crate::op::Op,
    req: ResolveRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.resolve_thread(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn list_skills(
    op: crate::op::Op,
    pr: Option<PrId>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<SkillInfo>, CommandError> {
    op.run(async move { core.list_skills(pr).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn delegate_task(
    op: crate::op::Op,
    req: DelegateRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.delegate_task(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn decide_task(
    op: crate::op::Op,
    req: TaskDecision,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.decide_task(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn list_host_repos(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<HostRepo>, CommandError> {
    op.run(async move { core.list_host_repos().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn add_project(
    op: crate::op::Op,
    req: AddProjectRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Project, CommandError> {
    op.run(async move { core.add_project(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn remove_project(
    op: crate::op::Op,
    id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.remove_project(id).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn refresh_project(
    op: crate::op::Op,
    id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.refresh_project(id).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn list_branches(
    op: crate::op::Op,
    project: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<LocalBranch>, CommandError> {
    op.run(async move { core.list_branches(project).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn open_branch(
    op: crate::op::Op,
    req: OpenBranchRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<OpenPrResponse, CommandError> {
    op.run(async move { core.open_branch(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn merge_info(
    op: crate::op::Op,
    pr: PrId,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<MergeInfo, CommandError> {
    op.run(async move { core.merge_info(pr).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn merge_pr(
    op: crate::op::Op,
    req: MergeRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.merge_pr(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn assignable_users(
    op: crate::op::Op,
    pr: PrId,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<Person>, CommandError> {
    op.run(async move { core.assignable_users(pr).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn set_reviewers(
    op: crate::op::Op,
    req: ReviewersRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.set_reviewers(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn set_draft(
    op: crate::op::Op,
    req: DraftStateRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.set_draft(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn update_branch(
    op: crate::op::Op,
    pr: PrId,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.update_branch(pr).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn react(
    op: crate::op::Op,
    req: ReactRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.react(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn edit_comment(
    op: crate::op::Op,
    req: EditCommentRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.edit_comment(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn commit_suggestions(
    op: crate::op::Op,
    req: CommitSuggestionsRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.commit_suggestions(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn get_skill(
    op: crate::op::Op,
    id: String,
    pr: Option<PrId>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<SkillBody, CommandError> {
    op.run(async move { core.get_skill(id, pr).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn save_skill(
    op: crate::op::Op,
    req: SaveSkillRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<SkillInfo, CommandError> {
    op.run(async move { core.save_skill(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn interdiff(
    op: crate::op::Op,
    req: InterdiffRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<InterdiffEntry>, CommandError> {
    op.run(async move { core.interdiff(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn rerun_check(
    op: crate::op::Op,
    req: RerunCheckRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.rerun_check(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn login_start(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<DeviceLogin, CommandError> {
    op.run(async move { core.login_start().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn login_poll(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<LoginState, CommandError> {
    op.run(async move { core.login_poll().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn triage(
    op: crate::op::Op,
    req: TriageRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.triage(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn set_linear_token(
    op: crate::op::Op,
    req: SetLinearTokenRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<LinearStatus, CommandError> {
    op.run(async move { core.set_linear_token(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn linear_status(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<LinearStatus, CommandError> {
    op.run(async move { core.linear_status().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn linear_issues(
    op: crate::op::Op,
    req: LinearIssuesRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<LinearIssue>, CommandError> {
    op.run(async move { core.linear_issues(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn find_symbol(
    op: crate::op::Op,
    req: FindSymbolRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<SymbolHit>, CommandError> {
    op.run(async move { core.find_symbol(req).await }).await
}

/// Native folder picker for the Add project dialog. Runs on a background
/// thread: the dialog plugin's blocking call would otherwise stall the
/// async runtime until the user picks a folder or cancels.
#[tauri::command]
#[specta::specta]
pub async fn pick_folder(
    op: crate::op::Op,
    app: AppHandle,
) -> Result<Option<String>, CommandError> {
    op.run(async move {
        use tauri_plugin_dialog::DialogExt;
        tokio::task::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
            .await
            .map(|picked| picked.map(|p| p.to_string()))
            .map_err(|e| CommandError {
                code: "internal".into(),
                message: e.to_string(),
            })
    })
    .await
}

/// The core doesn't know about updates the shell already downloaded in the
/// background, so this fills `AppInfo.update` from `UpdateState` itself
/// rather than trusting whatever `core.app_info()` returns there.
#[tauri::command]
#[specta::specta]
pub async fn app_info(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
    update_state: State<'_, updater::UpdateState>,
) -> Result<AppInfo, CommandError> {
    op.run(async move {
        let mut info = core.app_info().await?;
        if let Some(update) = update_state.info() {
            info.update = Some(update);
        }
        Ok(info)
    })
    .await
}

/// Runs an immediate update check (download + install on disk; no restart).
/// Used for the launch check, the 6 h poll and Settings → About "Check now".
#[tauri::command]
#[specta::specta]
pub async fn check_update(
    op: crate::op::Op,
    app: AppHandle,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<UpdateInfo>, CommandError> {
    op.run(async move {
        let core: Arc<dyn CoreApi> = core.inner().clone();
        updater::check(&app, &core)
            .await
            .map_err(|message| CommandError {
                code: "update".into(),
                message,
            })
    })
    .await
}

/// Restarts into the already-downloaded update. Running agent turns are
/// paused and resume after the restart (docs/spaces.md §7); a host write
/// still queued holds it off, and the UI asks again. Nothing to install:
/// an error.
#[tauri::command]
#[specta::specta]
pub async fn install_update(
    op: crate::op::Op,
    app: AppHandle,
    core: State<'_, Arc<dyn CoreApi>>,
    update_state: State<'_, updater::UpdateState>,
) -> Result<(), CommandError> {
    op.run(async move {
        let Some(update) = update_state.get() else {
            return Err(CommandError {
                code: "update".into(),
                message: "no update is downloaded yet".into(),
            });
        };
        if core.outbox_pending().await {
            return Ok(());
        }
        let core: Arc<dyn CoreApi> = core.inner().clone();
        updater::restart_into_update(&app, &core, &update.version, std::time::Duration::ZERO);
        Ok(())
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn get_blob(
    op: crate::op::Op,
    req: GetBlobRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<BlobResponse, CommandError> {
    op.run(async move { core.get_blob(req).await }).await
}

/// Hovering a file in a chat: its diff for that turn, or a preview.
#[tauri::command]
#[specta::specta]
pub async fn file_preview(
    op: crate::op::Op,
    req: FilePreviewRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<FilePreviewAnswer, CommandError> {
    op.run(async move { core.file_preview(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn conflicts(
    op: crate::op::Op,
    pr: PrId,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<ConflictFile>, CommandError> {
    op.run(async move { core.conflicts(pr).await }).await
}

/// Settings → Sandbox (docs/sandbox.md): `null` outside sandbox mode.
#[tauri::command]
#[specta::specta]
pub async fn sandbox_status(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<theodore_contract::SandboxStatus>, CommandError> {
    op.run(async move { core.sandbox_status().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn sandbox_set_fault(
    op: crate::op::Op,
    req: theodore_contract::SandboxFaultRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::SandboxStatus, CommandError> {
    op.run(async move { core.sandbox_set_fault(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn sandbox_fire_event(
    op: crate::op::Op,
    id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::SandboxStatus, CommandError> {
    op.run(async move { core.sandbox_fire_event(id).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn project_working_state(
    op: crate::op::Op,
    project: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::ProjectWorkingState, CommandError> {
    op.run(async move { core.project_working_state(project).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn close_branch_review(
    op: crate::op::Op,
    pr: PrId,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.close_branch_review(pr).await })
        .await
}

// ── spaces (docs/spaces.md) ─────────────────────────────────────────────────

#[tauri::command]
#[specta::specta]
pub async fn create_space(
    op: crate::op::Op,
    req: theodore_contract::CreateSpaceRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.create_space(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn project_issues(
    op: crate::op::Op,
    req: theodore_contract::ProjectIssuesRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::SpaceIssue>, CommandError> {
    op.run(async move { core.project_issues(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn list_spaces(
    op: crate::op::Op,
    project: Option<String>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::Space>, CommandError> {
    op.run(async move { core.list_spaces(project).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn space_send(
    op: crate::op::Op,
    req: theodore_contract::SpaceSendRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.space_send(req).await }).await
}

/// "Send raw": a message holding a key, as typed, once — the composer asks
/// twice first. Never logged: `op.run` logs the command, not its input.
#[tauri::command]
#[specta::specta]
pub async fn space_send_raw(
    op: crate::op::Op,
    req: theodore_contract::SpaceSendRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.space_send_raw(req).await }).await
}

/// "Send now": into the running turn when it takes messages, else queued.
#[tauri::command]
#[specta::specta]
pub async fn space_send_now(
    op: crate::op::Op,
    req: theodore_contract::SpaceSendRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.space_send_now(req).await }).await
}

/// Send / Cancel / Edit on a queued message.
#[tauri::command]
#[specta::specta]
pub async fn space_queued(
    op: crate::op::Op,
    req: theodore_contract::SpaceQueuedRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.space_queued(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn space_stop(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.space_stop(space).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn space_stop_task(
    op: crate::op::Op,
    space: String,
    task: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.space_stop_task(space, task).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn space_skills(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<SkillInfo>, CommandError> {
    op.run(async move { core.space_skills(space).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn space_review(
    op: crate::op::Op,
    req: theodore_contract::SpaceReviewRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<OpenPrResponse, CommandError> {
    op.run(async move { core.space_review(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn archive_space(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.archive_space(space).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn ship_space(
    op: crate::op::Op,
    req: theodore_contract::ShipSpaceRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.ship_space(req).await }).await
}

/// Merge the space's PR from the space page (docs/spaces.md §3).
#[tauri::command]
#[specta::specta]
pub async fn merge_space(
    op: crate::op::Op,
    req: theodore_contract::MergeSpaceRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::MergeSpaceResult, CommandError> {
    op.run(async move { core.merge_space(req).await }).await
}

/// The space page's poll of its PR's checks: one conditional fetch.
#[tauri::command]
#[specta::specta]
pub async fn refresh_space_pr(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.refresh_space_pr(space).await })
        .await
}

/// Continue after merge: a new branch on the base's fresh tip (§7).
#[tauri::command]
#[specta::specta]
pub async fn continue_space(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.continue_space(space).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn undo_space_turn(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.undo_space_turn(space).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fresh_space_session(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.fresh_space_session(space).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn rewind_space(
    op: crate::op::Op,
    req: theodore_contract::RewindSpaceRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.rewind_space(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn revert_space_file(
    op: crate::op::Op,
    req: theodore_contract::RevertSpaceFileRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.revert_space_file(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn unarchive_space(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.unarchive_space(space).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn set_space_settings(
    op: crate::op::Op,
    req: theodore_contract::SetSpaceSettingsRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.set_space_settings(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn project_skills(
    op: crate::op::Op,
    project: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<SkillInfo>, CommandError> {
    op.run(async move { core.project_skills(project).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn set_space_pinned(
    op: crate::op::Op,
    req: theodore_contract::SetSpacePinnedRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.set_space_pinned(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn agent_accounts(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::AgentAccountStatus>, CommandError> {
    op.run(async move { core.agent_accounts().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn add_agent_account(
    op: crate::op::Op,
    req: theodore_contract::AddAgentAccountRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AgentAccountStatus, CommandError> {
    op.run(async move { core.add_agent_account(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn remove_agent_account(
    op: crate::op::Op,
    req: theodore_contract::AgentAccountRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.remove_agent_account(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn check_agent_account(
    op: crate::op::Op,
    req: theodore_contract::AgentAccountRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AgentAccountStatus, CommandError> {
    op.run(async move { core.check_agent_account(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn space_pause_continue(
    op: crate::op::Op,
    req: theodore_contract::SpacePauseRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.space_pause_continue(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn space_pause_cancel(
    op: crate::op::Op,
    req: theodore_contract::SpacePauseRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.space_pause_cancel(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn mirror_space(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.mirror_space(space).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn sync_mirror(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.sync_mirror(space).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn unmirror_space(
    op: crate::op::Op,
    req: theodore_contract::UnmirrorSpaceRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.unmirror_space(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn space_send_feedback(
    op: crate::op::Op,
    req: theodore_contract::SpaceFeedbackRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.space_send_feedback(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn space_base_status(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::SpaceBaseStatus, CommandError> {
    op.run(async move { core.space_base_status(space).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn update_space_from_base(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.update_space_from_base(space).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn abort_space_update(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.abort_space_update(space).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn space_fix_ci(
    op: crate::op::Op,
    req: theodore_contract::SpaceFixCiRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.space_fix_ci(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn approve_space_plan(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.approve_space_plan(space).await })
        .await
}

/// The masked card of a `secret_request`: the value goes to the keychain,
/// never into an operation log (`op.run` logs the command, not its input).
#[tauri::command]
#[specta::specta]
pub async fn answer_space_secret(
    op: crate::op::Op,
    req: theodore_contract::SpaceSecretAnswer,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.answer_space_secret(req).await })
        .await
}

/// The composer's "Store as secret instead" in `space`: into the keychain of
/// its project, on the computer the space runs on (sealed for it when that
/// isn't this one). Never logged: `op.run` logs the command, not its input.
#[tauri::command]
#[specta::specta]
pub async fn put_space_secret(
    op: crate::op::Op,
    space: String,
    name: String,
    value: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.put_space_secret(space, name, value).await })
        .await
}

/// Settings: the secrets that apply to a project (and a space) — global,
/// project and space ones: names and scopes, never a value.
#[tauri::command]
#[specta::specta]
pub async fn list_secrets(
    project: String,
    space: Option<String>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::SecretEntry>, CommandError> {
    core.list_secrets(project, space).await
}

/// Settings: adds or replaces a secret of a scope.
#[tauri::command]
#[specta::specta]
pub async fn set_secret(
    op: crate::op::Op,
    scope: theodore_contract::SecretScope,
    project: String,
    space: Option<String>,
    name: String,
    value: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.set_secret(scope, project, space, name, value).await })
        .await
}

/// Settings: deletes a secret of a scope.
#[tauri::command]
#[specta::specta]
pub async fn delete_secret(
    op: crate::op::Op,
    scope: theodore_contract::SecretScope,
    project: String,
    space: Option<String>,
    name: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.delete_secret(scope, project, space, name).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn answer_space_question(
    op: crate::op::Op,
    req: theodore_contract::SpaceAnswerRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.answer_space_question(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn account_status(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountStatus, CommandError> {
    op.run(async move { core.account_status().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn account_sign_in_start(
    op: crate::op::Op,
    req: theodore_contract::AccountSignInRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountSignInStart, CommandError> {
    op.run(async move { core.account_sign_in_start(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn account_sign_in_poll(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountSignInState, CommandError> {
    op.run(async move { core.account_sign_in_poll().await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn account_sign_in_cancel(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.account_sign_in_cancel().await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn account_sign_out(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountStatus, CommandError> {
    op.run(async move { core.account_sign_out().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn account_sign_in_choose_organization(
    op: crate::op::Op,
    organization_id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountSignInState, CommandError> {
    op.run(async move {
        core.account_sign_in_choose_organization(organization_id)
            .await
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn account_switch_organization(
    op: crate::op::Op,
    organization_id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountStatus, CommandError> {
    op.run(async move { core.account_switch_organization(organization_id).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn account_organizations(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::AccountOrganization>, CommandError> {
    op.run(async move { core.account_organizations().await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn account_accounts(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountStatus, CommandError> {
    op.run(async move { core.account_accounts().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn account_switch(
    op: crate::op::Op,
    req: theodore_contract::AccountSwitchRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountStatus, CommandError> {
    op.run(async move { core.account_switch(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn account_sign_out_of(
    op: crate::op::Op,
    user_id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountStatus, CommandError> {
    op.run(async move { core.account_sign_out_of(user_id).await })
        .await
}

/// Deletes the active Theodore account in the cloud, then signs it out here
/// (docs/cloud.md "Account deletion"); local projects and spaces stay.
#[tauri::command]
#[specta::specta]
pub async fn account_delete(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AccountStatus, CommandError> {
    op.run(async move { core.account_delete().await }).await
}

/// The active account's organization's plan and usage (cloud
/// `GET /v1/plan`); `None` hides the plan (no cloud, or a cloud without
/// plans yet).
#[tauri::command]
#[specta::specta]
pub async fn account_plan(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<theodore_contract::AccountPlan>, CommandError> {
    op.run(async move { core.account_plan().await }).await
}

/// A billing portal session (cloud `POST /v1/billing/portal`): the https
/// URL the UI opens in the browser. Org admins only.
#[tauri::command]
#[specta::specta]
pub async fn account_billing_portal(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.account_billing_portal().await })
        .await
}

/// Settings → Cloud (docs/cloud-spaces.md "Agent tokens: the vault"): the
/// agents with a token stored in the cloud, never a value.
#[tauri::command]
#[specta::specta]
pub async fn cloud_secrets(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
    op.run(async move { core.cloud_secrets().await }).await
}

/// Stores (or replaces) one agent's token in the cloud; the value is sent
/// once and never kept or logged here.
#[tauri::command]
#[specta::specta]
pub async fn cloud_secret_put(
    op: crate::op::Op,
    req: theodore_contract::CloudSecretPutRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
    op.run(async move { core.cloud_secret_put(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn cloud_secret_remove(
    op: crate::op::Op,
    agent: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
    op.run(async move { core.cloud_secret_remove(agent).await })
        .await
}

/// Sends this computer's GitHub token once so the cloud learns the login.
#[tauri::command]
#[specta::specta]
pub async fn cloud_github_link(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
    op.run(async move { core.cloud_github_link().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn cloud_github_unlink(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::CloudSecretsStatus, CommandError> {
    op.run(async move { core.cloud_github_unlink().await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_status(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetStatus, CommandError> {
    op.run(async move { core.fleet_status().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_set_settings(
    op: crate::op::Op,
    req: theodore_contract::FleetSettingsRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetStatus, CommandError> {
    op.run(async move { core.fleet_set_settings(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_trust_device(
    op: crate::op::Op,
    req: theodore_contract::FleetTrustRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetStatus, CommandError> {
    op.run(async move { core.fleet_trust_device(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_remove_device(
    op: crate::op::Op,
    device_id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetStatus, CommandError> {
    op.run(async move { core.fleet_remove_device(device_id).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_rehome(
    op: crate::op::Op,
    device_id: String,
    accept: bool,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetStatus, CommandError> {
    op.run(async move { core.fleet_rehome(device_id, accept).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_delegate(
    op: crate::op::Op,
    device_id: String,
    on: bool,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetStatus, CommandError> {
    op.run(async move { core.fleet_delegate(device_id, on).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_start_space(
    op: crate::op::Op,
    req: theodore_contract::FleetStartRequest,
    machine: Option<theodore_contract::FleetMachineSize>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetRemoteSpace, CommandError> {
    op.run(async move { core.fleet_start_space(req, machine).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_send(
    op: crate::op::Op,
    req: theodore_contract::FleetSendRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.fleet_send(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_stop(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.fleet_stop(space).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_answer(
    op: crate::op::Op,
    req: theodore_contract::FleetAnswerRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.fleet_answer(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_spaces(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::FleetRemoteSpace>, CommandError> {
    op.run(async move { core.fleet_spaces().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_space_lines(
    op: crate::op::Op,
    space: String,
    since: u64,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::FleetSpaceLine>, CommandError> {
    op.run(async move { core.fleet_space_lines(space, since).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_presence(
    op: crate::op::Op,
    req: theodore_contract::FleetPresenceRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.fleet_presence(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_draft_put(
    op: crate::op::Op,
    req: theodore_contract::FleetDraftPut,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<bool, CommandError> {
    op.run(async move { core.fleet_draft_put(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_confirms(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::FleetConfirm>, CommandError> {
    op.run(async move { core.fleet_confirms().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_confirm(
    op: crate::op::Op,
    req: theodore_contract::FleetConfirmAnswer,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.fleet_confirm(req).await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn fleet_set_auto(
    op: crate::op::Op,
    req: theodore_contract::FleetAutoRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::FleetStatus, CommandError> {
    op.run(async move { core.fleet_set_auto(req).await }).await
}

/// Brings the main window forward: the browser sign-in finishes in another
/// app, and the user should land back in Theodore without hunting for it.
#[tauri::command]
#[specta::specta]
pub async fn focus_window(op: crate::op::Op, app: AppHandle) -> Result<(), CommandError> {
    op.run(async move {
        focus_main(&app).map_err(|e| CommandError {
            code: "internal".into(),
            message: e.to_string(),
        })
    })
    .await
}

/// The UI listens for `open-space` from now on: the space a link asked for
/// before that (a link that launched the app), if any.
#[tauri::command]
#[specta::specta]
pub fn take_pending_space(
    links: State<'_, crate::deep_link::SpaceLinks>,
) -> Result<Option<String>, CommandError> {
    Ok(links.ui_listens())
}

/// Shows a space's "turn finished" notification while the window is in the
/// background, replacing the space's previous one; a click brings the window forward and emits `open-space`
/// with the space id. `true` when the click will be reported, `false` when
/// it can't be (the UI then opens the space on the next window focus).
#[tauri::command]
#[specta::specta]
pub async fn notify_space(
    op: crate::op::Op,
    space: String,
    title: String,
    body: Option<String>,
    app: AppHandle,
    notifier: State<'_, Arc<dyn crate::notify::Notifier>>,
    last: State<'_, crate::notify::SpaceNotices>,
) -> Result<bool, CommandError> {
    op.run(async move {
        use crate::notify::{MainWindow, Notice};
        Ok(crate::notify::notify_space(
            notifier.inner().as_ref(),
            last.inner(),
            MainWindow(app),
            space,
            Notice { title, body },
        ))
    })
    .await
}

/// Shows a "My reports" notification (a report changed) while the window
/// is in the background; a click opens the issue in the browser. `true`
/// when the click will be acted on.
#[tauri::command]
#[specta::specta]
pub async fn notify_report(
    op: crate::op::Op,
    url: String,
    title: String,
    body: Option<String>,
    app: AppHandle,
    notifier: State<'_, Arc<dyn crate::notify::Notifier>>,
) -> Result<bool, CommandError> {
    op.run(async move {
        use crate::notify::{MainWindow, Notice};
        Ok(crate::notify::notify_report(
            notifier.inner().as_ref(),
            MainWindow(app),
            url,
            Notice { title, body },
        ))
    })
    .await
}

/// Un-minimizes and focuses the main window (also after a sign-in redirect
/// reached the app through its URL scheme).
pub fn focus_main<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        w.set_focus()?;
    }
    Ok(())
}

// ── project config (docs/config.md) ─────────────────────────────────────────

/// What a space runs, where each command comes from, trust.
#[tauri::command]
#[specta::specta]
pub async fn space_config(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::SpaceConfigView, CommandError> {
    op.run(async move { core.space_config(space).await }).await
}

/// "Run commands from this repo?": Allow / Not now.
#[tauri::command]
#[specta::specta]
pub async fn space_trust(
    op: crate::op::Op,
    req: theodore_contract::SpaceTrustRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.space_trust(req).await }).await
}

/// Retry a failed setup, or continue without it.
#[tauri::command]
#[specta::specta]
pub async fn space_setup(
    op: crate::op::Op,
    req: theodore_contract::SpaceSetupRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.space_setup(req).await }).await
}

/// "Set up with agent": no `spaces:` commands yet — ask the space's agent
/// to look at the repo and write them (docs/config.md §2, §8).
#[tauri::command]
#[specta::specta]
pub async fn space_setup_assist(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.space_setup_assist(space).await })
        .await
}

/// "Fix with agent": setup failed — ask the agent to fix the cause.
#[tauri::command]
#[specta::specta]
pub async fn space_fix_setup(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.space_fix_setup(space).await })
        .await
}

/// Starts or stops the space's `run` command.
#[tauri::command]
#[specta::specta]
pub async fn space_run(
    op: crate::op::Op,
    req: theodore_contract::SpaceRunRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::Space, CommandError> {
    op.run(async move { core.space_run(req).await }).await
}

/// The last lines of the space's commands.
#[tauri::command]
#[specta::specta]
pub async fn space_logs(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::SpaceLogLine>, CommandError> {
    op.run(async move { core.space_logs(space).await }).await
}

/// Starts a terminal in the space's worktree (docs/spaces.md "Terminal").
#[tauri::command]
#[specta::specta]
pub async fn open_space_terminal(
    op: crate::op::Op,
    req: theodore_contract::OpenTerminalRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::SpaceTerminalInfo, CommandError> {
    op.run(async move { core.open_space_terminal(req).await })
        .await
}

/// Bytes typed or pasted into it.
#[tauri::command]
#[specta::specta]
pub async fn write_space_terminal(
    op: crate::op::Op,
    req: theodore_contract::WriteTerminalRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.write_space_terminal(req).await })
        .await
}

/// A new size in cells.
#[tauri::command]
#[specta::specta]
pub async fn resize_space_terminal(
    op: crate::op::Op,
    req: theodore_contract::ResizeTerminalRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.resize_space_terminal(req).await })
        .await
}

/// Kills its shell.
#[tauri::command]
#[specta::specta]
pub async fn close_space_terminal(
    op: crate::op::Op,
    terminal: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.close_space_terminal(terminal).await })
        .await
}

/// The space's open (or just-exited) terminals, with scrollback to seed
/// `xterm.js`.
#[tauri::command]
#[specta::specta]
pub async fn list_space_terminals(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::SpaceTerminalInfo>, CommandError> {
    op.run(async move { core.list_space_terminals(space).await })
        .await
}

/// `@terminal` in the composer (docs/spaces.md §3, §11): the space's most
/// recently active terminal's last lines, `None` when it has none open.
#[tauri::command]
#[specta::specta]
pub async fn space_terminal_mention(
    op: crate::op::Op,
    space: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<theodore_contract::TerminalMention>, CommandError> {
    op.run(async move { core.space_terminal_mention(space).await })
        .await
}

/// A project's merged config, with each value's file.
#[tauri::command]
#[specta::specta]
pub async fn project_config(
    op: crate::op::Op,
    project: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::EffectiveConfig, CommandError> {
    op.run(async move { core.project_config(project).await })
        .await
}

/// Project settings → Languages: each language of a project, its grammar, server
/// and index progress (docs/code-intel.md §9).
#[tauri::command]
#[specta::specta]
pub async fn code_intel_status(
    op: crate::op::Op,
    project: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::CodeIntelStatus, CommandError> {
    op.run(async move { core.code_intel_status(project).await })
        .await
}

/// Downloads a language's grammar and server (an install suggestion's
/// Yes, or project settings → Languages → Install).
#[tauri::command]
#[specta::specta]
pub async fn code_intel_install(
    op: crate::op::Op,
    language: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.code_intel_install(language).await })
        .await
}

/// Project settings → Languages: one project's language servers in reviews (a PR's code may
/// run) or in spaces, on or off: written to its local config file.
#[tauri::command]
#[specta::specta]
pub async fn code_intel_set_lsp(
    op: crate::op::Op,
    req: theodore_contract::CodeIntelLspRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.code_intel_set_lsp(req).await })
        .await
}

/// An install suggestion's No: not suggested again.
#[tauri::command]
#[specta::specta]
pub async fn code_intel_decline(
    op: crate::op::Op,
    language: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.code_intel_decline(language).await })
        .await
}

/// Project settings → Languages → Remove: deletes what was downloaded for a
/// language (its server and grammar). Refused while a review or a space
/// with the language is open; afterwards it counts as declined.
#[tauri::command]
#[specta::specta]
pub async fn code_intel_remove(
    op: crate::op::Op,
    language: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.code_intel_remove(language).await })
        .await
}

/// Hover in a PR's diff: the language server's text, else the signature
/// of a definition with the name under the pointer. `null`: nothing.
#[tauri::command]
#[specta::specta]
pub async fn code_intel_hover(
    op: crate::op::Op,
    req: theodore_contract::CodeHoverRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<theodore_contract::CodeHover>, CommandError> {
    op.run(async move { core.code_intel_hover(req).await })
        .await
}

/// Settings → Projects → Config: each layer's file and YAML generated from
/// the project's settings.
#[tauri::command]
#[specta::specta]
pub async fn config_draft(
    op: crate::op::Op,
    project: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::ConfigDraft, CommandError> {
    op.run(async move { core.config_draft(project).await })
        .await
}

/// The config editor's text checked (problems with lines) and the
/// project's effective config with it in place.
#[tauri::command]
#[specta::specta]
pub async fn check_config(
    op: crate::op::Op,
    req: theodore_contract::CheckConfigRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::ConfigCheck, CommandError> {
    op.run(async move { core.check_config(req).await }).await
}

/// Saves the config editor's text to the repo (a host repo through a PR),
/// local or global layer.
#[tauri::command]
#[specta::specta]
pub async fn save_config(
    op: crate::op::Op,
    req: theodore_contract::SaveConfigRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::SaveConfigResult, CommandError> {
    op.run(async move { core.save_config(req).await }).await
}

/// `~/.theodore/config.yaml`: path and whether it exists.
#[tauri::command]
#[specta::specta]
pub async fn global_config(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::GlobalConfigInfo, CommandError> {
    op.run(async move { core.global_config().await }).await
}

/// Creates `~/.theodore/config.yaml` from a commented template when
/// missing, then opens it with the default editor.
#[tauri::command]
#[specta::specta]
pub async fn open_global_config(
    op: crate::op::Op,
    app: AppHandle,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::GlobalConfigInfo, CommandError> {
    op.run(async move {
        use tauri_plugin_opener::OpenerExt;
        let info = core.ensure_global_config().await?;
        app.opener()
            .open_path(info.path.clone(), None::<&str>)
            .map_err(|e| CommandError {
                code: "internal".into(),
                message: e.to_string(),
            })?;
        Ok(info)
    })
    .await
}

/// A UI error or event for the core's log (docs/telemetry.md). Never
/// fails: a dropped log line is not worth an error toast.
#[tauri::command]
#[specta::specta]
pub async fn log_client(
    op: crate::op::Op,
    entry: theodore_contract::ClientLog,
) -> Result<(), CommandError> {
    op.run(async move {
        theodore_telemetry::client_log(&entry);
        Ok(())
    })
    .await
}

/// A product event from the UI (docs/telemetry.md). Unknown values are
/// dropped by the core; never fails.
#[tauri::command]
#[specta::specta]
pub async fn track_ui(
    op: crate::op::Op,
    event: theodore_contract::UiEvent,
) -> Result<(), CommandError> {
    op.run(async move {
        theodore_telemetry::track_ui(&event);
        Ok(())
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn telemetry_status(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TelemetryStatus, CommandError> {
    op.run(async move { core.telemetry_status().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn set_telemetry(
    op: crate::op::Op,
    req: theodore_contract::TelemetryChoice,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TelemetryStatus, CommandError> {
    op.run(async move { core.set_telemetry(req).await }).await
}

/// Settings → About & updates, Help → Report a Problem…, the error screen.
#[tauri::command]
#[specta::specta]
pub async fn report_problem(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::ProblemReport, CommandError> {
    op.run(async move { core.report_problem().await }).await
}

/// "Report a problem" as a GitHub issue: the repo, the login, or why not.
#[tauri::command]
#[specta::specta]
pub async fn issue_target(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::IssueTarget, CommandError> {
    op.run(async move { core.issue_target().await }).await
}

/// The exact issue body `submit_issue` would post.
#[tauri::command]
#[specta::specta]
pub async fn preview_issue(
    op: crate::op::Op,
    req: theodore_contract::IssueRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::IssuePreview, CommandError> {
    op.run(async move { core.preview_issue(req).await }).await
}

/// Posts the report as a public issue with the user's GitHub token.
#[tauri::command]
#[specta::specta]
pub async fn submit_issue(
    op: crate::op::Op,
    req: theodore_contract::IssueRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::ReportedIssue, CommandError> {
    op.run(async move { core.submit_issue(req).await }).await
}

/// "Report this" / `/report` in a chat: a prefilled report about it. The
/// report window opens on the `report_draft` event; nothing is sent.
#[tauri::command]
#[specta::specta]
pub async fn draft_report(
    op: crate::op::Op,
    req: theodore_contract::DraftReportRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::ReportDraft, CommandError> {
    op.run(async move { core.draft_report(req).await }).await
}

/// A report's attached files, copied into one folder under the reports
/// folder (`reveal_report` shows it) for you to add on GitHub yourself.
#[tauri::command]
#[specta::specta]
pub async fn stage_report_files(
    op: crate::op::Op,
    attachments: Vec<String>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::StagedReportFiles, CommandError> {
    op.run(async move { core.stage_report_files(attachments).await })
        .await
}

/// Shows a problem report in Finder. Only paths inside the reports folder.
#[tauri::command]
#[specta::specta]
pub async fn reveal_report(
    op: crate::op::Op,
    path: String,
    app: AppHandle,
) -> Result<(), CommandError> {
    op.run(async move {
        use tauri_plugin_opener::OpenerExt;
        let path = std::path::PathBuf::from(path);
        if !theodore_telemetry::report::is_report_path(&path) {
            return Err(CommandError {
                code: "invalid".into(),
                message: "not a problem report".into(),
            });
        }
        app.opener()
            .reveal_item_in_dir(&path)
            .map_err(|e| CommandError {
                code: "internal".into(),
                message: e.to_string(),
            })
    })
    .await
}

/// Teams: the team as known now (cached; no network call).
#[tauri::command]
#[specta::specta]
pub async fn team_view(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_view().await }).await
}

/// Asks the cloud for the team's state now (window focus).
#[tauri::command]
#[specta::specta]
pub async fn team_refresh(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_refresh().await }).await
}

/// Creates a team org and switches to it.
#[tauri::command]
#[specta::specta]
pub async fn team_create(
    op: crate::op::Op,
    req: theodore_contract::TeamCreateRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_create(req).await }).await
}

/// Leaves the team org, back to the personal one.
#[tauri::command]
#[specta::specta]
pub async fn team_leave(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_leave().await }).await
}

/// Members, invites and seats.
#[tauri::command]
#[specta::specta]
pub async fn team_members(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamMembers, CommandError> {
    op.run(async move { core.team_members().await }).await
}

/// Invites someone by email (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_invite(
    op: crate::op::Op,
    req: theodore_contract::TeamInviteRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamInvite, CommandError> {
    op.run(async move { core.team_invite(req).await }).await
}

/// Revokes an invite (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_revoke_invite(
    op: crate::op::Op,
    id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.team_revoke_invite(id).await })
        .await
}

/// Changes a member's role (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_set_role(
    op: crate::op::Op,
    req: theodore_contract::TeamSetRoleRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamMember, CommandError> {
    op.run(async move { core.team_set_role(req).await }).await
}

/// Removes a member (admins); one's own id leaves.
#[tauri::command]
#[specta::specta]
pub async fn team_remove_member(
    op: crate::op::Op,
    user_id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.team_remove_member(user_id).await })
        .await
}

/// The team inbox's repos (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_set_repos(
    op: crate::op::Op,
    repos: Vec<String>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_set_repos(repos).await })
        .await
}

/// Assigns a PR's reviewer: a member or an agent review.
#[tauri::command]
#[specta::specta]
pub async fn team_assign(
    op: crate::op::Op,
    req: theodore_contract::TeamAssignRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_assign(req).await }).await
}

/// Adds or edits an org skill (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_put_skill(
    op: crate::op::Op,
    req: theodore_contract::TeamSkillRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_put_skill(req).await }).await
}

/// Deletes an org skill (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_delete_skill(
    op: crate::op::Op,
    name: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_delete_skill(name).await })
        .await
}

/// The org config checked with the app's own parser.
#[tauri::command]
#[specta::specta]
pub async fn team_check_config(
    op: crate::op::Op,
    yaml: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamConfigCheck, CommandError> {
    op.run(async move { core.team_check_config(yaml).await })
        .await
}

/// Saves the org config; `None` clears it (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_set_config(
    op: crate::op::Op,
    yaml: Option<String>,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_set_config(yaml).await })
        .await
}

/// Saves the org's policy (admins).
#[tauri::command]
#[specta::specta]
pub async fn team_set_policy(
    op: crate::op::Op,
    policy: theodore_contract::TeamPolicy,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::TeamView, CommandError> {
    op.run(async move { core.team_set_policy(policy).await })
        .await
}

/// A page of the org's audit (members: their own rows).
#[tauri::command]
#[specta::specta]
pub async fn team_audit(
    op: crate::op::Op,
    query: theodore_contract::AuditQuery,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AuditPage, CommandError> {
    op.run(async move { core.team_audit(query).await }).await
}

/// The team repos' open PRs, read with this member's host token.
#[tauri::command]
#[specta::specta]
pub async fn team_inbox(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::TeamRepoPrs>, CommandError> {
    op.run(async move { core.team_inbox().await }).await
}

/// Saves the org's audit as CSV or JSON where the save dialog says.
/// `None`: cancelled.
#[tauri::command]
#[specta::specta]
pub async fn team_audit_export(
    op: crate::op::Op,
    req: theodore_contract::TeamAuditExportRequest,
    app: AppHandle,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Option<String>, CommandError> {
    op.run(async move {
        use tauri_plugin_dialog::DialogExt;
        let ext = req.format.as_str();
        let name = format!("theodore-audit.{ext}");
        let picked = tokio::task::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_file_name(name)
                .add_filter(ext.to_uppercase(), &[ext])
                .blocking_save_file()
        })
        .await
        .map_err(|e| CommandError {
            code: "internal".into(),
            message: e.to_string(),
        })?;
        let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
            return Ok(None);
        };
        let bytes = core.team_audit_export(req).await?;
        tokio::fs::write(&path, bytes)
            .await
            .map_err(|e| CommandError {
                code: "internal".into(),
                message: format!("couldn't save the audit: {e}"),
            })?;
        Ok(Some(path.display().to_string()))
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_status(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AutomationStatus, CommandError> {
    op.run(async move { core.automation_status().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_connect(
    op: crate::op::Op,
    provider: theodore_contract::AutomationProvider,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<String, CommandError> {
    op.run(async move { core.automation_connect(provider).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_disconnect(
    op: crate::op::Op,
    req: theodore_contract::AutomationDisconnectRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AutomationStatus, CommandError> {
    op.run(async move { core.automation_disconnect(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_repos(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::AutomationRepo>, CommandError> {
    op.run(async move { core.automation_repos().await }).await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_set_repo(
    op: crate::op::Op,
    req: theodore_contract::AutomationRepoRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AutomationRepo, CommandError> {
    op.run(async move { core.automation_set_repo(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_schedules(
    op: crate::op::Op,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::AutomationSchedule>, CommandError> {
    op.run(async move { core.automation_schedules().await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_save_schedule(
    op: crate::op::Op,
    req: theodore_contract::AutomationScheduleRequest,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AutomationSchedule, CommandError> {
    op.run(async move { core.automation_save_schedule(req).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_delete_schedule(
    op: crate::op::Op,
    id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.automation_delete_schedule(id).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_runs(
    op: crate::op::Op,
    limit: u32,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<Vec<theodore_contract::AutomationRun>, CommandError> {
    op.run(async move { core.automation_runs(limit).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_stop_run(
    op: crate::op::Op,
    id: String,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<(), CommandError> {
    op.run(async move { core.automation_stop_run(id).await })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn automation_set_local(
    op: crate::op::Op,
    on: bool,
    core: State<'_, Arc<dyn CoreApi>>,
) -> Result<theodore_contract::AutomationStatus, CommandError> {
    op.run(async move { core.automation_set_local(on).await })
        .await
}
