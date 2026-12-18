/** Typed wrappers for every command in `.context/commands.md`, over `Transport`. */
import { getTransport } from './transport';
import { ACCOUNT_REQUIRED } from './accountGate';
import type {
  AccountOrganization,
  AccountPlan,
  AccountSignInRequest,
  AccountSignInStart,
  AccountSignInState,
  AccountStatus,
  AccountSwitchRequest,
  AddAgentAccountRequest,
  AddProjectRequest,
  AgentAccountRequest,
  AgentAccountStatus,
  AgentId,
  AgentModel,
  AgentStatus,
  AppInfo,
  AskRequest,
  AutomationDisconnectRequest,
  AutomationProvider,
  AutomationRepo,
  AutomationRepoRequest,
  AutomationRun,
  AutomationSchedule,
  AutomationScheduleRequest,
  AutomationStatus,
  Attachment,
  BlobResponse,
  Bootstrap,
  BootstrapScope,
  ClientLog,
  CommandError,
  CommitSuggestionsRequest,
  ConflictFile,
  DelegateRequest,
  DeviceLogin,
  DraftStateRequest,
  EditCommentRequest,
  FilePreviewAnswer,
  FilePreviewRequest,
  FileRequest,
  FindSymbolRequest,
  FleetAnswerRequest,
  FleetAutoRequest,
  FleetConfirm,
  FleetConfirmAnswer,
  FleetPresenceRequest,
  FleetDraftPut,
  FleetRemoteSpace,
  FleetSettingsRequest,
  FleetStartRequest,
  FleetMachineSize,
  CloudSecretPutRequest,
  CloudSecretsStatus,
  FleetStatus,
  FleetTrustRequest,
  GetBlobRequest,
  HostAuthStatus,
  HostKind,
  InterdiffEntry,
  InterdiffRequest,
  IssuePreview,
  IssueRequest,
  IssueTarget,
  HostRepo,
  LinearIssue,
  LinearIssuesRequest,
  LinearStatus,
  LocalBranch,
  LoginState,
  MergeInfo,
  MergeRequest,
  OpenBranchRequest,
  OpenPrRequest,
  OpenPrResponse,
  OpenTerminalRequest,
  Person,
  ProblemReport,
  PrId,
  Project,
  ProjectIssuesRequest,
  ProjectWorkingState,
  ReactRequest,
  ReplyRequest,
  ReportedIssue,
  ReportDraft,
  StagedReportFiles,
  DraftReportRequest,
  RerunCheckRequest,
  ResizeTerminalRequest,
  Revision,
  RevisionRequest,
  WhitespaceHunk,
  ResolveRequest,
  ReviewersRequest,
  RunSkillRequest,
  SaveAttachmentRequest,
  SandboxFaultRequest,
  SandboxStatus,
  CreateSpaceRequest,
  MergeSpaceRequest,
  MergeSpaceResult,
  RevertSpaceFileRequest,
  RewindSpaceRequest,
  ShipSpaceRequest,
  Space,
  SpaceBaseStatus,
  SpaceAnswerRequest,
  SecretEntry,
  SecretScope,
  SpaceSecretAnswer,
  SpaceFeedbackRequest,
  SpaceFixCiRequest,
  SpaceIssue,
  SpaceReviewRequest,
  SpaceQueuedRequest,
  SpaceSendRequest,
  SpaceConfigView,
  SpaceLogLine,
  SpaceRunRequest,
  SetSpacePinnedRequest,
  SetSpaceSettingsRequest,
  SpaceSetupRequest,
  SpaceTerminalInfo,
  SpaceTrustRequest,
  EffectiveConfig,
  GlobalConfigInfo,
  ConfigDraft,
  CheckConfigRequest,
  CodeHover,
  CodeHoverRequest,
  CodeIntelLspRequest,
  CodeIntelStatus,
  ConfigCheck,
  SaveConfigRequest,
  SaveConfigResult,
  SaveSkillRequest,
  SetLinearTokenRequest,
  SetTokenRequest,
  SkillBody,
  SkillInfo,
  SpacePauseRequest,
  SubmitReviewRequest,
  SymbolHit,
  SyncFrame,
  TaskDecision,
  TelemetryChoice,
  TelemetryStatus,
  TerminalMention,
  ToolPayload,
  Transaction,
  TransactionResult,
  UiEvent,
  TriageRequest,
  UnmirrorSpaceRequest,
  UpdateInfo,
  WriteTerminalRequest,
  AuditPage,
  AuditQuery,
  TeamAssignRequest,
  TeamAuditExportRequest,
  TeamConfigCheck,
  TeamCreateRequest,
  TeamInvite,
  TeamInviteRequest,
  TeamMember,
  TeamMembers,
  TeamPolicy,
  TeamRepoPrs,
  TeamSetRoleRequest,
  TeamSkillRequest,
  TeamView,
} from '../gen/contract';

/** A fresh operation id: 16 lowercase hex chars. Sent with every command
 *  (`x-theodore-op`) so the core's log records of it share one id. */
