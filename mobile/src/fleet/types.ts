/**
 * The fleet as this app sees it (docs/fleet.md, docs/mobile.md). Wire types
 * come from `src/gen/fleet.ts` (generated from Rust; never edited).
 * `FleetClient` is implemented in `src/fleet/client.ts`; screens read the
 * zustand store in `src/state/fleet.ts` and call the client's methods.
 */
import type {
  BlobRef,
  ConfirmAction,
  FleetMode,
  MachineSize,
  McpAuto,
  MirroredSubSpace,
  QueuedMessageAction,
} from '../gen/fleet';
import type { CloudOfferView } from '../ui/cloud';
import type { SpaceContext } from './contract';
import type { SpaceMirror } from './mirror';
import type { SubCounts } from './rules';

export type { BlobRef } from '../gen/fleet';

/** A file to send: its bytes, name and mime type (docs/mobile.md "Files"). */
export interface FileToSend {
  bytes: Uint8Array;
  name: string;
  mime: string;
}

export type ConnectionState = 'off' | 'connecting' | 'connected' | 'error';

/** A model a host lists for an agent (`FleetModelInfo`, shape-checked). */
export interface FleetModelView {
  id: string;
  label: string;
  /** Levels `effort` may name with this model; empty: none. */
  efforts: string[];
  defaultEffort: string | null;
}

/**
 * An agent a host runs for remote spaces (`FleetAgentInfo`, docs/fleet.md
 * "Agent, model and effort"): what a start or send may pick there.
 */
export interface FleetAgentView {
  id: string;
  label: string;
  /** What runs when a request names no model; `null`: the CLI's own. */
  defaultModel: string | null;
  /** What runs when a request names no effort. */
  defaultEffort: string | null;
  models: FleetModelView[];
  /** A team policy caps effort here: no Ultracode beyond what's listed
   *  (src/ui/teamPolicy.ts). */
  effortCapped?: boolean;
}

/**
 * An agent, model or effort picked for a start or a send, from what the
 * host lists. `null` / absent: not picked (a start: the host's default; a
 * send: the space's own).
 */
export interface AgentPicks {
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
}

/**
 * A computer's auto mode for one Claude via the cloud (`mcp`) device it
 * pins (`DeviceInfo.mcp_auto`, docs/fleet.md "Auto mode"), shape-checked.
 */
export interface McpAutoView {
  /** The `mcp` device. */
  deviceId: string;
  /** Its listed name, else "Claude via cloud". */
  name: string;
  /** `off` once `untilMs` has passed. */
  auto: McpAuto;
  /** Unix ms it ends; `null`: until turned off. */
  untilMs: number | null;
}

export interface FleetDeviceView {
  deviceId: string;
  name: string;
  /** desktop | daemon | mobile | web | mcp | cloud */
  kind: string;
  os: string;
  online: boolean;
  acceptsRemote: boolean;
  maxMode: FleetMode;
  projects: { id: string; name: string }[];
  /** Agents a start or send may pick, its default first; empty from a host
   *  older than the field (then none is offered or sent). */
  agents: FleetAgentView[];
  publicKey: string;
  /** 8 groups of 4 hex, as the desktop shows it. */
  fingerprint: string;
  /** Pinned on this device. */
  trusted: boolean;
  thisDevice: boolean;
  /** A computer's auto mode per `mcp` device it pins; empty elsewhere. */
  mcpAuto: McpAutoView[];
  /** Theodore Cloud's offer (sizes, plan hours); absent / null elsewhere
   *  (docs/cloud-spaces.md "Machines and plans"). */
  cloud?: CloudOfferView | null;
}

/**
 * A request from Claude via the cloud waiting on a pinned computer for a
 * person's Allow / Deny (`RemoteConfirm`, verified with the host's pin).
 */
export interface ConfirmView {
  confirmId: string;
  hostDevice: string;
  /** The host's pinned name. */
  hostName: string;
  mcpDevice: string;
  action: ConfirmAction;
  mode: FleetMode;
  /** `start`: the project, as the host names it; else "". */
  projectName: string;
  /** `send` / `approve_plan`: the space, as the host names it; else "". */
  spaceName: string;
  /** The goal or the message. */
  text: string;
  /** Unix ms: refused on the host unless answered before. */
  expiresAtMs: number;
}

export type SpaceStatus =
  'starting' | 'running' | 'idle' | 'waiting' | 'stopped' | 'failed';

export interface QuestionView {
  askId: string;
  space: string;
  /** "<pinned host name> · <space name>" */
  from: string;
  questions: { question: string; options: string[]; multi: boolean }[];
}

