/**
 * The user's cloud device (docs/cloud-spaces.md "The cloud device"): one
 * per (user, org), living in the org's hub. A target like a computer, but
 * its key is made and kept (wrapped) here, and each space it hosts runs in
 * its own container, which connects as a shard of this device.
 *
 * ```text
 * a ≥ 15 connection's hello (CLOUD_SPACES=1) ─▶ refresh(user, org)
 *   ─▶ key made once: ed25519, private half wrapped under CLOUD_KEY_WRAP
 *      (AES-256-GCM, HKDF, bound to org, user, public key) ─▶ cloud_devices
 *   ─▶ devices row: kind cloud, "Theodore Cloud", online while cloud spaces
 *      are on; info = github: projects, connected agents, CloudOffer
 * start / wake ─▶ spec(): the key's seed, the user's trusted devices, the
 *   commit author ─▶ CloudLauncher.launch (the hub routes; see hub.ts)
 * list_spaces ─▶ reply(): a ReplyBody signed with the cloud key
 * ```
 *
 * The seed leaves this object only in a `LaunchSpec`, for the space's
 * container; nothing here logs it, the wrapped key, or a token.
 */
import type {
  CloudOffer,
  DeviceInfo,
  FleetAgentInfo,
  ReplyBody,
  SignedEnvelope,
} from '../gen/fleet';
import {
  MACHINE_SIZES,
  MACHINES,
  type CloudAgent,
  type LaunchSpec,
  type MachineSize,
  type TrustedDevice,
} from '../cloud/contract';
import { cloudPorts, type CloudPorts } from '../cloud/ports';
import { newDeviceKey, signFor } from '../mcp/crypto';
import { MAX_CLOUD_PROJECTS, MAX_INFO_BYTES } from './limits';
import type { CloudDeviceRow, CloudSpaceRow, DeviceRow, Store } from './store';
import { b64, unb64, type Domain } from './wire';

/** What the hub needs to run the cloud device (from the Worker's env). */
export interface CloudConfig {
  /** `CLOUD_SPACES === "1"`. */
  enabled: boolean;
  /** `CLOUD_KEY_WRAP` (≥ 32 chars); without it cloud spaces stay off. */
  keyWrap?: string;
  /** `CLOUD_SHARD_SECRET`: a shard's `reauth` token is checked with it. */
  shardSecret?: string;
  /** Launcher, vault and plans; default `cloudPorts({})` (nothing configured). */
  ports?: CloudPorts;
  /**
   * The `github:<owner>/<repo>` projects the user may start in; default
   * the `github:` projects the user's computers list, plus those of the
   * user's earlier cloud spaces.
   */
  reposFor?(user: string): Promise<string[]> | string[];
}

export const CLOUD_NAME = 'Theodore Cloud';
/** How a cloud space's host names the automation device it trusts. */
export const AUTOMATION_NAME = 'Theodore Automation';
/** A project a cloud space may run in. */
export const CLOUD_PROJECT = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const AGENT_LABELS: Record<CloudAgent, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
};

/**
 * Kinds a cloud space's host trusts from the user's listing (never `mcp`,
 * never another `cloud`); the automation device is added on its own.
 */
const TRUSTED_KINDS: readonly TrustedDevice['kind'][] = [
  'desktop',
  'daemon',
  'mobile',
  'web',
];

/** Kinds whose projects and agents the cloud device borrows. */
const COMPUTER_KINDS: readonly DeviceInfo['kind'][] = ['desktop', 'daemon'];

/** When nobody proved a GitHub identity (`CloudVault.github`). */
export const FALLBACK_AUTHOR = 'Theodore user';
export const authorEmailFor = (user: string) =>
  `${user}@users.noreply.theodore.cloud`;

// ── the wrapped key ─────────────────────────────────────────────────────────