export function newOpId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The host can't do this at all (no issues on it, say): said in place,
 *  not toasted. */
export const HOST_UNSUPPORTED = 'host.unsupported';

/** A commit asked for isn't in the repo (a stale last-seen sha, a head
 *  force-pushed away): the caller forgets it, no toast. */
export const COMMIT_NOT_FOUND = 'commit_not_found';

/** A command rejected; carries the core's error code, not just a message. */
export class CommandFailure extends Error {
  readonly code: string;
  /** The operation id the command was sent with: matches the core's log. */
  readonly opId: string | undefined;
  constructor(err: CommandError, opId?: string) {
    super(err.message);
    this.name = 'CommandFailure';
    this.code = err.code;
    this.opId = opId;
  }
}

/** Set once by `RootStore.start()`. Every rejected command surfaces here as a
 *  toast — callers that also need to adjust their own state (clear a busy
 *  flag, roll back an optimistic update) still get the rejection to `catch`,
 *  they just don't need to put the message in front of the user themselves. */
let onFailure: ((f: CommandFailure) => void) | null = null;

export function setCommandFailureHandler(
  fn: (f: CommandFailure) => void,
): void {
  onFailure = fn;
}

/** Set once by `RootStore.start()`: a command was turned away because
 *  nobody is signed in (the session ended under the UI). No toast — the
 *  sign-in screen is the message; the handler re-reads the account. */
let onAccountRequired: (() => void) | null = null;

export function setAccountRequiredHandler(fn: () => void): void {
  onAccountRequired = fn;
}

async function call<T>(
  cmd: string,
  args?: Record<string, unknown>,
  /** The caller shows the failure itself (the sign-in dialog): no toast.
   *  A function: only the failures it picks are the caller's to show. */
  quiet: boolean | ((f: CommandFailure) => boolean) = false,
): Promise<T> {
  const opId = newOpId();
  try {
    return await getTransport().invoke<T>(cmd, args, { opId });
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && 'message' in e) {
      const failure = new CommandFailure(e as CommandError, opId);
      if (failure.code === ACCOUNT_REQUIRED) onAccountRequired?.();
      else if (!(typeof quiet === 'function' ? quiet(failure) : quiet))
        onFailure?.(failure);
      throw failure;
    }
    throw e;
  }
}

/** Fire-and-forget: bypasses the failure handler and swallows every error
 *  (a transport that throws synchronously included). */
function quietCall(cmd: string, args: Record<string, unknown>): Promise<null> {
  try {
    return getTransport()
      .invoke<null>(cmd, args, { opId: newOpId() })
      .then(
        () => null,
        () => null,
      );
  } catch {
    return Promise.resolve(null);
  }
}

