/**
 * Contracts between the cloud-spaces parts (docs/cloud-spaces.md). The
 * plans side is `createPlans(env)` (src/plans/cloud-adapter.ts); automation
 * reaches the cloud device through `CloudDevice.ensureHost`.
 *
 * ```text
 * hub (CloudDevice, src/fleet/cloud-device.ts)
 *   ─▶ CloudPlans.canStart ─▶ CloudLauncher.launch ─▶ SpaceContainer DO ─▶ container
 *   ◀─ shard socket (ShardClaims in the bearer) ◀─ theodore-host in the container
 * SpaceContainer ─▶ CloudVault.envFor (agent tokens) ─▶ container env
 *                ─▶ CloudPlans.usage (one record per run segment)
 * ```
 */
import type { MachineSize } from '../gen/fleet';

export type { MachineSize };

/** Cloudflare Containers instance type behind each size. */
export interface MachineSpec {
  instanceType: 'standard-1' | 'standard-2' | 'standard-4';
  cpuMillis: number;
  memoryMib: number;
  diskGib: number;
}

export const MACHINES: Readonly<Record<MachineSize, MachineSpec>> = {
  small: {
    instanceType: 'standard-1',
    cpuMillis: 500,
    memoryMib: 4096,
    diskGib: 8,
  },
  standard: {
    instanceType: 'standard-2',
    cpuMillis: 1000,
    memoryMib: 6144,
    diskGib: 12,
  },
  large: {
    instanceType: 'standard-4',
    cpuMillis: 4000,
    memoryMib: 12288,
    diskGib: 20,
  },
};

export const MACHINE_SIZES: readonly MachineSize[] = [
  'small',
  'standard',
  'large',
];

// ── plans (createPlans in src/plans/cloud-adapter.ts) ──────────────────────

/** One closed interval a container ran. A long run is several segments. */
export interface UsageRecord {
  user: string;
  org: string;
  /** The fleet id, `rs_…`. */
  space: string;
  machine: MachineSize;
  started_ms: number;
  stopped_ms: number;
  /** The run's last segment (the container stopped): its slot is freed at once. */
  final?: boolean;
}

/** Why the plan refused a start: its hours, parallel slots or sizes. */
export type QuotaReason = 'hours' | 'parallel' | 'machine';

export type StartVerdict =
  | { ok: true }
  | { ok: false; code: 'fleet.quota_exceeded'; reason: QuotaReason }
  /** A Team org's policy (the member's own cloud-hours cap), not the plan. */
  | { ok: false; code: 'team.policy_blocked'; reason: 'policy' };

export interface PlanOffer {
  plan: 'free' | 'pro' | 'team';
  minutes_used: number;
  /** 0: unknown. */
  minutes_included: number;
  parallel_limit: number;
  machines: readonly MachineSize[];
  default_machine: MachineSize;
}

export interface CloudPlans {
  /** Called before every container start, a wake after sleep included. */
  canStart(q: {
    user: string;
    org: string;
    machine: MachineSize;
    /** The user's cloud containers running now (this one not counted). */
    running: number;
    /** The space this start is for: the plans reserve its slot per org and reuse it on a wake. */
    space?: string;
  }): Promise<StartVerdict>;
  /**
   * A finished segment (on stop, and every `USAGE_SEGMENT_MS` while it
   * runs). `continue: false` ─▶ the container is stopped gracefully.
   */
  usage(r: UsageRecord): Promise<{ continue: boolean }>;
  offer(q: { user: string; org: string; running: number }): Promise<PlanOffer>;
}

export const USAGE_SEGMENT_MS = 15 * 60_000;

// ── launch (SpaceContainer implements, the hub calls) ───────────────────────

/**
 * A device the container's host trusts: the user's own, as the hub lists
 * them, and the user's automation device (kind `mcp`, auto mode `edit`,
 * never Run) once automation asked for the cloud host (`ensureHost`).
 */