/** AES-256-GCM key for wrapping cloud device keys, derived from the secret. */
async function wrapKey(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new Error('CLOUD_KEY_WRAP is too short');
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: new TextEncoder().encode('theodore-cloud-device-key-v1'),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

interface Bound {
  org: string;
  user: string;
  publicKey: string;
}

/** What a wrapped key is bound to: it opens only for the same row. */
const aad = (b: Bound) =>
  new TextEncoder().encode(`cloud\0${b.org}\0${b.user}\0${b.publicKey}`);

/** `v1.<iv>.<ciphertext>`, both base64. */
export async function wrapCloudKey(
  secret: string,
  bound: Bound,
  pkcs8: Uint8Array,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(bound) },
    await wrapKey(secret),
    pkcs8,
  );
  return `v1.${b64(iv)}.${b64(new Uint8Array(sealed))}`;
}

/** The PKCS#8 private key back; throws if it doesn't open. */
export async function unwrapCloudKey(
  secret: string,
  bound: Bound,
  wrapped: string,
): Promise<Uint8Array> {
  const [v, iv, data] = wrapped.split('.');
  const ivBytes = unb64(iv ?? '');
  const dataBytes = unb64(data ?? '');
  if (v !== 'v1' || !ivBytes || !dataBytes) {
    throw new Error('not a wrapped device key');
  }
  const pkcs8 = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivBytes, additionalData: aad(bound) },
    await wrapKey(secret),
    dataBytes,
  );
  return new Uint8Array(pkcs8);
}

/** An Ed25519 PKCS#8 key is this DER prefix, then the 32-byte seed. */
const PKCS8_ED25519 = [
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04,
  0x22, 0x04, 0x20,
];

/** The 32-byte seed of an Ed25519 PKCS#8 key, base64. */
export function seedOf(pkcs8: Uint8Array): string {
  if (
    pkcs8.length !== PKCS8_ED25519.length + 32 ||
    PKCS8_ED25519.some((b, i) => pkcs8[i] !== b)
  ) {
    throw new Error('not an Ed25519 PKCS#8 key');
  }
  return b64(pkcs8.slice(PKCS8_ED25519.length));
}

/** The PKCS#8 form of a 32-byte seed (base64): what `seedOf` undoes. */
export function pkcs8Of(seed: string): Uint8Array {
  const raw = unb64(seed);
  if (!raw || raw.length !== 32) throw new Error('not a 32-byte seed');
  const out = new Uint8Array(PKCS8_ED25519.length + 32);
  out.set(PKCS8_ED25519);
  out.set(raw, PKCS8_ED25519.length);
  return out;
}

// ── the device ──────────────────────────────────────────────────────────────

const infoOf = (d: DeviceRow) => JSON.parse(d.info) as DeviceInfo;

export class CloudDevice {
  readonly ports: CloudPorts;
  private keys = new Map<string, { pkcs8: Uint8Array; key: CryptoKey }>();

  constructor(
    private store: Store,
    private now: () => number,
    private cfg: CloudConfig,
  ) {
    this.ports = cfg.ports ?? cloudPorts({});
  }

  /** Cloud spaces are on: switched on, and a key can be wrapped. */
  get on(): boolean {
    return this.cfg.enabled && (this.cfg.keyWrap?.length ?? 0) >= 32;
  }

  get shardSecret(): string {
    return this.cfg.shardSecret ?? '';
  }

  /** The user's cloud device, if it was made. */
  row(user: string): CloudDeviceRow | undefined {
    return this.store.one<CloudDeviceRow>(
      'SELECT * FROM cloud_devices WHERE user_id = ?',
      user,
    );
  }

  /** The cloud device with this id (anyone's). */
  byDevice(deviceId: string): CloudDeviceRow | undefined {
    return this.store.one<CloudDeviceRow>(
      'SELECT * FROM cloud_devices WHERE device_id = ?',
      deviceId,
    );
  }

  isCloud(deviceId: string | undefined): boolean {
    return deviceId !== undefined && this.byDevice(deviceId) !== undefined;
  }