export interface SpaceView {
  space: string;
  hostDevice: string;
  hostName: string;
  originDevice: string;
  projectName: string;
  name: string;
  branch: string;
  status: SpaceStatus;
  mode: FleetMode;
  lastReply: string | null;
  question: QuestionView | null;
  /** Started from this device (vs followed through a delegation). */
  startedHere: boolean;
  error: string | null;
  /**
   * Archived on the host (its row says so, or `archiveSpace` succeeded):
   * still tracked, so Undo (`unarchiveSpace`) is instant, but left out of
   * the published list. Never `true` on a listed space.
   */
  archived?: boolean;
  /**
   * Unix ms of its last activity, for the drawer's "Today / Yesterday"
   * groups: the host's mirrored row's `updated_at`, else when something of
   * it last arrived here. Set when published, never saved.
   */
  activeAt?: number;
  /**
   * Its host lists it as a sub-space of another space: browsed in that
   * parent's screen, not a row of the drawer. Set when published, never
   * saved.
   */
  nested?: boolean;
}

export type LineKind =
  | 'started'
  | 'status'
  | 'turn'
  | 'tool'
  | 'reply'
  | 'ended'
  | 'question'
  | 'gap';

/** A message sent until its host answers (docs/mobile.md "Optimistic sends"). */
export interface Delivery {
  /** Stops sending it: its row arrived, or you took it back. */
  signal?: AbortSignal;
  /** The host is slow to answer; it is still being sent. */
  onWaiting?: () => void;
}

/** What the host did with a message: ran it, or queued it behind the
 *  running turn (`position` 1 runs next). */
export interface SendResult {
  /** The chat row's id on the host (its mirrored `chat_message`); `null`
   *  from a host that doesn't say. */
  message: string | null;
  queued: boolean;
  position: number | null;
}

export interface SpaceLine {
  seq: number;
  kind: LineKind;
  text: string;
}

/** One of a sub-space's last messages (`read_space`), shape-checked. */
export interface SubSpaceMessage {
  /** `user`, `space:<id>` (another space's agent), or the agent's name. */
  from: string;
  at: number;
  text: string;
  truncated: boolean;
}

/**
 * A space on a host read by its local id (`read_space`, docs/fleet.md "Any
 * space on a computer"): what the sub-space screen shows. Every field is
 * shape-checked (`src/fleet/rules.ts` `spaceReadOf`): it is the host's
 * signed word, but still another device's text.
 */
export interface SubSpaceRead {
  /** Its local id on the host. */
  space: string;
  title: string;
  /** `setting_up`, `running`, `question`, `waiting`, `idle`, `failed`, `archived`. */
  status: string;
  mode: FleetMode | null;
  agent: string | null;
  turns: number;
  done: boolean;
  goal: string;
  branch: string;
  progress: { label: string; state: 'pending' | 'active' | 'done' }[];
  progressNote: string | null;
  /** The newest, oldest first. */
  messages: SubSpaceMessage[];
  /** The running turn's text so far. */
  live: string | null;
  question: {
    ask: string;
    questions: { question: string; options: string[]; multi: boolean }[];
  } | null;
  error: string | null;
  /** The agent's context window (`read_space`'s `context`); `null`/absent:
   *  the agent reports none, or an older host. */
  context?: SpaceContext | null;
}

/**
 * A space on one of the user's computers that this phone neither started
 * nor follows, as that computer lists it (`list_spaces`, docs/mobile.md
 * "The list comes from the cloud"): its verified, shape-checked word. It
 * opens like a sub-space, read by its local id (`read_space`, `send_to`).
 */
export interface ComputerSpaceView {
  hostDevice: string;
  /** The computer's pinned name. */
  hostName: string;
  /** Its local id on that computer. */
  space: string;
  /** Its fleet id when the computer names one (`fleet_space`): its draft key. */
  fleetSpace?: string | null;
  /** The space's name there (its branch-like slug). */
  name: string;
  title: string;
  project: string;
  /** As `spaces_list` says it: `setting_up`, `running`, `question`, … */
  status: string;
  mode: FleetMode | null;
  /** Unix ms of its last activity. */
  activeAt: number;
  /** The computer is online now; else its last known rows, dimmed. */
  online: boolean;
  /**
   * Its live sub-spaces on that computer (any depth, parents first), as
   * listed by an older host or read with it (`read_space`): its screen's
   * tree, counted on its row when `subCounts` isn't there.
   */
  subSpaces: MirroredSubSpace[];
  /** Its live sub-spaces as its computer counts them (a paging host). */
  subCounts?: SubCounts | null;
}

