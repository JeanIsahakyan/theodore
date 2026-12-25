/**
 * The desktop's own rows a host mirrors (docs/fleet.md "One space UI:
 * mirrored rows"): the parts of `ui/src/gen/contract.ts` this app renders,
 * copied by hand (mobile never imports from ui/). Generated from Rust there;
 * keep the field names and shapes the same when they change.
 */

/** What started a space by automation. `kind` may be one this app doesn't know. */
export interface SpaceSource {
  kind: string;
  url: string;
  title: string;
}

export type SpaceMode = 'ask' | 'edit' | 'run' | 'plan';

export type SpaceStatusRow = 'idle' | 'running' | 'failed' | 'archived';

export type Author = { kind: 'me' } | { kind: 'agent'; agent: string };

/** A file a space turn changed (`ChatMessage::changed_files`). */
export interface TurnFile {
  path: string;
  additions: number;
  deletions: number;
}

/** One thing an agent did in a space turn (`ChatMessage::activity`). */
export type TurnStep =
  | { kind: 'text'; text: string; parent?: string | null }
  | { kind: 'thinking'; text: string; parent?: string | null }
  | {
      kind: 'tool';
      name: string;
      target: string | null;
      ok: boolean | null;
      id?: string | null;
      parent?: string | null;
      detail?: string | null;
      summary?: string | null;
      added?: number | null;
      removed?: number | null;
      background?: boolean;
    };

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** A system row's marker (`ChatMessage::notice`): a compaction divider. */
export type ChatNotice = {
  kind: 'compacted';
  /** `auto` | `manual` (the CLI), `fresh`, `handoff`. */
  trigger: string | null;
  pre_tokens: number | null;
  summary: string | null;
};

/** What the agent's context holds (`Space::context`); none for Codex / Gemini. */
export interface SpaceContext {
  used: number;
  window: number | null;
  at: number;
}

export interface ChatMessage {
  id: string;
  /** `space:rs_…` on a mirrored row. */
  pr: string;
  author: Author;
  text: string;
  at: number;
  /** The id the sender gave the message, echoed by the host (`send`'s
   *  `client_id`): an optimistic copy is replaced by the row with it. */
  client_id?: string | null;
  failed?: string | null;
  attachments?: Attachment[];
  /** A space message waiting for its turn; `held`: it waits for a Send
   *  instead of running when its turn comes (docs/spaces.md §8). */
  queued?: { seq: number; held?: boolean } | null;
  from_tasks?: string[];
  /** Another space's agent sent it; `parent`: that space is this one's
   *  parent (`FromSpace`, docs/spaces.md "A parent's message"). */
  from_space?: { space: string; title: string; parent?: boolean } | null;
  activity?: TurnStep[];
  duration_ms?: number | null;
  changed_files?: TurnFile[];
  model?: string | null;
  text_in_steps?: boolean;
  /** The run that wrote this reply (`space:rs_…:<message>`). */
  run?: string | null;
  mode?: SpaceMode | null;
  notice?: ChatNotice | null;
}

export interface SpaceQuestionItem {
  question: string;
  options: string[];
  multi?: boolean;
}

/** Questions the agent asked mid-turn; `id` is the fleet ask's id. */
export interface SpaceQuestion {
  id: string;
  run: string;
  questions: SpaceQuestionItem[];
  asked_at: number;
  /** A `secret_request`: entered on the computer, never over the fleet. */
  secret?: { name: string; reason: string } | null;
}

export interface SpaceTurn {
  message: string;
  reply: string;
  undone?: boolean;
  steered?: string[];
  /** A Plan-mode turn's plan: Approve / Revise. */
  plan?: string | null;
  stopped?: boolean;
}

export type SpaceProgressState = 'pending' | 'active' | 'done';

/** How a space was last shipped (`SpaceShipped`; `how`: `pr`, `merged_locally`, …). */
export interface SpaceShipped {
  how: string;
  branch: string;
  sha: string;
}

export interface SpaceProgress {
  steps: { label: string; state: SpaceProgressState }[];
  note?: string | null;
  at: number;
}

/** A desktop `Space` row, local-only fields blanked by the host. */
export interface Space {
  id: string;
  name: string;
  goal: string;
  branch: string;
  /** The base branch's name (`main`). */
  base?: string;
  /** The commit it forked from, and its last checkpoint: equal ⇒ nothing done yet. */
  base_sha: string;
  head_sha: string;
  status: SpaceStatusRow;
  agent: string;
  model?: string | null;
  /** The level its turns run at; none: the agent's setting there. */
  effort?: string | null;
  mode: SpaceMode;
  turns: number;
  /** The turn in flight (`space:rs_…:<message>`). */
  run?: string | null;
  /** The host PR, once opened. */
  pr?: string | null;
  /** Where automation started it (docs/automation.md); none: started by a person. */
  source?: SpaceSource | null;
  /** The PR's web URL, when the host knows it (https only once read). */
  pr_url?: string | null;
  /** The last Open PR / Push / Merge locally / Keep as branch. */
  shipped?: SpaceShipped | null;
  /** Unix ms when its PR merged (or it was merged locally / kept); else none. */
  done_at?: number | null;
  error?: string | null;
  turn_log?: SpaceTurn[];
  title?: string | null;
  progress?: SpaceProgress | null;
  /** What an approved plan is implemented in; none = Edit. */
  build_mode?: SpaceMode | null;
  question?: SpaceQuestion | null;
  blank?: boolean;
  context?: SpaceContext | null;
  created_at: number;
  updated_at: number;
}
