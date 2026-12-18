//! Spaces (docs/spaces.md): the stage before a pull request — an agent
//! writes the change in its own worktree, you review it, then it becomes a
//! PR. Hidden behind the UI's `FEATURES.buildMode` / `labs.build_mode`.

use serde::{Deserialize, Serialize};
use specta::Type;
use theodore_domain::{AgentId, Millis, PrId, Sha};

use crate::{MergeMethod, SpaceCheck, SpaceProcess, SpaceSetup};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SpaceStatus {
    /// No turn running.
    Idle,
    Running,
    /// The last turn errored, was interrupted, or the worktree is gone.
    Failed,
    Archived,
}

/// What the agent may do in a turn (docs/spaces.md §5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SpaceMode {
    /// Read, grep, MCP; no writes.
    Ask,
    /// Edit files inside the space.
    Edit,
    /// Edit, plus run shell commands (tests, installs) without asking. No
    /// sandbox of Theodore's own: the agent CLI runs as configured.
    Run,
    /// Read and explore, no edits; the turn ends with a plan you approve
    /// (the next turn implements it in `Space::build_mode`) or revise.
    Plan,
}

/// What a background task is (docs/spaces.md "Background tasks").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundTaskKind {
    /// A shell command.
    Command,
    /// A subagent.
    Subagent,
}

/// Where a background task stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundTaskStatus {
    Running,
    Completed,
    Failed,
    /// Stopped: by you, or Theodore ended it (`note` says why).
    Stopped,
    /// Ran past the cap and was cut (`note` says so).
    Cut,
    /// Its process is gone (Theodore restarted, or the agent crashed): how it
    /// ended isn't known.
    Lost,
}

/// One background task of a space's agent: running, or ended a moment ago.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct BackgroundTask {
    /// The CLI's task id: what Stop names.
    pub id: String,
    pub kind: BackgroundTaskKind,
    pub description: String,
    pub started_at: Millis,
    pub status: BackgroundTaskStatus,
    #[serde(default)]
    pub ended_at: Option<Millis>,
    /// Why, when Theodore ended it or lost track of it.
    #[serde(default)]
    pub note: Option<String>,
    /// The turn it started in.
    #[serde(default)]
    pub run: Option<String>,
    /// The tool call it belongs to: the row it links up with.
    #[serde(default)]
    pub call: Option<String>,
}

/// How a space was shipped (docs/spaces.md §1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ShipKind {
    /// Pushed to the host; `Space::pr` is (or is about to be) its PR.
    Pr,
    /// Merged into a local folder's checked-out branch.
    MergedLocally,
    /// Written as a branch in a local folder.
    Branch,
    /// A sub-space's change brought into its parent's worktree by the
    /// parent's agent (`space_merge`, docs/spaces.md "Sub-spaces"): the
    /// parent is `Space::parent`, `branch` its branch, and `sha` = `head`
    /// the checkpoint merged, so a later merge brings only the turns since.
    MergedIntoParent,
}

/// The space's last ship: the squashed commit and where it went.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceShipped {
    pub how: ShipKind,
    /// Branch it was pushed to / written as (the folder's branch for
    /// `merged_locally`).
    pub branch: String,
    /// The squashed commit last pushed or merged
    /// (`refs/theodore/shipped/<id>`).
    pub sha: Sha,
    /// The checkpoint it was made from: turns after it are "not pushed".
    pub head: Sha,
    /// Pushes to the PR branch so far, the first one included.
    pub pushes: u32,
    pub at: Millis,
}