export interface TrustedDevice {
  device_id: string;
  public_key: string;
  kind: 'desktop' | 'daemon' | 'mobile' | 'web' | 'mcp';
  name: string;
  /** Only on the automation device: its Edit starts and sends run at once. */
  auto?: 'edit';
}

export interface LaunchSpec {
  user: string;
  org: string;
  /** The fleet id, `rs_…`: one container per space, forever. */
  space: string;
  machine: MachineSize;
  /** `github:<owner>/<repo>`. */
  project_id: string;
  /** The cloud device's id and its private key seed (base64, 32 bytes). */
  device_id: string;
  device_seed: string;
  origin_device: string;
  trusted: readonly TrustedDevice[];
  /** Commit author for the user's shipped commits. */
  author: { name: string; email: string };
}

export type LaunchResult =
  | { ok: true }
  | {
      ok: false;
      code: 'fleet.cloud_unavailable' | 'fleet.quota_exceeded';
      reason: string;
    };

export type StopReason = 'idle' | 'archived' | 'quota' | 'deleted';

export type ShardStatus = 'running' | 'waiting' | 'idle' | 'failed' | 'stopped';

export interface CloudLauncher {
  /**
   * Starts (or wakes) the space's container; idempotent while it runs.
   * Resolves once the container is starting, not when its shard connects.
   */
  launch(spec: LaunchSpec): Promise<LaunchResult>;
  stop(space: string, why: StopReason): Promise<void>;
  /** Each status the space's host signed, so the container sleeps when idle. */
  activity(space: string, status: ShardStatus): Promise<void>;
}

// ── vault (UserVault implements) ────────────────────────────────────────────

export type CloudAgent = 'claude' | 'codex' | 'gemini';

export interface CloudVault {
  connected(user: string): Promise<CloudAgent[]>;
  /** Env for every connected agent. Never logged, never returned by a route. */
  envFor(user: string): Promise<Record<string, string>>;
  /** The GitHub account the user proved (`POST /v1/cloud/github`). */
  github(user: string): Promise<{ id: number; login: string } | null>;
  purge(user: string): Promise<void>;
}

// ── shard token (SpaceContainer mints, the fleet route verifies) ───────────

/** What a container's bearer token says: exactly one space of one user. */
export interface ShardClaims {
  v: 1;
  user: string;
  org: string;
  space: string;
  device: string;
  exp_ms: number;
}

export const SHARD_TOKEN_PREFIX = 'tcs1.';
export const SHARD_TOKEN_TTL_MS = 60 * 60_000;

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const pad =
    s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  try {
    return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

/** `tcs1.<claims b64url>.<HMAC-SHA256 b64url>` under `CLOUD_SHARD_SECRET`. */
export async function mintShardToken(
  secret: string,
  claims: ShardClaims,
): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret),
    enc.encode(body),
  );
  return `${SHARD_TOKEN_PREFIX}${body}.${b64url(new Uint8Array(sig))}`;
}

/** The claims, or null for anything forged, malformed or expired. */
export async function verifyShardToken(
  secret: string,
  token: string,
  now: number,
): Promise<ShardClaims | null> {
  if (!secret || !token.startsWith(SHARD_TOKEN_PREFIX)) return null;
  const [body, sig, extra] = token.slice(SHARD_TOKEN_PREFIX.length).split('.');
  if (body === undefined || sig === undefined || extra !== undefined)
    return null;
  const sigBytes = unb64url(sig);
  if (!sigBytes) return null;
  const ok = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    sigBytes,
    enc.encode(body),
  );
  if (!ok) return null;
  const raw = unb64url(body);
  if (!raw) return null;
  let c: unknown;
  try {
    c = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return null;
  }
  if (typeof c !== 'object' || c === null) return null;
  const x = c as Record<string, unknown>;
  const str = (k: string) =>
    typeof x[k] === 'string' && (x[k] as string).length > 0;
  if (
    x.v !== 1 ||
    !str('user') ||
    !str('org') ||
    !str('space') ||
    !str('device')
  )
    return null;
  if (typeof x.exp_ms !== 'number' || x.exp_ms <= now) return null;
  return x as unknown as ShardClaims;
}
