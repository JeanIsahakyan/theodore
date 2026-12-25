/**
 * Automation contracts (docs/automation.md). This file is the seam between
 * the slices: the core (`src/automation/*.ts`), the providers
 * (`src/automation/{github,linear,slack}/`), the plans and cloud-spaces
 * ports. Change it only together with docs/automation.md.
 *
 * ```text
 * webhook ─▶ route ─▶ Provider.handleWebhook ─▶ 2xx at once
 *                         └─ triggers ─▶ (waitUntil) Directory.trigger
 *                              ─▶ identity, opt-in, plan, idempotency
 *                              ─▶ Run ─▶ OrgHub automation device ─▶ start_space
 * space events ─▶ automation device ─▶ RunUpdate ─▶ Directory ─▶ Provider.report
 * ```
 */

export type ProviderId = 'github' | 'linear' | 'slack';
export type SourceKind = ProviderId | 'schedule';

/** Where a run goes first. */
export type RunOn = 'cloud_first' | 'computer_first';

/** What the host does when the agent's turn ends with changes. */
export type ShipAction = 'draft_pr' | 'push' | 'none';

/**
 * Mirrors the Rust `SpaceSource` on `RemoteOp::StartSpace.source`
 * (crates/fleet-protocol, protocol 15). Same field names, same order.
 */
export interface SpaceSource {
  kind: SourceKind;
  /** The issue, PR, Slack thread or schedule page; https only, ≤ 2000. */
  url: string;
  /** "owner/repo#12: Fix login" ─ shown as the badge's tooltip, ≤ 200. */
  title: string;
  /** "owner/repo" of the code host the space works on. */
  repo: string;
  /** Check out this existing branch (a PR's head) instead of a new one. */
  branch: string | null;
  /** The base for a new branch / the PR; null: the repo's default. */
  base: string | null;
  ship: ShipAction;
  /** The run id, so the host can echo it in the mirrored space row. */
  run_id: string;
}

/** A provider's external user, as it appears in the event. */
export interface Actor {
  /** GitHub numeric user id, Linear user id, Slack `T…:U…`. */
  external_id: string;
  /** For words only (`@login`, display name). */
  login: string;
}

/**
 * What a provider read out of one webhook. The core does the rest:
 * identity mapping, opt-in, plan gate, idempotency, dispatch.
 */
export interface Trigger {
  provider: ProviderId;
  /** The provider's delivery id (X-GitHub-Delivery, Linear webhookId+…,
   * Slack event_id / trigger_id); the idempotency key with `provider`. */
  delivery_id: string;
  /** Installation id / Linear org id / Slack team id. */
  account_id: string;
  actor: Actor;
  /** `start` a run, `stop` the thread's live run, `followup`: send to it. */
  kind: 'start' | 'stop' | 'followup';
  /** The task text with the mention / command stripped; '' for stop. */
  task: string;
  /** Stable per issue / PR / Linear issue / Slack thread: finds the run. */
  thread_key: string;
  /** Repo the run works on; null: the core resolves it from the account's
   * mapping (Linear team ─▶ repo, Slack channel ─▶ repo). */
  repo: string | null;
  /** What the core maps to a repo when `repo` is null: the Linear team id
   * or the Slack channel id; null for GitHub. */
  scope?: string | null;
  source: Omit<SpaceSource, 'ship' | 'run_id' | 'repo'> & {
    repo: string | null;
  };
  /** Opaque to the core, given back to `report` (comment ids, channel, ts). */
  reply: Record<string, unknown>;
}

export type RunStatus =
  | 'queued' // accepted, not dispatched yet
  | 'starting' // start_space sent
  | 'running'
  | 'waiting' // a question waits for a person
  | 'idle' // turn ended
  | 'done' // ended and shipped (pr_url set) or nothing to ship
  | 'failed'
  | 'stopped'
  | 'refused'; // never started: not linked, not entitled, not opted in, no target

export interface RunView {
  id: string;
  org_id: string;
  user_id: string;
  provider: SourceKind;
  thread_key: string;
  repo: string;
  title: string;
  url: string;
  status: RunStatus;
  /** `rs_…` once started. */
  space: string | null;
  /** The device it runs on and its kind. */
  device: { id: string; kind: 'cloud' | 'computer'; name: string } | null;
  pr_url: string | null;
  /** A refusal or failure code (`automation.*`, `plan.*`, `fleet.*`). */
  error: string | null;
  created_ms: number;
  updated_ms: number;
}