/// Synced row `space`, id = `Space::id`. Core-owned: written only by the
/// space commands, never by a client transaction.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct Space {
    pub id: String,
    /// `Project::id` the space belongs to.
    pub project: String,
    pub name: String,
    /// What the space is for; sent as the first turn.
    pub goal: String,
    /// Branch name the work is shipped as: `<host login>/<slug>`, or
    /// `space/<slug>` with no login (a local folder, or offline).
    pub branch: String,
    /// Base branch name, and the commit the space forked from.
    pub base: String,
    pub base_sha: Sha,
    /// Last checkpoint (`refs/theodore/spaces/<id>`).
    pub head_sha: Sha,
    /// Absolute path of the space's worktree.
    pub worktree: String,
    pub status: SpaceStatus,
    pub agent: AgentId,
    #[serde(default)]
    pub model: Option<String>,
    pub mode: SpaceMode,
    /// The branch review (`open_branch` plumbing) the live diff and Review use.
    #[serde(default)]
    pub review_pr: Option<PrId>,
    /// The host PR, once opened: the link from drafting to review.
    #[serde(default)]
    pub pr: Option<PrId>,
    pub turns: u32,
    /// Run id of the turn in flight (`space:<id>:<message>`); its streaming
    /// text arrives as `Ephemeral::AgentDelta` under this id.
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// The agent's background tasks, running or just ended (docs/spaces.md
    /// "Background tasks"); ended ones go when the next turn starts.
    #[serde(default)]
    pub background_tasks: Vec<BackgroundTask>,
    /// The last Open PR / Push / Merge locally / Keep as branch.
    #[serde(default)]
    pub shipped: Option<SpaceShipped>,
    /// When the change was done: its PR merged, or it was merged locally /
    /// kept as a branch. `spaces.auto_archive_days` counts from here.
    #[serde(default)]
    pub done_at: Option<Millis>,
    /// Every turn's checkpoints, oldest first: what "Undo last turn" moves
    /// back to. Spaces from before it was recorded have none.
    #[serde(default)]
    pub turn_log: Vec<SpaceTurn>,
    /// TCP ports reserved for the space's life (`spaces.ports`): free when
    /// reserved, unique across live spaces, released on archive.
    #[serde(default)]
    pub ports: Vec<u16>,
    /// The "Setting up…" stage: copy, then `spaces.setup`, before turn 1.
    #[serde(default)]
    pub setup: Option<SpaceSetup>,
    /// The `spaces.run` command, while running or since it last ended.
    #[serde(default)]
    pub process: Option<SpaceProcess>,
    /// "Not now" to the repo's commands: they are skipped in this space.
    #[serde(default)]
    pub commands_denied: bool,
    /// The agent session the last turn ran in: the next turn with the same
    /// agent continues it instead of replaying the transcript.
    #[serde(default)]
    pub agent_session: Option<AgentSession>,
    /// Items a "Send to agent" already sent, and which turn carries them
    /// (docs/spaces.md §3 "Send N to agent"): kept so the same draft,
    /// finding or thread isn't sent twice, and so a finding it addressed
    /// can be dismissed in bulk once that turn ends.
    #[serde(default)]
    pub sent_feedback: Vec<SentFeedback>,
    /// Set when this space runs on another device (docs/fleet.md, a
    /// mirror of the host's space): actions go to the host through the
    /// fleet; local-only parts (worktree, diff, terminal) are the host's.
    #[serde(default)]
    pub remote: Option<SpaceRemote>,
    /// Set when another space's agent started this one on this device
    /// (docs/spaces.md "Sub-spaces"): shown under that space.
    #[serde(default)]
    pub parent: Option<SpaceParent>,
    /// The Theodore account that was active when the space was made (its
    /// user id): the account switcher counts the running spaces of the
    /// other accounts. `None` without an account, or from before it was
    /// recorded.
    #[serde(default)]
    pub account: Option<String>,
    pub created_at: Millis,
    pub updated_at: Millis,
    /// When the space last had something for you: a turn ended or failed
    /// (a plan is ready when its turn ends), or a question came. The ●
    /// compares this, not `updated_at`, which other writes bump too. Always
    /// written with `updated_at`, which the page's seen mark stores. `None`
    /// on spaces with no such event since it was added.
    #[serde(default)]
    pub attention_at: Option<Millis>,
    /// A short chat title the chat agent proposed from the goal, shown
    /// instead of its raw first line (`ui/src/ui/space/spaces.ts`'s
    /// `defaultTitle`); `None` until that run lands or when it failed.
    #[serde(default)]
    pub title: Option<String>,
    /// The earlier conversation, summarized once and cached: what a turn
    /// that can't resume its agent session prepends instead of replaying
    /// the whole transcript (docs/spaces.md §5 "One session per space").
    #[serde(default)]
    pub handoff_summary: Option<String>,
    /// The running turn's progress tracker (`update_progress`); cleared
    /// when the turn ends.
    #[serde(default)]
    pub progress: Option<crate::SpaceProgress>,
    /// An Update from base Theodore started and the agent is resolving:
    /// set while its merge conflicts (docs/spaces.md §6).
    #[serde(default)]
    pub updating: Option<SpaceUpdate>,
    /// Earlier rounds, oldest first: each PR of the space that merged
    /// before "Continue" moved it to a new branch (docs/spaces.md §7).
    #[serde(default)]
    pub rounds: Vec<SpaceRound>,
    /// Told to the agent at the start of the next turn, then cleared: the
    /// previous PR merged and the work goes on on a new branch.
    #[serde(default)]
    pub continue_note: Option<String>,
    /// Set when the space started on an existing branch or PR
    /// (`CreateSpaceRequest::start_from`): its tip when the space forked.
    /// Shipping fast-forwards onto `branch` from here instead of squashing
    /// onto `base_sha` — `branch` already exists on the host.
    #[serde(default)]
    pub fork_sha: Option<Sha>,
    /// Set when the space started from a host issue: its number in the
    /// project's repo. `ship_space`'s PR body says "Closes #<n>".
    #[serde(default)]
    pub issue: Option<u64>,
    /// Pinned spaces sort first in the sidebar and ⌘K (docs/spaces.md §3).
    /// Set only by `set_space_pinned`, never by a client transaction.
    #[serde(default)]
    pub pinned: bool,
    /// The mode that writes, Edit or Run, a turn last ran in: what an
    /// approved plan is implemented in. `None` = Edit.
    #[serde(default)]
    pub build_mode: Option<SpaceMode>,
    /// The agent's `ask_user` questions waiting for your answer; the turn
    /// is paused on them.
    #[serde(default)]
    pub question: Option<SpaceQuestion>,
    /// Mirroring into the project's local folder (docs/spaces.md "Mirror
    /// into a local folder"); `None` when it was never turned on, or after
    /// Mirror off. At most one space of a project mirrors at a time.
    #[serde(default)]
    pub mirror: Option<SpaceMirror>,
    /// The worktree's own `HEAD` when `head_sha` was taken (a checkpoint
    /// is a snapshot on top of it); `None`: `head_sha` is that `HEAD`
    /// (a new space, or a checkpoint from before snapshots).
    #[serde(default)]
    pub worktree_head: Option<Sha>,
    /// The effort this space's turns run at (`agents.<id>.effort`'s values).
    /// `None` follows that setting: spaces from before efforts were per
    /// space, until changed here.
    #[serde(default)]
    pub effort: Option<String>,
    /// Created with nothing to start from: no goal, no first turn, called
    /// "New space" (docs/spaces.md §3 "New space"). The first message with
    /// words in it ends this: it becomes the goal and names the space.
    #[serde(default)]
    pub blank: bool,
    /// Waiting for usage limits to reset (docs/spaces.md "Usage limits"):
    /// continues on its own at `until`, unless cancelled.
    #[serde(default)]
    pub paused: Option<crate::SpacePause>,
    /// A turn Theodore paused to restart (an update, a quit; docs/spaces.md
    /// §7 "Restart with turns running"): set when the turn is interrupted,
    /// cleared when the next launch resumes it.
    #[serde(default)]
    pub restart_pause: Option<SpaceRestartPause>,
    /// What started the space when automation did (docs/automation.md,
    /// fleet protocol 15): the issue, PR, thread or schedule it came
    /// from, shown as a badge, and how its turns ship by themselves.
    /// `None` for a space a person or an agent started.
    #[serde(default)]
    pub source: Option<SpaceSource>,
    /// The web URL of `pr`, kept with it (`None` while there is no PR,
    /// or from before it was recorded): the mirrored row carries it, so
    /// the cloud's automation device and the phone read the PR link from
    /// the host's own signed row.
    #[serde(default)]
    pub pr_url: Option<String>,
    /// The worktree's git state as Theodore last observed it
    /// (docs/spaces.md "Agents run any git command"): the branch the agent
    /// is on, its upstream and remote, and the phase derived from them.
    /// `None` until the first observation. Written only by the observer.
    #[serde(default)]
    pub git: Option<SpaceGit>,
    /// How full the agent's context window is (docs/spaces.md "Context
    /// window"): from the last request's usage. `None` until the agent
    /// reports one (Codex and Gemini report none).
    #[serde(default)]
    pub context: Option<SpaceContext>,
}