export interface FleetSnapshot {
  connection: ConnectionState;
  error: string | null;
  /**
   * This run's first `devices` list (sent right after the welcome) arrived:
   * what is listed is the fleet's word, not "nothing yet" (`src/ui/load.ts`).
   * Reset by sign-out and an org switch.
   */
  welcomed: boolean;
  deviceId: string | null;
  fingerprint: string;
  devices: FleetDeviceView[];
  spaces: SpaceView[];
  lines: Record<string, SpaceLine[]>;
  /** The host's own rows of a space, when it mirrors them (`src/fleet/mirror.ts`). */
  mirrors: Record<string, SpaceMirror>;
  /** Questions routed to this device that aren't answered yet. */
  questions: QuestionView[];
  /** Claude via cloud's requests waiting on a computer for Allow / Deny. */
  confirms: ConfirmView[];
  /**
   * The other spaces on the trusted computers (`list_spaces`), without
   * those already in `spaces`; the newest first. Refreshed after each
   * welcome and by `refreshSpaces`.
   */
  computerSpaces: ComputerSpaceView[];
  /** `refreshSpaces` is under way (the list's pull-to-refresh spinner). */
  refreshing: boolean;
  /** Why the last pull-to-refresh came back short (not connected, a
   *  computer that didn't answer); cleared by the next one. */
  refreshError: string | null;
}

/**
 * Who a one-shot request is signed in as when it isn't the active account
 * (a notification for another signed-in account): that account's token in
 * the org the space lives in; this device's id in that org is read here.
 */
export interface PushIdentity {
  accessToken: string;
  organizationId: string;
}