/** A milestone worth telling the thread about. Never per-step chatter. */
export type RunUpdate =
  | { kind: 'accepted' } // "On it" + link to the space
  | { kind: 'started'; device_name: string; space_url: string }
  | { kind: 'question'; text: string; space_url: string }
  | { kind: 'pr'; pr_url: string }
  | { kind: 'finished'; summary: string; pr_url: string | null }
  | { kind: 'failed'; code: string }
  | { kind: 'stopped' }
  | {
      kind: 'refused';
      code:
        | 'automation.not_linked'
        | 'automation.not_allowed' // no write access
        | 'automation.not_enabled' // repo not opted in
        | 'automation.no_target' // no cloud, no computer online
        | 'plan.limit_reached'
        | 'team.policy_blocked'; // the org's policy caps the member's cloud hours
      link: string | null; // link-your-account / upgrade / settings URL
    };

/** Connection of a provider account (an install, a workspace) to an org. */
export interface Connection {
  provider: ProviderId;
  account_id: string;
  account_name: string;
  org_id: string;
  /** The user who connected it. */
  user_id: string;
  connected_ms: number;
  /** Provider secrets (OAuth access/bot token), already decrypted. */
  secret: Record<string, string>;
}

export interface ProviderContext {
  fetch: typeof fetch;
  now: () => number;
  /** The provider's env vars and secrets (GITHUB_*, LINEAR_*, SLACK_*). */
  env: Record<string, string | undefined>;
  /** Connections by provider account; null: not connected. */
  connection: (account_id: string) => Promise<Connection | null>;
  /** Stores a connection's new secrets (a rotated OAuth refresh token);
   * absent where nothing can be stored. */
  updateSecret?: (
    account_id: string,
    secret: Record<string, string>,
  ) => Promise<void>;
  log: (event: string, fields: Record<string, unknown>) => void;
}

export interface WebhookResult {
  /** Sent at once (Slack: within 3 s; GitHub/Linear: 2xx or 401). */
  response: Response;
  /** Processed after the response (`waitUntil`). */
  triggers: Trigger[];
}

export interface Provider {
  id: ProviderId;
  /** Verify the signature (constant-time) and the timestamp, parse. A bad
   * signature: 401 `automation.bad_signature`, no triggers. */
  handleWebhook(req: Request, ctx: ProviderContext): Promise<WebhookResult>;
  /** May this actor start work on this repo? GitHub: write access;
   * Linear/Slack: true (identity is checked by the core). */
  authorize(trigger: Trigger, ctx: ProviderContext): Promise<boolean>;
  /** Post or edit the thread's message; returns the new `reply` state
   * (e.g. the comment id to edit next time). Errors are logged, not thrown. */
  report(
    run: RunView,
    update: RunUpdate,
    reply: Record<string, unknown>,
    ctx: ProviderContext,
  ): Promise<Record<string, unknown>>;
  /** OAuth / install: the URL to send the user to; `state` is signed by the core. */
  connectUrl(state: string, ctx: ProviderContext): string;
  /** The callback: exchange the code / read the install; the core stores it. */
  completeConnect(
    params: URLSearchParams,
    ctx: ProviderContext,
  ): Promise<Omit<Connection, 'org_id' | 'user_id' | 'connected_ms'>>;
}

// ─── Ports owned by sibling coordinators ────────────────────────────────

/** Plans (the plans-billing-quotas coordinator's `entitlements`). */
export interface EntitlementsPort {
  /** Automation is Pro/Team. */
  automation(
    org_id: string,
    user_id: string,
  ): Promise<{ allowed: true } | { allowed: false; upgrade_url: string }>;
}

/** Cloud spaces (the cloud-spaces coordinator). */
export interface CloudSpacesPort {
  /**
   * The user's cloud host as a fleet device, provisioned (not necessarily
   * awake: the first routed request wakes it), one per (user, org); each
   * space gets its own container, the repo from `project_id`, the size
   * from the start's `machine` (null: the plan's default). It trusts
   * `trust` (our automation device) with auto mode Edit, never Run. The
   * quota is checked by the hub at each start or wake:
   * `refused{fleet.quota_exceeded}` ─▶ `plan.limit_reached`.
   * Implemented by cloud-spaces in `src/fleet/cloud-device.ts` (`cloudPorts`).
   */
  ensureHost(input: {
    org_id: string;
    user_id: string;
    trust: { device_id: string; public_key: string };
  }): Promise<
    | { ok: true; device_id: string; public_key: string; name: string }
    | { ok: false; code: 'cloud.unavailable' }
  >;
}