/// The agent's context window, as of its last request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceContext {
    /// Tokens the context holds.
    pub used: u64,
    /// The model's window; `None` until the CLI says (its first result).
    #[serde(default)]
    pub window: Option<u64>,
    pub at: Millis,
}

/// Where in its life the space's branch is, derived from what git and the
/// host show, never from a ship call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SpaceGitPhase {
    /// Nothing of it is on the remote.
    Draft,
    /// The branch is on the remote, no PR.
    Pushed,
    /// The branch's PR is open (draft or ready).
    PrOpen,
    /// The branch's PR merged.
    Merged,
    /// The branch's PR was closed unmerged.
    Closed,
}

/// What Theodore saw in a space's worktree (`Space::git`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceGit {
    /// The branch `HEAD` is on; `None`: detached (a new space's normal state).
    #[serde(default)]
    pub branch: Option<String>,
    pub head: Sha,
    /// The branch's configured upstream (`origin/<branch>`), if any.
    #[serde(default)]
    pub upstream: Option<String>,
    /// Commits `HEAD` is ahead of / behind its upstream, when it has one.
    #[serde(default)]
    pub ahead: Option<u32>,
    #[serde(default)]
    pub behind: Option<u32>,
    /// The branch's tip on the remote; `None`: not there, or never asked
    /// (offline, a local folder).
    #[serde(default)]
    pub remote_tip: Option<Sha>,
    /// The remote has had the branch at some observation: tells a deleted
    /// branch from one never pushed.
    #[serde(default)]
    pub was_pushed: bool,
    /// The branch was on the remote and is gone now.
    #[serde(default)]
    pub remote_deleted: bool,
    /// `HEAD` is on the base branch's own name: the agent works on, or
    /// pushed to, the base.
    #[serde(default)]
    pub on_base: bool,
    pub phase: SpaceGitPhase,
    pub observed_at: Millis,
}