  /** The user's cloud device, its key made (and wrapped) the first time. */
  async ensure(user: string, org: string): Promise<CloudDeviceRow> {
    const row = this.row(user);
    if (row) return row;
    const key = await newDeviceKey();
    const wrapped = await wrapCloudKey(
      this.cfg.keyWrap ?? '',
      { org, user, publicKey: key.publicKey },
      key.pkcs8,
    );
    this.store.run(
      `INSERT OR IGNORE INTO cloud_devices
       (user_id, org_id, device_id, public_key, wrapped_key, created_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      user,
      org,
      `dev_${crypto.randomUUID()}`,
      key.publicKey,
      wrapped,
      this.now(),
    );
    return this.row(user)!;
  }

  /**
   * The device made if it wasn't, and its `devices` row written: the info
   * as it is now (projects, agents, the plan's offer), seen now.
   */
  async refresh(user: string, org: string): Promise<CloudDeviceRow | null> {
    if (!this.on) return null;
    const row = await this.ensure(user, org);
    const info = await this.info(user, org);
    this.store.run(
      `INSERT INTO devices
       (device_id, user_id, public_key, info, generation, last_seen_ms)
       VALUES (?, ?, ?, ?, 0, ?)
       ON CONFLICT (device_id) DO UPDATE SET
         info = excluded.info, last_seen_ms = excluded.last_seen_ms`,
      row.device_id,
      user,
      row.public_key,
      JSON.stringify(info),
      this.now(),
    );
    return row;
  }

  /** What the device says about itself to the user's devices. */
  async info(user: string, org: string): Promise<DeviceInfo> {
    const running = this.running(user);
    const [connected, offer, repos] = await Promise.all([
      this.ports.vault.connected(user),
      this.ports.plans.offer({ user, org, running }),
      this.projects(user),
    ]);
    const cloud: CloudOffer = {
      machines: MACHINE_SIZES.map((size) => ({
        size,
        cpu_millis: MACHINES[size].cpuMillis,
        memory_mib: MACHINES[size].memoryMib,
        disk_gib: MACHINES[size].diskGib,
        allowed: offer.machines.includes(size),
      })),
      plan: offer.plan.slice(0, 16),
      minutes_used: Math.max(0, Math.floor(offer.minutes_used)),
      minutes_included: Math.max(0, Math.floor(offer.minutes_included)),
      parallel_limit: Math.max(0, Math.floor(offer.parallel_limit)),
      running,
      agents_connected: dedupe(connected).slice(0, 3),
    };
    return fit({
      name: CLOUD_NAME,
      os: 'linux',
      kind: 'cloud',
      app_version: 'cloud',
      projects: repos.map((id) => ({ id, name: id.slice('github:'.length) })),
      accepts_remote: true,
      max_mode: 'run',
      agents: dedupe(connected)
        .slice(0, 3)
        .map((a) => this.agentInfo(user, a)),
      mcp_auto: [],
      cloud,
    });
  }

  /** The `github:` projects a cloud space of the user may run in. */
  async projects(user: string): Promise<string[]> {
    const listed = this.cfg.reposFor
      ? await this.cfg.reposFor(user)
      : this.defaultRepos(user);
    return dedupe(listed.filter((p) => CLOUD_PROJECT.test(p))).slice(
      0,
      MAX_CLOUD_PROJECTS,
    );
  }

  /** The user's earlier cloud spaces' repos, then those its computers list. */
  private defaultRepos(user: string): string[] {
    const earlier = this.store
      .rows<{ project_id: string }>(
        `SELECT project_id FROM cloud_spaces WHERE user_id = ?
         ORDER BY created_ms DESC`,
        user,
      )
      .map((r) => r.project_id);
    const listed = this.computers(user).flatMap((d) =>
      infoOf(d).projects.map((p) => p.id),
    );
    return [...earlier, ...listed];
  }

  /** The user's computers (desktop, daemon), as the hub keeps them. */
  private computers(user: string): DeviceRow[] {
    return this.store
      .rows<DeviceRow>(
        'SELECT * FROM devices WHERE user_id = ? ORDER BY device_id',
        user,
      )
      .filter((d) => COMPUTER_KINDS.includes(infoOf(d).kind));
  }

  /**
   * A connected agent as a computer of the user lists it (models and
   * levels), else just its id and label: the container's host lists what
   * it really runs, and checks a start against that.
   */
  private agentInfo(user: string, id: string): FleetAgentInfo {
    for (const d of this.computers(user)) {
      const a = (infoOf(d).agents ?? []).find((x) => x.id === id);
      if (a) return a;
    }
    return {
      id,
      label: AGENT_LABELS[id as CloudAgent] ?? id,
      default_model: null,
      default_effort: null,
      models: [],
    };
  }

  /**
   * The user's cloud containers running now: a connected shard, or a
   * launch still within its time to connect. `except`: not counted.
   */
  running(user: string, except = ''): number {
    return (
      this.store.num(
        `SELECT COUNT(*) AS n FROM cloud_spaces
         WHERE user_id = ? AND space != ?
           AND (conn_id IS NOT NULL OR launching_until > ?)`,
        user,
        except,
        this.now(),
      ) ?? 0
    );
  }

  /** The private key, unwrapped once per row (cached in memory only). */
  private async material(
    row: CloudDeviceRow,
  ): Promise<{ pkcs8: Uint8Array; key: CryptoKey }> {
    const k = `${row.user_id}\0${row.public_key}`;
    const cached = this.keys.get(k);
    if (cached) return cached;
    const pkcs8 = await unwrapCloudKey(
      this.cfg.keyWrap ?? '',
      { org: row.org_id, user: row.user_id, publicKey: row.public_key },
      row.wrapped_key,
    );
    const key = await crypto.subtle.importKey(
      'pkcs8',
      pkcs8,
      { name: 'Ed25519' },
      false,
      ['sign'],
    );
    const m = { pkcs8, key };
    this.keys.set(k, m);
    return m;
  }

  /** `body` signed with the cloud key for `domain` (base64). */
  async sign(row: CloudDeviceRow, domain: Domain, body: string) {
    const { key } = await this.material(row);
    return signFor(key, domain, new TextEncoder().encode(body));
  }

  /** A reply the cloud device itself makes, signed (`Domain::Reply`). */
  async reply(row: CloudDeviceRow, body: ReplyBody): Promise<SignedEnvelope> {
    // Rust's field order, as a host's reply reads.
    const text = JSON.stringify({
      req_id: body.req_id,
      origin_device: body.origin_device,
      target_device: body.target_device,
      outcome:
        body.outcome.outcome === 'ok'
          ? { outcome: 'ok', value: body.outcome.value }
          : {
              outcome: 'err',
              code: body.outcome.code,
              message: body.outcome.message,
            },
    });
    return {
      device_id: row.device_id,
      body: text,
      signature: await this.sign(row, 'reply', text),
    };
  }

  /**
   * The devices a cloud space's host trusts: the user's own of kinds
   * desktop, daemon, mobile and web, as the hub lists them now.
   */
  trusted(user: string): TrustedDevice[] {
    return this.store
      .rows<DeviceRow>(
        'SELECT * FROM devices WHERE user_id = ? ORDER BY device_id',
        user,
      )
      .flatMap((d) => {
        const info = infoOf(d);
        const kind = TRUSTED_KINDS.find((k) => k === info.kind);
        if (!kind || this.isCloud(d.device_id)) return [];
        return [
          {
            device_id: d.device_id,
            public_key: d.public_key,
            kind,
            name: info.name,
          },
        ];
      })
      .concat(this.automationTrusted(user));
  }

  /** The user's automation device, as a cloud space's host trusts it. */
  private automationTrusted(user: string): TrustedDevice[] {
    const a = this.automation(user);
    if (!a) return [];
    return [
      {
        device_id: a.device_id,
        public_key: a.public_key,
        kind: 'mcp',
        name: AUTOMATION_NAME,
        auto: 'edit',
      },
    ];
  }

  /** The automation device `ensureHost` recorded for the user. */
  automation(
    user: string,
  ): { device_id: string; public_key: string } | undefined {
    return this.store.one<{ device_id: string; public_key: string }>(
      'SELECT device_id, public_key FROM cloud_automation WHERE user_id = ?',
      user,
    );
  }

  /** `device` (with this key) is the user's automation device. */
  isAutomation(user: string, device: string, publicKey: string): boolean {
    const a = this.automation(user);
    return !!a && a.device_id === device && a.public_key === publicKey;
  }

  /**
   * Automation's `CloudSpacesPort.ensureHost` (docs/automation.md): the
   * user's cloud device made (and listed), and the automation device
   * recorded so each cloud space's host trusts it with auto mode Edit.
   * Off (cloud spaces off, or no key wrap): `cloud.unavailable`.
   */
  async ensureHost(input: {
    org_id: string;
    user_id: string;
    trust: { device_id: string; public_key: string };
  }): Promise<
    | { ok: true; device_id: string; public_key: string; name: string }
    | { ok: false; code: 'cloud.unavailable' }
  > {
    const row = await this.refresh(input.user_id, input.org_id);
    if (!row) return { ok: false, code: 'cloud.unavailable' };
    this.store.run(
      `INSERT INTO cloud_automation (user_id, device_id, public_key, updated_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET device_id = excluded.device_id,
         public_key = excluded.public_key, updated_ms = excluded.updated_ms`,
      input.user_id,
      input.trust.device_id,
      input.trust.public_key,
      this.now(),
    );
    return {
      ok: true,
      device_id: row.device_id,
      public_key: row.public_key,
      name: CLOUD_NAME,
    };
  }

  /**
   * The commit author: the GitHub identity the user proved (its noreply
   * address), else a placeholder under the cloud's own noreply domain.
   */
  async author(user: string): Promise<{ name: string; email: string }> {
    try {
      const gh = await this.ports.vault.github(user);
      if (gh && /^[A-Za-z0-9-]{1,39}$/.test(gh.login)) {
        return {
          name: gh.login,
          email: `${gh.id}+${gh.login}@users.noreply.github.com`,
        };
      }
    } catch {
      // the placeholder below
    }
    return { name: FALLBACK_AUTHOR, email: authorEmailFor(user) };
  }

  /** What the space's container is started with. */
  async spec(
    row: CloudDeviceRow,
    cs: Pick<
      CloudSpaceRow,
      'space' | 'machine' | 'project_id' | 'origin_device'
    >,
  ): Promise<LaunchSpec> {
    const { pkcs8 } = await this.material(row);
    return {
      user: row.user_id,
      org: row.org_id,
      space: cs.space,
      machine: cs.machine as MachineSize,
      project_id: cs.project_id,
      device_id: row.device_id,
      device_seed: seedOf(pkcs8),
      origin_device: cs.origin_device,
      trusted: this.trusted(row.user_id),
      author: await this.author(row.user_id),
    };
  }

  /**
   * A deleted account: its cloud device and cloud spaces forgotten. Returns
   * the spaces whose containers are to be stopped.
   */
  forget(user: string): string[] {
    const spaces = this.store
      .rows<{ space: string }>(
        'SELECT space FROM cloud_spaces WHERE user_id = ?',
        user,
      )
      .map((r) => r.space);
    this.store.run('DELETE FROM cloud_spaces WHERE user_id = ?', user);
    this.store.run('DELETE FROM cloud_devices WHERE user_id = ?', user);
    this.store.run('DELETE FROM cloud_automation WHERE user_id = ?', user);
    for (const k of [...this.keys.keys()]) {
      if (k.startsWith(`${user}\0`)) this.keys.delete(k);
    }
    return spaces;
  }

  /** The whole org forgotten: every container's space, then every row. */
  forgetAll(): string[] {
    const spaces = this.store
      .rows<{ space: string }>('SELECT space FROM cloud_spaces')
      .map((r) => r.space);
    this.keys.clear();
    return spaces;
  }
}

function dedupe<T>(xs: readonly T[]): T[] {
  return [...new Set(xs)];
}

/**
 * Keeps the info under MAX_INFO_BYTES (as a computer's `fit_agents`): the
 * last model of the agent listing the most goes first, then the last
 * project.
 */
function fit(info: DeviceInfo): DeviceInfo {
  const out: DeviceInfo = {
    ...info,
    agents: (info.agents ?? []).map((a) => ({
      ...a,
      models: [...(a.models ?? [])],
    })),
    projects: [...info.projects],
  };
  const models = (a: FleetAgentInfo) => a.models ?? [];
  while (JSON.stringify(out).length > MAX_INFO_BYTES) {
    const most = (out.agents ?? []).reduce<FleetAgentInfo | null>(
      (best, a) =>
        models(a).length > 0 &&
        (!best || models(a).length > models(best).length)
          ? a
          : best,
      null,
    );
    if (most) models(most).pop();
    else if (out.projects.length > 0) out.projects.pop();
    else break;
  }
  return out;
}