export const api = {
  bootstrap: (scope: BootstrapScope) => call<Bootstrap>('bootstrap', { scope }),
  catchUp: (since: number) => call<SyncFrame>('catch_up', { since }),
  transact: (tx: Transaction) => call<TransactionResult>('transact', { tx }),
  openPr: (req: OpenPrRequest) => call<OpenPrResponse>('open_pr', { req }),
  /** `quiet`: the caller handles a failure itself (a baseline that's gone). */
  getRevision: (req: RevisionRequest, quiet = false) =>
    call<Revision>('get_revision', { req }, quiet),
  /** "Hide whitespace": the revision's whitespace-only lines (`diff -w`). */
  whitespaceChanges: (req: RevisionRequest) =>
    call<WhitespaceHunk[]>('whitespace_changes', { req }, true),
  getFile: (req: FileRequest, quiet = false) =>
    call<string | null>('get_file', { req }, quiet),
  regroup: (pr: PrId) => call<null>('regroup', { pr }),
  runSkill: (req: RunSkillRequest) => call<string>('run_skill', { req }),
  ask: (req: AskRequest) => call<string>('ask', { req }),
  /** Saves a file for a chat message; its `id` goes in `attachments`. */
  saveAttachment: (req: SaveAttachmentRequest) =>
    call<Attachment>('save_attachment', { req }),
  /** A saved attachment as a `data:<mime>;base64,…` URL. */
  attachmentData: (id: string) => call<string>('attachment_data', { id }),
  /** What's stored of a tool call; `null`: nothing was. `quiet`: a passive
   *  read (the Agents panel's models), no toast. */
  toolPayload: (run: string, callId: string, quiet = false) =>
    call<ToolPayload | null>('tool_payload', { run, call: callId }, quiet),
  cancelRun: (run: string) => call<null>('cancel_run', { run }),
  submitReview: (req: SubmitReviewRequest) =>
    call<null>('submit_review', { req }),
  /** `recheck`: sign-ins checked again, not read from the cache. */
  detectAgents: (recheck = false) =>
    call<AgentStatus[]>('detect_agents', { recheck }),
  agentModels: (agent: AgentId) =>
    call<AgentModel[]>('agent_models', { agent }),
  /** Every account of every agent, with its sign-in and last limit. */
  agentAccounts: () => call<AgentAccountStatus[]>('agent_accounts'),
  /** A new account in its own config dir; sign it in with its command. */
  addAgentAccount: (req: AddAgentAccountRequest) =>
    call<AgentAccountStatus>('add_agent_account', { req }),
  removeAgentAccount: (req: AgentAccountRequest) =>
    call<null>('remove_agent_account', { req }),
  /** `recheck`: its sign-in asked again, not read from the cache. */
  checkAgentAccount: (req: AgentAccountRequest) =>
    call<AgentAccountStatus>('check_agent_account', { req }),
  appInfo: () => call<AppInfo>('app_info'),
  /** `quiet`: the caller says what failed itself (the update toast). */
  checkUpdate: (quiet = false) =>
    call<UpdateInfo | null>('check_update', undefined, quiet),
  installUpdate: () => call<null>('install_update'),
  refreshInbox: () => call<null>('refresh_inbox'),
  viewer: () => call<Person>('viewer'),
  hostStatus: () => call<HostAuthStatus>('host_status'),
  hostStatusFor: (host: HostKind) =>
    call<HostAuthStatus>('host_status_for', { host }),
  setHostToken: (req: SetTokenRequest) =>
    call<HostAuthStatus>('set_host_token', { req }),
  replyThread: (req: ReplyRequest) => call<null>('reply_thread', { req }),
  resolveThread: (req: ResolveRequest) => call<null>('resolve_thread', { req }),
  listSkills: (pr: PrId | null) => call<SkillInfo[]>('list_skills', { pr }),
  delegateTask: (req: DelegateRequest) =>
    call<string>('delegate_task', { req }),
  decideTask: (req: TaskDecision) => call<null>('decide_task', { req }),
  listHostRepos: () => call<HostRepo[]>('list_host_repos'),
  addProject: (req: AddProjectRequest) => call<Project>('add_project', { req }),
  removeProject: (id: string) => call<null>('remove_project', { id }),
  refreshProject: (id: string) => call<null>('refresh_project', { id }),
  listBranches: (project: string) =>
    call<LocalBranch[]>('list_branches', { project }),
  openBranch: (req: OpenBranchRequest) =>
    call<OpenPrResponse>('open_branch', { req }),
  /** `null` when the folder can't be read (moved, not a repo anymore, a
   *  core without git): the header just leaves the working state out, no
   *  toast for a passive read. */
  closeBranchReview: (pr: PrId) => call<null>('close_branch_review', { pr }),
  projectWorkingState: (project: string): Promise<ProjectWorkingState | null> =>
    getTransport()
      .invoke<ProjectWorkingState>('project_working_state', { project })
      .catch(() => null),
  /** `quiet`: the caller shows the failure itself (a status line). */
  mergeInfo: (pr: PrId, quiet = false) =>
    call<MergeInfo>('merge_info', { pr }, quiet),
  mergePr: (req: MergeRequest) => call<null>('merge_pr', { req }),
  /** A passive read (the @-mention list, the reviewer picker): a failure
   *  just leaves the list empty, it isn't toasted. */
  assignableUsers: (pr: PrId) =>
    call<Person[]>('assignable_users', { pr }, true),
  setReviewers: (req: ReviewersRequest) => call<null>('set_reviewers', { req }),
  setDraft: (req: DraftStateRequest) => call<null>('set_draft', { req }),
  updateBranch: (pr: PrId) => call<null>('update_branch', { pr }),
  react: (req: ReactRequest) => call<null>('react', { req }),
  editComment: (req: EditCommentRequest) => call<null>('edit_comment', { req }),
  commitSuggestions: (req: CommitSuggestionsRequest) =>
    call<null>('commit_suggestions', { req }),
  getSkill: (id: string, pr: PrId | null) =>
    call<SkillBody>('get_skill', { id, pr }),
  saveSkill: (req: SaveSkillRequest) => call<SkillInfo>('save_skill', { req }),
  pickFolder: () => call<string | null>('pick_folder'),
  /** A last-seen sha that's gone (`commit_not_found`) isn't toasted: the
   *  review forgets it and compares with nothing. */
  interdiff: (req: InterdiffRequest) =>
    call<InterdiffEntry[]>(
      'interdiff',
      { req },
      (f) => f.code === COMMIT_NOT_FOUND,
    ),
  loginStart: () => call<DeviceLogin>('login_start'),
  loginPoll: () => call<LoginState>('login_poll'),
  rerunCheck: (req: RerunCheckRequest) => call<null>('rerun_check', { req }),
  triage: (req: TriageRequest) => call<null>('triage', { req }),
  setLinearToken: (req: SetLinearTokenRequest) =>
    call<LinearStatus>('set_linear_token', { req }),
  linearStatus: () => call<LinearStatus>('linear_status'),
  linearIssues: (req: LinearIssuesRequest) =>
    call<LinearIssue[]>('linear_issues', { req }),
  findSymbol: (req: FindSymbolRequest) =>
    call<SymbolHit[]>('find_symbol', { req }),
  getBlob: (req: GetBlobRequest) => call<BlobResponse>('get_blob', { req }),
  /** `quiet`: a preview that fails is "No preview", never a toast. */
  filePreview: (req: FilePreviewRequest, quiet = false) =>
    call<FilePreviewAnswer>('file_preview', { req }, quiet),
  /** Settings → Sandbox: `null` outside sandbox mode. */
  sandboxStatus: () => call<SandboxStatus | null>('sandbox_status'),
  sandboxSetFault: (req: SandboxFaultRequest) =>
    call<SandboxStatus>('sandbox_set_fault', { req }),
  sandboxFireEvent: (id: string) =>
    call<SandboxStatus>('sandbox_fire_event', { id }),
  // ── spaces (docs/spaces.md; hidden behind build mode) ──
  /** A host without issues turns "start from #12" away with
   *  `host.unsupported`: New space says that in the issue field. */
  createSpace: (req: CreateSpaceRequest) =>
    call<Space>('create_space', { req }, (f) => f.code === HOST_UNSUPPORTED),
  /** New space's "From an issue" picker. `quiet`: the picker says what
   *  failed itself (a host without issues). */
  projectIssues: (req: ProjectIssuesRequest, quiet = false) =>
    call<SpaceIssue[]>('project_issues', { req }, quiet),
  listSpaces: (project: string | null) =>
    call<Space[]>('list_spaces', { project }),
  spaceSend: (req: SpaceSendRequest) => call<string>('space_send', { req }),
  /** A message holding a key, as typed, once: the composer asks twice
   *  first. A space on another computer always redacts. */
  spaceSendRaw: (req: SpaceSendRequest) =>
    call<string>('space_send_raw', { req }),
  /** "Send now": into the running turn when it can take it, else queued. */
  spaceSendNow: (req: SpaceSendRequest) =>
    call<string>('space_send_now', { req }),
  /** Send / Cancel / Edit on a queued message (docs/spaces.md §8). */
  spaceQueued: (req: SpaceQueuedRequest) => call<null>('space_queued', { req }),
  spaceStopTask: (space: string, task: string) =>
    call<null>('space_stop_task', { space, task }),
  spaceStop: (space: string, quiet = false) =>
    call<null>('space_stop', { space }, quiet),
  /** A space paused on usage limits: continue it now. */
  spacePauseContinue: (req: SpacePauseRequest) =>
    call<null>('space_pause_continue', { req }),
  /** A space paused on usage limits: stop waiting; its queue stays held. */
  spacePauseCancel: (req: SpacePauseRequest) =>
    call<null>('space_pause_cancel', { req }),
  spaceSkills: (space: string) => call<SkillInfo[]>('space_skills', { space }),
  projectSkills: (project: string) =>
    call<SkillInfo[]>('project_skills', { project }),
  setSpaceSettings: (req: SetSpaceSettingsRequest) =>
    call<Space>('set_space_settings', { req }),
  spaceReview: (req: SpaceReviewRequest) =>
    call<OpenPrResponse>('space_review', { req }),
  archiveSpace: (space: string, quiet = false) =>
    call<null>('archive_space', { space }, quiet),
  shipSpace: (req: ShipSpaceRequest) => call<Space>('ship_space', { req }),
  undoSpaceTurn: (space: string) => call<Space>('undo_space_turn', { space }),
  freshSpaceSession: (space: string) =>
    call<Space>('fresh_space_session', { space }),
  /** Merge the space's PR: the host's default method, auto-merge when it
   *  can't merge yet (docs/spaces.md §3). */
  mergeSpace: (req: MergeSpaceRequest) =>
    call<MergeSpaceResult>('merge_space', { req }),
  /** Continue after merge: a new branch on the base's fresh tip (§7). */
  continueSpace: (space: string) => call<Space>('continue_space', { space }),
  /** The space page's poll of its PR's checks: quiet, it's passive. */
  refreshSpacePr: (space: string) =>
    call<null>('refresh_space_pr', { space }, true),
  /** "Back to here": later turns undone (docs/spaces.md §3). */
  rewindSpace: (req: RewindSpaceRequest) =>
    call<Space>('rewind_space', { req }),
  /** Revert a file of the space's diff, as an undoable entry. */
  revertSpaceFile: (req: RevertSpaceFileRequest) =>
    call<Space>('revert_space_file', { req }),
  unarchiveSpace: (space: string, quiet = false) =>
    call<Space>('unarchive_space', { space }, quiet),
  /** Pin/unpin a space: pinned ones sort first (docs/spaces.md §3). */
  setSpacePinned: (req: SetSpacePinnedRequest, quiet = false) =>
    call<Space>('set_space_pinned', { req }, quiet),
  spaceSendFeedback: (req: SpaceFeedbackRequest) =>
    call<string>('space_send_feedback', { req }),
  /** "Base moved: N commits behind", from the copy on this Mac. A passive
   *  read: a failure just hides it, it isn't toasted. */
  spaceBaseStatus: (space: string) =>
    call<SpaceBaseStatus>('space_base_status', { space }, true),
  /** Update from base; while conflicts are resolving, completes the merge. */
  updateSpaceFromBase: (space: string) =>
    call<Space>('update_space_from_base', { space }),
  abortSpaceUpdate: (space: string) =>
    call<Space>('abort_space_update', { space }),
  /** "Fix with agent": the space PR's failing checks' logs as the next
   *  turn. */
  spaceFixCi: (req: SpaceFixCiRequest) => call<string>('space_fix_ci', { req }),
  /** Approve on a plan card: the next turn implements the plan. */
  approveSpacePlan: (space: string) =>
    call<string>('approve_space_plan', { space }),
  /** Your answers to the agent's `ask_user` questions. */
  answerSpaceQuestion: (req: SpaceAnswerRequest) =>
    call<null>('answer_space_question', { req }),
  /** The value for an agent's `secret_request` card: into the keychain
   *  ("Save to project") or memory ("Use once"). Never logged or stored. */
  answerSpaceSecret: (req: SpaceSecretAnswer) =>
    call<null>('answer_space_secret', { req }),
  /** "Store as secret instead" in a space's composer: the project's
   *  keychain on the computer the space runs on (sealed for it when that
   *  isn't this one). */
  putSpaceSecret: (space: string, name: string, value: string) =>
    call<null>('put_space_secret', { space, name, value }),
  /** The secrets that apply to a project (and a space): global, project
   *  and space ones — names and scopes, never a value. */
  listSecrets: (project: string, space: string | null = null) =>
    call<SecretEntry[]>('list_secrets', { project, space }, true),
  /** Adds or replaces a secret of a scope (`space` for the space scope). */
  setSecret: (
    scope: SecretScope,
    project: string,
    space: string | null,
    name: string,
    value: string,
  ) => call<null>('set_secret', { scope, project, space, name, value }),
  deleteSecret: (
    scope: SecretScope,
    project: string,
    space: string | null,
    name: string,
  ) => call<null>('delete_secret', { scope, project, space, name }),
  /** "Mirror into `<folder>`": on fresh, or resuming a paused one. */
  mirrorSpace: (space: string) => call<Space>('mirror_space', { space }),
  /** "Sync now": re-syncs a mirrored space into its folder by hand. */
  syncMirror: (space: string) => call<Space>('sync_mirror', { space }),
  /** "Mirror off": refused (unless `discard`) if the folder was edited.
   *  Quiet: the caller (the mirror banner) shows the refusal itself, with
   *  a Discard button, instead of a toast. */
  unmirrorSpace: (req: UnmirrorSpaceRequest) =>
    call<Space>('unmirror_space', { req }, true),
  /** What a space runs, where each command comes from, and trust. */
  spaceConfig: (space: string) =>
    call<SpaceConfigView>('space_config', { space }),
  /** "Run commands from this repo?": Allow (per project) / Not now. */
  spaceTrust: (req: SpaceTrustRequest) => call<Space>('space_trust', { req }),
  /** Retry a failed setup, or continue without it. */
  spaceSetup: (req: SpaceSetupRequest) => call<Space>('space_setup', { req }),
  /** "Set up with agent": no `spaces:` commands yet — ask the agent to
   *  look at the repo and write them. */
  spaceSetupAssist: (space: string) =>
    call<Space>('space_setup_assist', { space }),
  /** "Fix with agent": setup failed — ask the agent to fix the cause. */
  spaceFixSetup: (space: string) => call<Space>('space_fix_setup', { space }),
  /** Starts or stops the space's `run` command. */
  spaceRun: (req: SpaceRunRequest) => call<Space>('space_run', { req }),
  spaceLogs: (space: string) => call<SpaceLogLine[]>('space_logs', { space }),
  /** Starts a terminal in the space's worktree (docs/spaces.md "Terminal"). */
  openSpaceTerminal: (req: OpenTerminalRequest) =>
    call<SpaceTerminalInfo>('open_space_terminal', { req }),
  /** Bytes typed or pasted into it. */
  writeSpaceTerminal: (req: WriteTerminalRequest) =>
    call<null>('write_space_terminal', { req }),
  /** A new size in cells. */
  resizeSpaceTerminal: (req: ResizeTerminalRequest) =>
    call<null>('resize_space_terminal', { req }),
  /** Kills its shell. */
  closeSpaceTerminal: (terminal: string) =>
    call<null>('close_space_terminal', { terminal }),
  /** The space's open (or just-exited) terminals, with scrollback. */
  listSpaceTerminals: (space: string) =>
    call<SpaceTerminalInfo[]>('list_space_terminals', { space }),
  /** `@terminal` in the composer: the space's most recently active
   *  terminal's last lines, `null` when it has none open. */
  spaceTerminalMention: (space: string) =>
    call<TerminalMention | null>('space_terminal_mention', { space }),
  /** A project's merged config, read-only (Project settings → Spaces). */
  projectConfig: (project: string) =>
    call<EffectiveConfig>('project_config', { project }),
  /** Project settings → Config: each layer's file and YAML generated
   *  from the project's settings. */
  configDraft: (project: string) =>
    call<ConfigDraft>('config_draft', { project }),
  /** Live check while typing: shown inline, never toasted. */
  checkConfig: (req: CheckConfigRequest) =>
    call<ConfigCheck>('check_config', { req }, true),
  saveConfig: (req: SaveConfigRequest) =>
    call<SaveConfigResult>('save_config', { req }),
  /** Project settings → Languages, read again as installs settle: shown
   *  inline, never toasted. */
  codeIntelStatus: (project: string) =>
    call<CodeIntelStatus>('code_intel_status', { project }, true),
  /** A language's grammar and server: project settings → Languages →
   *  Install, or an install suggestion's Download. */
  codeIntelInstall: (language: string) =>
    call<null>('code_intel_install', { language }),
  /** An install suggestion's Not now: not suggested again. */
  codeIntelDecline: (language: string) =>
    call<null>('code_intel_decline', { language }),
  /** Deletes a language's downloaded server and grammar. Its refusal (a
   *  review or a space uses it) shows in the confirmation, not a toast. */
  codeIntelRemove: (language: string) =>
    call<null>('code_intel_remove', { language }, true),
  /** One project's language servers in reviews or in spaces, on or off:
   *  written to its local config file. */
  codeIntelSetLsp: (req: CodeIntelLspRequest) =>
    call<null>('code_intel_set_lsp', { req }),
  /** Hover text for the identifier under the pointer in a PR's diff;
   *  `null` when there is none. Never toasted: hovering is incidental. */
  codeIntelHover: (req: CodeHoverRequest) =>
    call<CodeHover | null>('code_intel_hover', { req }, true),
  /** Fleet (docs/fleet.md): spaces across your devices. The status and
   *  list reads are quiet: with no fleet they just leave it hidden. */
  fleetStatus: () => call<FleetStatus>('fleet_status', undefined, true),
  fleetSetSettings: (req: FleetSettingsRequest) =>
    call<FleetStatus>('fleet_set_settings', { req }),
  fleetTrustDevice: (req: FleetTrustRequest) =>
    call<FleetStatus>('fleet_trust_device', { req }),
  /** Signs a device of this account out of the fleet: it has to join again
   *  as a new device. */
  fleetRemoveDevice: (deviceId: string) =>
    call<FleetStatus>('fleet_remove_device', { deviceId }),
  /** "Move these N spaces to <device>?" after a hub reset: Move or Not now. */
  fleetRehome: (deviceId: string, accept: boolean) =>
    call<FleetStatus>('fleet_rehome', { deviceId, accept }),
  /** Sends this device's spaces' questions to a trusted phone or web app
   *  (a delegation it signs), or stops. */
  fleetDelegate: (deviceId: string, on: boolean) =>
    call<FleetStatus>('fleet_delegate', { deviceId, on }),
  /** `machine`: the container size, for a start on Theodore Cloud
   *  (`null`: the plan's default; a computer ignores it). */
  fleetStartSpace: (
    req: FleetStartRequest,
    machine: FleetMachineSize | null = null,
  ) => call<FleetRemoteSpace>('fleet_start_space', { req, machine }),
  fleetAnswer: (req: FleetAnswerRequest) => call<null>('fleet_answer', { req }),
  /** Requests from Claude via the cloud waiting for your yes here: quiet,
   *  with no fleet there are none. */
  fleetConfirms: () => call<FleetConfirm[]>('fleet_confirms', undefined, true),
  /** Allow or Deny one of them. */
  fleetConfirm: (req: FleetConfirmAnswer) =>
    call<null>('fleet_confirm', { req }),
  /** Auto mode for Claude via cloud, here or (`host_device`) on another
   *  computer you trust. */
  fleetSetAuto: (req: FleetAutoRequest) =>
    call<FleetStatus>('fleet_set_auto', { req }),
  // Automation (docs/automation.md "Desktop"): every failure is said in
  // place on its page (the cloud's code and a sentence), never toasted.
  automationStatus: () =>
    call<AutomationStatus>('automation_status', undefined, true),
  automationConnect: (provider: AutomationProvider) =>
    call<string>('automation_connect', { provider }, true),
  automationDisconnect: (req: AutomationDisconnectRequest) =>
    call<AutomationStatus>('automation_disconnect', { req }, true),
  automationRepos: () =>
    call<AutomationRepo[]>('automation_repos', undefined, true),
  automationSetRepo: (req: AutomationRepoRequest) =>
    call<AutomationRepo>('automation_set_repo', { req }, true),
  automationSchedules: () =>
    call<AutomationSchedule[]>('automation_schedules', undefined, true),
  automationSaveSchedule: (req: AutomationScheduleRequest) =>
    call<AutomationSchedule>('automation_save_schedule', { req }, true),
  automationDeleteSchedule: (id: string) =>
    call<null>('automation_delete_schedule', { id }, true),
  automationRuns: (limit: number) =>
    call<AutomationRun[]>('automation_runs', { limit }, true),
  automationStopRun: (id: string) =>
    call<null>('automation_stop_run', { id }, true),
  automationSetLocal: (on: boolean) =>
    call<AutomationStatus>('automation_set_local', { on }, true),
  fleetSpaces: () => call<FleetRemoteSpace[]>('fleet_spaces', undefined, true),
  /** Where you are, for routing questions: never toasted. */
  fleetPresence: (req: FleetPresenceRequest): Promise<null> =>
    quietCall('fleet_presence', { req }),
  /** A space's composer draft for your other devices (docs/fleet.md
   *  "Drafts"); `false`: not sent, tried again once connected. Quiet. */
  fleetDraftPut: (req: FleetDraftPut): Promise<boolean> =>
    call<boolean>('fleet_draft_put', { req }, true).catch(() => false),
  globalConfig: () => call<GlobalConfigInfo>('global_config'),
  /** Creates the global config from a template when missing, then opens
   *  it in the default editor. */
  openGlobalConfig: () => call<GlobalConfigInfo>('open_global_config'),
  /** Theodore account (Settings → Account, Onboarding). The sign-in
   *  dialog shows its own failures, so starting and polling don't toast. */
  accountStatus: () => call<AccountStatus>('account_status'),
  accountSignInStart: (req: AccountSignInRequest) =>
    call<AccountSignInStart>('account_sign_in_start', { req }, true),
  accountSignInPoll: () =>
    call<AccountSignInState>('account_sign_in_poll', undefined, true),
  accountSignInCancel: () => call<null>('account_sign_in_cancel'),
  accountSignOut: () => call<AccountStatus>('account_sign_out'),
  /** Finishes a sign-in that stopped at the organization list. Quiet: the
   *  sign-in screen shows the failure. */
  accountSignInChooseOrganization: (organizationId: string) =>
    call<AccountSignInState>(
      'account_sign_in_choose_organization',
      { organizationId },
      true,
    ),
  /** Switches the session into another organization. Quiet: Settings
   *  shows the failure next to the switcher; the old one stays. */
  accountSwitchOrganization: (organizationId: string) =>
    call<AccountStatus>(
      'account_switch_organization',
      { organizationId },
      true,
    ),
  /** The signed-in user's organizations, the personal one first. Quiet:
   *  without the list the switcher just stays hidden. */
  accountOrganizations: () =>
    call<AccountOrganization[]>('account_organizations', undefined, true),
  /** Every account signed in here, their organizations listed again
   *  (docs/cloud.md "Several accounts"). Quiet: the popover shows what it
   *  has. */
  accountAccounts: () =>
    call<AccountStatus>('account_accounts', undefined, true),
  /** Makes another account active, in one of its organizations. A failure
   *  is toasted: the popover has no room for it. */
  accountSwitch: (req: AccountSwitchRequest) =>
    call<AccountStatus>('account_switch', { req }),
  /** Signs one account out; the next becomes active. */
  accountSignOutOf: (userId: string) =>
    call<AccountStatus>('account_sign_out_of', { userId }),
  /** Deletes the active account in the cloud, then signs it out here;
   *  the next account becomes active, none: the gate closes. */
  accountDelete: () => call<AccountStatus>('account_delete'),
  /** The active account's organization's plan and usage; `null`: none to
   *  show (no cloud, or one without plans yet). Quiet: Settings just hides
   *  the plan. */
  accountPlan: () => call<AccountPlan | null>('account_plan', undefined, true),
  /** A billing portal URL to open in the browser (org admins). Quiet: the
   *  plan card says what failed. */
  accountBillingPortal: () =>
    call<string>('account_billing_portal', undefined, true),
  /** Settings → Cloud (docs/cloud-spaces.md "Agent tokens: the vault"):
   *  the page shows its own failures, so these are quiet. The core holds
   *  the account's token; a value goes in once and is never read back. */
  cloudSecrets: () =>
    call<CloudSecretsStatus>('cloud_secrets', undefined, true),
  cloudSecretPut: (req: CloudSecretPutRequest) =>
    call<CloudSecretsStatus>('cloud_secret_put', { req }, true),
  cloudSecretRemove: (agent: string) =>
    call<CloudSecretsStatus>('cloud_secret_remove', { agent }, true),
  cloudGithubLink: () =>
    call<CloudSecretsStatus>('cloud_github_link', undefined, true),
  cloudGithubUnlink: () =>
    call<CloudSecretsStatus>('cloud_github_unlink', undefined, true),
  /** Team plan (docs/team.md). `teamView` is the cached view, no network;
   *  `teamRefresh` asks the cloud again. Quiet: the Organization page and
   *  the store show their own failures (`team.plan_required` is a page,
   *  not a toast). */
  teamView: () => call<TeamView>('team_view', undefined, true),
  teamRefresh: () => call<TeamView>('team_refresh', undefined, true),
  teamCreate: (req: TeamCreateRequest) =>
    call<TeamView>('team_create', { req }, true),
  teamLeave: () => call<TeamView>('team_leave'),
  teamMembers: () => call<TeamMembers>('team_members', undefined, true),
  teamInvite: (req: TeamInviteRequest) =>
    call<TeamInvite>('team_invite', { req }, true),
  teamRevokeInvite: (id: string) => call<null>('team_revoke_invite', { id }),
  teamSetRole: (req: TeamSetRoleRequest) =>
    call<TeamMember>('team_set_role', { req }),
  teamRemoveMember: (userId: string) =>
    call<null>('team_remove_member', { userId }),
  teamSetRepos: (repos: string[]) =>
    call<TeamView>('team_set_repos', { repos }),
  teamAssign: (req: TeamAssignRequest) =>
    call<TeamView>('team_assign', { req }),
  teamPutSkill: (req: TeamSkillRequest) =>
    call<TeamView>('team_put_skill', { req }),
  teamDeleteSkill: (name: string) =>
    call<TeamView>('team_delete_skill', { name }),
  /** The app's own parser over the org config. Quiet: it runs as you type. */
  teamCheckConfig: (yaml: string) =>
    call<TeamConfigCheck>('team_check_config', { yaml }, true),
  teamSetConfig: (yaml: string | null) =>
    call<TeamView>('team_set_config', { yaml }),
  teamSetPolicy: (policy: TeamPolicy) =>
    call<TeamView>('team_set_policy', { policy }),
  teamAudit: (query: AuditQuery) =>
    call<AuditPage>('team_audit', { query }, true),
  /** The shell asks where to save and writes the file: its path, `null`
   *  when the dialog was cancelled. */
  teamAuditExport: (req: TeamAuditExportRequest) =>
    call<string | null>('team_audit_export', { req }),
  /** Quiet: the inbox's Team section says what failed in place. */
  teamInbox: () => call<TeamRepoPrs[]>('team_inbox', undefined, true),
  /** Brings the window forward after the browser hands the sign-in back.
   *  Cosmetic: a failure is ignored, never toasted. */
  focusWindow: (): Promise<null> =>
    getTransport()
      .invoke<null>('focus_window')
      .catch(() => null),
  /** A UI error for the core's log. Never throws, never toasts: a lost
   *  log line must not turn into another error. */
  logClient: (entry: ClientLog): Promise<null> =>
    quietCall('log_client', { entry }),
  /** A product event the UI alone can see. Never throws, never toasts. */
  trackUi: (event: UiEvent): Promise<null> => quietCall('track_ui', { event }),
  telemetryStatus: () => call<TelemetryStatus>('telemetry_status'),
  /** Records both sharing choices; the core applies them at once. */
  setTelemetry: (req: TelemetryChoice) =>
    call<TelemetryStatus>('set_telemetry', { req }),
  /** Builds a local zip of redacted logs and app info. Nothing is sent.
   *  The report view shows its own failure: no toast. */
  reportProblem: () => call<ProblemReport>('report_problem', undefined, true),
  revealReport: (path: string) => call<null>('reveal_report', { path }),
  /** "Report a problem" as a public GitHub issue: where it goes, as whom,
   *  or why it can't. The report view shows every failure: no toasts. */
  issueTarget: () => call<IssueTarget>('issue_target', undefined, true),
  /** Exactly the issue `submitIssue` posts for the same request. */
  previewIssue: (req: IssueRequest) =>
    call<IssuePreview>('preview_issue', { req }, true),
  submitIssue: (req: IssueRequest) =>
    call<ReportedIssue>('submit_issue', { req }, true),
  /** A problem report about a chat ("Report this", `/report`): the core
   *  drafts it and the report window opens on its `report_draft` event.
   *  Nothing is sent. */
  draftReport: (req: DraftReportRequest) =>
    call<ReportDraft>('draft_report', { req }),
  /** A report's files, copied into one folder for the user to add on
   *  GitHub themselves. Nothing is uploaded. */
  stageReportFiles: (attachments: string[]) =>
    call<StagedReportFiles>('stage_report_files', { attachments }, true),
  /** `null` means "can't tell" (an old local `git`, code `unsupported`) —
   *  the Merge dialog hides the list instead of toasting a routine
   *  degrade; any other failure still toasts like every other command. */
  conflicts: async (pr: PrId): Promise<ConflictFile[] | null> => {
    const opId = newOpId();
    try {
      return await getTransport().invoke<ConflictFile[]>(
        'conflicts',
        { pr },
        { opId },
      );
    } catch (e) {
      if (
        e &&
        typeof e === 'object' &&
        'code' in e &&
        (e as CommandError).code === 'unsupported'
      ) {
        return null;
      }
      if (e && typeof e === 'object' && 'code' in e && 'message' in e) {
        const failure = new CommandFailure(e as CommandError, opId);
        onFailure?.(failure);
        throw failure;
      }
      throw e;
    }
  },
};