/// Where an automation-started space comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SpaceSourceKind {
    Github,
    Linear,
    Slack,
    Schedule,
}

/// What the host does when a turn of an automation-started space ends with
/// changes (docs/spaces.md "Started by automation").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SpaceSourceShip {
    /// Open a draft PR into `base`; later turns push to it.
    DraftPr,
    /// Push to the space's branch; no PR is opened.
    Push,
    /// Nothing ships by itself.
    None,
}

/// `Space::source`: the fleet's `SpaceSource` (protocol 15) as the host
/// keeps it, same fields in the same order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceSource {
    pub kind: SpaceSourceKind,
    /// The issue, PR, Slack thread or schedule page (https).
    pub url: String,
    /// "owner/repo#12: Fix login": the badge's tooltip.
    pub title: String,
    /// `owner/name` of the repo the space works on.
    pub repo: String,
    /// The existing branch the space works on, when it was given one.
    #[serde(default)]
    pub branch: Option<String>,
    /// The base of the branch and the PR; `None`: the project's default.
    #[serde(default)]
    pub base: Option<String>,
    pub ship: SpaceSourceShip,
    /// The automation run that started it.
    pub run_id: String,
}

/// Why Theodore restarted with turns running.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RestartReason {
    /// Restarting into a downloaded update.
    Update { version: String },
    /// The user quit the app.
    Quit,
    /// A restart for another reason.
    Restart,
}

/// A turn paused for a restart: what the next launch needs to resume it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceRestartPause {
    /// The paused turn (`Space::run`).
    pub run: String,
    /// Your message that started the paused turn.
    pub message: String,
    pub agent: AgentId,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    pub mode: SpaceMode,
    /// The agent session to resume, as the space knew it when paused
    /// (`Space::agent_session` is the one the resume reads).
    #[serde(default)]
    pub session: Option<AgentSession>,
    pub reason: RestartReason,
    pub at: Millis,
    /// The agent didn't stop in time and was killed; its session is still
    /// resumed.
    #[serde(default)]
    pub killed: bool,
}

/// A merge of the base into the space, left in progress on conflicts
/// (docs/spaces.md §6 "Update from base"). Theodore commits it once the
/// agent has resolved them; Abort goes back to `from`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceUpdate {
    /// The base's tip being merged in; `base_sha` once committed.
    pub base_tip: Sha,
    /// The checkpoint the merge started from.
    pub from: Sha,
    /// Files with conflicts, as of the last look.
    #[serde(default)]
    pub conflicts: Vec<String>,
    pub started_at: Millis,
}

/// How far the space's base branch moved on since its `base_sha`, as of
/// the project's last fetch (`space_base_status`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceBaseStatus {
    /// The base branch's tip in Theodore's copy of the repo.
    pub base_tip: Sha,
    /// Commits on the base since `base_sha`.
    pub behind: u32,
}