export interface FleetClient {
  /** Connects (or reconnects) with the current session; idempotent. */
  start(): Promise<void>;
  stop(): void;
  /**
   * Tells the cloud to forget this device's push token in the connected
   * organization (the active account signs out of this device); the token
   * itself is kept for the next account's link.
   */
  dropPushHere(): Promise<void>;
  /** Removes the saved sets of these `<user>.<org>` scopes (an account left). */
  forgetSaved(scopes: readonly string[]): Promise<void>;
  /**
   * The list's pull-to-refresh: asks the cloud for this device's spaces
   * again (`list_my_spaces`) and every trusted computer for its own
   * (`list_spaces`); `quiet` (every minute while the list shows) asks the
   * computers only, without the spinner. Resolves once the computers answered (or timed out);
   * a computer that refuses keeps its last rows.
   */
  refreshSpaces(opts?: {
    /** The periodic one: no spinner, the computers only. */
    quiet?: boolean;
  }): Promise<void>;
  /** `agent` / `model` / `effort`: only what was picked; the host's
   *  defaults run for the rest. `attachments`: blobs uploaded for that
   *  computer (`uploadAttachment`), for the space's `.context/`.
   *  `machine`: Theodore Cloud's size; sent only to a `cloud` device. */
  startSpace(
    req: {
      deviceId: string;
      projectId: string;
      goal: string;
      mode: FleetMode;
      attachments?: BlobRef[];
      machine?: MachineSize | null;
    } & AgentPicks,
  ): Promise<SpaceView>;
  /** `mode`: the turn's, when it isn't the space's own; `picks`: an agent,
   *  model or effort from this turn on (none: the space's own). While the
   *  space runs the host queues it (docs/fleet.md "Sends queue").
   *  `attachments`: blobs uploaded for the space's host. */
  send(
    space: string,
    text: string,
    mode?: FleetMode | null,
    picks?: AgentPicks,
    attachments?: BlobRef[],
    /** The message's own id, kept on the host's row and mirrored back. With
     *  one it is sent again until the host answers (`Delivery`). */
    clientId?: string,
    delivery?: Delivery,
  ): Promise<SendResult>;
  stopSpace(space: string): Promise<void>;
  /**
   * Archives a space followed here, as the host's own Archive does
   * (`archive_space`: edits checkpointed, worktree removed, branch and PR
   * kept). Refused `fleet.busy` while its turn runs. Once the host says ok
   * the space leaves the list; `unarchiveSpace` brings it back.
   */
  archiveSpace(space: string): Promise<void>;
  /** Undo of `archiveSpace` (`unarchive_space`: the worktree recreated). */
  unarchiveSpace(space: string): Promise<void>;
  /** One entry per question: chosen options, or one free text. */
  answer(space: string, askId: string, answers: string[][]): Promise<void>;
  /**
   * A value for a `secret_request` card of a followed space: sealed for the
   * host's pinned key (`answer_secret`, docs/fleet.md "Secrets"), so the
   * cloud relays ciphertext only. `save`: "Save to project" (the host's
   * keychain), else "Use once". Never stored or logged here.
   */
  answerSecret(
    space: string,
    askId: string,
    value: string,
    save: boolean,
  ): Promise<void>;
  /**
   * "Store as secret instead": a value with no card waiting, sealed for the
   * host's pinned key (`put_secret`) and stored in its project's keychain.
   * Never stored or logged here.
   */
  putSecret(space: string, name: string, value: string): Promise<void>;
  /** Pins exactly `publicKey` (refused if the cloud now lists another). */
  trust(deviceId: string, publicKey: string): Promise<void>;
  untrust(deviceId: string): Promise<void>;
  lines(space: string): Promise<SpaceLine[]>;
  registerPush(token: string | null): Promise<void>;
  /** Signs and sends a request without the socket (notification action);
   *  `as`: for another signed-in account's space. */
  answerOverHttp(
    space: string,
    askId: string,
    answers: string[][],
    hostDevice: string,
    as?: PushIdentity | null,
  ): Promise<void>;
  /**
   * Allow or Deny a confirm waiting on `hostDevice`. The card goes once
   * sent, whatever the host says; a late answer (`fleet.invalid`: answered
   * elsewhere, or expired) resolves quietly, other refusals throw.
   */
  confirm(hostDevice: string, confirmId: string, allow: boolean): Promise<void>;
  /** `confirm` without the socket (notification action). */
  confirmOverHttp(
    hostDevice: string,
    confirmId: string,
    allow: boolean,
    as?: PushIdentity | null,
  ): Promise<void>;
  /**
   * Sets a pinned computer's auto mode for an `mcp` device it pins; the new
   * state comes back in the next devices list.
   */
  setMcpAuto(
    hostDevice: string,
    mcpDevice: string,
    auto: McpAuto,
    untilMs: number | null,
  ): Promise<void>;
  /**
   * Reads a space on `hostDevice` by its local id (a sub-space of a space
   * followed here): its last `messages` (at most 50), running text,
   * question (`read_space`). The host's verified answer, shape-checked.
   */
  readSpace(
    hostDevice: string,
    space: string,
    messages?: number,
  ): Promise<SubSpaceRead>;
  /** A message as that space's next turn, in its own mode (`send_to`);
   *  queued while it runs. */
  sendTo(
    hostDevice: string,
    space: string,
    text: string,
    attachments?: BlobRef[],
    clientId?: string,
    delivery?: Delivery,
  ): Promise<SendResult>;
  /**
   * Send now or Remove on a message waiting in that space's queue
   * (`queued_message`, docs/fleet.md "Sends queue"): `send` runs it now
   * when the space is free (a held one released), else back in line;
   * `cancel` drops it. Refused `fleet.unknown_space` once it isn't queued
   * any more, `fleet.upgrade_required` by a computer below protocol 10.
   */
  queuedMessage(
    hostDevice: string,
    space: string,
    message: string,
    action: QueuedMessageAction,
  ): Promise<void>;
  /** Answers the question set `ask` waiting in that space (`answer_space`). */
  answerSpace(
    hostDevice: string,
    space: string,
    ask: string,
    answers: string[][],
  ): Promise<void>;
  /**
   * Seals `file` for `hostDevice`'s pinned key and uploads its chunks
   * (docs/fleet.md "Files (blobs)"): the reference to attach to a start,
   * send or send_to to that computer. `onProgress` gets 0…1.
   */
  uploadAttachment(
    hostDevice: string,
    file: FileToSend,
    onProgress?: (fraction: number) => void,
  ): Promise<BlobRef>;
  /** Removes a blob from the cloud (an attachment taken back before sending). */
  deleteBlob(blobId: string): Promise<void>;
  /**
   * Asks `hostDevice` for a file of `space`'s worktree (`read_file`): the
   * host seals it for this device and uploads it; the reference comes back
   * (`fetchBlob` reads it). Refused over `maxBytes` (≤ 50 MiB) with
   * `fleet.too_large`.
   */
  readFile(
    hostDevice: string,
    space: string,
    path: string,
    maxBytes?: number,
  ): Promise<BlobRef>;
  /** Whether this device's key can open blobs (not a WebCrypto key). */
  canOpenBlobs(): Promise<boolean>;
  /** Downloads a blob's chunks, opens them with this device's key, deletes
   *  the blob from the cloud: the plaintext. `onProgress` gets 0…1. */
  fetchBlob(
    ref: BlobRef,
    onProgress?: (fraction: number) => void,
  ): Promise<Uint8Array>;
}