/// Questions the agent asked mid-turn (`ask_user` on `space-tools`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceQuestion {
    pub id: String,
    /// The turn that asked (`Space::run`).
    pub run: String,
    /// 1–3, each with 2–4 options; "Other" is always offered too.
    pub questions: Vec<SpaceQuestionItem>,
    pub asked_at: Millis,
    /// Set when this is a `secret_request`, not an `ask_user`: the card is a
    /// masked field, answered with [`SpaceSecretAnswer`] on this computer
    /// only (never through [`SpaceAnswerRequest`], never over the fleet).
    #[serde(default)]
    pub secret: Option<SecretAsk>,
}

/// What a `secret_request` asks for (docs/spaces.md "Secrets"). The value
/// is never part of any type that reaches the transcript, the store or a
/// log: it travels in [`SpaceSecretAnswer`] straight to the keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SecretAsk {
    /// The environment variable it becomes: `UPPER_SNAKE`.
    pub name: String,
    /// Why the agent needs it, shown on the card.
    pub reason: String,
}

/// Whose a stored secret is (docs/spaces.md "Secrets"). A space's wins over
/// its project's, which wins over a global one of the same name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SecretScope {
    /// One space only.
    Space,
    /// Every space of the project.
    Project,
    /// Every space of every project.
    Global,
}

/// One stored secret as Settings lists it: its name and scope, never its
/// value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SecretEntry {
    pub name: String,
    pub scope: SecretScope,
}

/// Your value for a [`SecretAsk`]. Deliberately no `Debug`: it must not
/// end up in a log by accident.
#[derive(Clone, Serialize, Deserialize, Type)]
pub struct SpaceSecretAnswer {
    pub space: String,
    /// `SpaceQuestion::id`.
    pub question: String,
    pub value: String,
    /// "Save to project": keeps it in the keychain for the project's next
    /// spaces too; otherwise "Use once": this space, until Theodore quits.
    pub save: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceQuestionItem {
    pub question: String,
    pub options: Vec<String>,
    /// Several options may be picked.
    #[serde(default)]
    pub multi: bool,
}

/// Your answers to a [`SpaceQuestion`], one per question, in order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceAnswerRequest {
    pub space: String,
    /// `SpaceQuestion::id`.
    pub question: String,
    pub answers: Vec<SpaceAnswerItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceAnswerItem {
    /// The options picked, as written.
    #[serde(default)]
    pub selected: Vec<String>,
    /// Free text under "Other".
    #[serde(default)]
    pub other: Option<String>,
}

/// One merged round of a continued space.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceRound {
    /// The PR that merged, and its branch.
    pub pr: PrId,
    pub branch: String,
    /// The base the round forked from, and its last pushed checkpoint.
    pub base_sha: Sha,
    pub head_sha: Sha,
    /// When "Continue" started the next round.
    pub at: Millis,
}

/// One agent CLI session a space's turns continue (docs/spaces.md §5
/// "One session per space"): Claude Code's session id, Codex's thread id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AgentSession {
    pub agent: AgentId,
    pub id: String,
    /// The worktree it ran in. Claude Code keeps sessions per directory, so
    /// one from another path can't be resumed.
    pub cwd: String,
    /// The agent account it ran on (`AgentAccount::id`); `None`: the
    /// default one. A session lives in its account's config dir.
    #[serde(default)]
    pub account: Option<String>,
}

/// The space whose agent started this one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceParent {
    /// `Space::id` of the parent (local).
    pub space: String,
    /// 1 for a child of a top-level space, 2 for its child; at most
    /// `spaces.max_depth`.
    pub depth: u32,
}

/// Where a mirrored space runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SpaceRemote {
    /// The fleet id (`rs_…`).
    pub space: String,
    pub host_device: String,
    /// The host's name as pinned on this device.
    pub host_name: String,
    /// The host's project name (`project` is the host's id, not one here).
    pub project_name: String,
    /// Started from this device (vs followed through a delegation).
    pub started_here: bool,
}

/// One agent turn of a space: the messages it answered and the checkpoint
/// it moved the space from and to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceTurn {
    /// The `chat_message` id of your message that started it; the reply's
    /// own for a turn the CLI started by itself.
    pub message: String,
    /// The `chat_message` id of the agent's reply.
    pub reply: String,
    /// Checkpoint before the turn, and after it (equal when nothing changed).
    pub before: Sha,
    pub after: Sha,
    /// Undone: the space went back to `before`; the transcript keeps the
    /// turn, the next turns' prompts leave it out.
    #[serde(default)]
    pub undone: bool,
    /// `spaces.check` after the turn, when it changed files.
    #[serde(default)]
    pub check: Option<SpaceCheck>,
    /// Messages of yours sent into it while it ran ("Send now"):
    /// `chat_message` ids, undone with it.
    #[serde(default)]
    pub steered: Vec<String>,
    /// The turn completed an Update from base: the `base_sha` before it,
    /// which Undo puts back.
    #[serde(default)]
    pub base_before: Option<Sha>,
    /// A Plan-mode turn's plan: the reply shows as a plan card with
    /// Approve / Revise.
    #[serde(default)]
    pub plan: Option<String>,
    /// The worktree's `HEAD` at `before` and at `after` (a checkpoint is a
    /// snapshot on top of it); `None`: that checkpoint is `HEAD` itself.
    #[serde(default)]
    pub before_head: Option<Sha>,
    #[serde(default)]
    pub after_head: Option<Sha>,
    /// Not an agent turn but your Revert of these files in the diff: its
    /// `reply` is its own `message`, and the next turn's prompt says so.
    #[serde(default)]
    pub reverted: Vec<String>,
    /// Ended by Stop: what it left isn't an outcome to announce.
    #[serde(default)]
    pub stopped: bool,
}

/// Where a new space's work starts (docs/spaces.md §3 "New space"), instead
/// of a fresh branch off the project's default.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum SpaceStart {
    /// A host issue — a pasted URL, or `#<number>` / a bare number in the
    /// project's repo. `goal` becomes the issue's title + body + a link;
    /// the number is kept so `ship_space` can say "Closes #<number>".
    Issue(String),
    /// An existing remote branch: its tip becomes the worktree, the
    /// project's default branch stays `base`. Shipping pushes to this same
    /// branch (fast-forward, never forced) instead of `<login>/<slug>`.
    Branch(String),
    /// An existing PR's branch (same as `Branch`), plus `Space::pr` so the
    /// space opens "In review" right away.
    Pr(u64),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct CreateSpaceRequest {
    pub project: String,
    /// What should change. Sent as the first turn unless empty. Ignored
    /// (replaced by the issue's title + body) with `start_from: Issue`.
    pub goal: String,
    /// Defaults to a slug of the goal.
    #[serde(default)]
    pub name: Option<String>,
    /// Defaults to `<host login>/<name>` (`space/<name>` without a login);
    /// ignored with `start_from: Branch` / `Pr`, which keep that branch.
    #[serde(default)]
    pub branch: Option<String>,
    /// Defaults to the project's default branch.
    #[serde(default)]
    pub base: Option<String>,
    /// Defaults to the `agents.chat` setting.
    #[serde(default)]
    pub agent: Option<AgentId>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub start_from: Option<SpaceStart>,
    /// Defaults to the `agents.<id>.effort` setting.
    #[serde(default)]
    pub effort: Option<String>,
    /// Defaults to Edit.
    #[serde(default)]
    pub mode: Option<SpaceMode>,
}

/// New space's "From an issue" picker: the project's open issues, the
/// viewer's own first (`HostAdapter::open_issues`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct ProjectIssuesRequest {
    pub project: String,
}

/// One issue, wire shape of `theodore_ports::TrackedIssue`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceIssue {
    pub number: u64,
    pub title: String,
    pub body: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceSendRequest {
    pub space: String,
    pub text: String,
    /// Switches the space's agent from this turn on.
    #[serde(default)]
    pub agent: Option<AgentId>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub mode: Option<SpaceMode>,
    /// `save_attachment` ids sent with the message.
    #[serde(default)]
    pub attachments: Option<Vec<String>>,
    /// From this turn on; `None` keeps the space's.
    #[serde(default)]
    pub effort: Option<String>,
    /// Other spaces mentioned (`@`, docs/spaces.md "Mentions"): their ids.
    #[serde(default)]
    pub mentions: Option<Vec<String>>,
    /// The sender's own id for this message, kept on its row and echoed
    /// back by whoever stores it (a fleet host): the sender's optimistic
    /// copy is replaced by the row with this id, never shown beside it.
    /// At most 64 of `[A-Za-z0-9_.:-]`; anything else is dropped.
    #[serde(default)]
    pub client_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceReviewRequest {
    pub space: String,
    /// Also group the diff by meaning (Review); `false` for the live diff.
    pub group: bool,
}

/// What "ship" does (docs/spaces.md §1, §12).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ShipAction {
    /// Host project: squash, push the branch, open a ready PR.
    OpenPr,
    /// Same, as a draft.
    OpenDraftPr,
    /// The space has a PR: push the turns since as one new commit.
    Push,
    /// Local folder: merge into its checked-out branch.
    MergeLocally,
    /// Local folder: write the branch only.
    KeepBranch,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct ShipSpaceRequest {
    pub space: String,
    pub action: ShipAction,
    /// Commit message / PR title; defaults to the goal's first line (Push:
    /// the latest message since the last push).
    #[serde(default)]
    pub title: Option<String>,
}

/// A review comment sent to a space's agent (docs/spaces.md §3): it must
/// belong to the space's PR or to its own branch review.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum SpaceFeedback {
    /// A review thread (`Thread::id`), every comment quoted.
    Thread(String),
    /// A draft comment (`Draft::id`).
    Draft(String),
    /// A finding (`Finding::id`).
    Finding(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceFeedbackRequest {
    pub space: String,
    pub items: Vec<SpaceFeedback>,
}

/// One item a "Send to agent" sent, and the turn it went as — `Space::turns`
/// once that turn finishes (`space_send_feedback`, docs/spaces.md §3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SentFeedback {
    pub item: SpaceFeedback,
    pub turn: u32,
}

/// "Fix with agent" on a space PR's failing checks (docs/spaces.md "Fix
/// CI"): fetches each failed job's log and sends them to the space's agent
/// as one turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceFixCiRequest {
    pub space: String,
}

/// Merge a space's PR from the space page (docs/spaces.md §3).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct MergeSpaceRequest {
    pub space: String,
    /// One of the repo's allowed methods; defaults to the host's default.
    #[serde(default)]
    pub method: Option<MergeMethod>,
}

/// What `merge_space` asked the host for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct MergeSpaceResult {
    pub method: MergeMethod,
    /// Auto-merge: the PR merges itself once its checks and reviews pass.
    pub auto: bool,
    /// Added to the base branch's merge queue instead.
    pub queue: bool,
}

/// "Pin"/"Unpin" on a space (docs/spaces.md §3): sidebar context menu and
/// ⌘K.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SetSpacePinnedRequest {
    pub space: String,
    pub pinned: bool,
}

/// Changes what a space's next turn runs with, right away and for that
/// space only (docs/spaces.md §3 "New space"). `None` leaves a field as it
/// is; another `agent` starts from that agent's settings unless it comes
/// with its own `model` / `effort`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SetSpaceSettingsRequest {
    pub space: String,
    #[serde(default)]
    pub agent: Option<AgentId>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub mode: Option<SpaceMode>,
}

/// Mirroring into a local folder project ("Try in my folder" — some
/// projects can't run from a separate worktree: fixed ports, one local
/// database, a docker compose stack, an IDE run config bound to the
/// folder's own path).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum MirrorStatus {
    /// Writing into the folder after every turn and on "Sync now".
    On,
    /// Was on when Theodore last closed; nothing is written until you
    /// resume it (never auto-writing into your folder on startup).
    Paused,
}

/// `Space::mirror`: the folder's own state before mirroring began (what
/// Mirror off restores), and the running set of paths mirroring has ever
/// touched there (what Mirror off only needs to look at or rewrite).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SpaceMirror {
    pub status: MirrorStatus,
    /// The folder's `HEAD` when mirroring turned on.
    pub remembered_head: Sha,
    /// The folder's checked-out branch at that point, for display only.
    #[serde(default)]
    pub remembered_branch: Option<String>,
    /// The last space checkpoint written into the folder; `None` before
    /// the first sync lands.
    #[serde(default)]
    pub mirrored_head: Option<Sha>,
    /// Every path a sync has ever written or removed in the folder, oldest
    /// first, deduplicated: what Mirror off restores or checks for edits,
    /// even a path the space added and then removed again (no net
    /// difference between the remembered `HEAD` and the latest checkpoint,
    /// but still touched).
    #[serde(default)]
    pub touched: Vec<String>,
    pub updated_at: Millis,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct UnmirrorSpaceRequest {
    pub space: String,
    /// Overwrite edits made in the folder while mirroring was on, instead
    /// of refusing and naming them.
    #[serde(default)]
    pub discard: bool,
}
