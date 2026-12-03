/**
 * Theodore Cloud on the phone (docs/cloud-spaces.md "Desktop and phone"),
 * as plain TS: the cloud device's offer shape-checked, the computer
 * sheet's cloud entry, machine sizes and the hours hint, Settings → Cloud's
 * rows. No React Native, so the wording is tested.
 *
 * ```text
 * computer sheet  …your computers…
 *                 ───
 *                 ☁ Theodore Cloud   3 repositories     (trusted)
 *                 ☁ Set up Theodore Cloud  ›            (listed, not trusted) ─▶ Devices
 *   picked ─▶ [ Small | Standard · Pro | Large · Team ]  not allowed: shown, disabled
 *             0.5 vCPU · 4 GiB memory · 8 GB disk
 *             Uses cloud hours · 2.1 of 40 h used this month · 1 of 5 running
 * ```
 */
import type { FleetDeviceView } from '../fleet/types';
import type { MachineSize } from '../gen/fleet';

export const CLOUD_KIND = 'cloud';
export const CLOUD_NAME = 'Theodore Cloud';
export const CLOUD_SUBTITLE = "Runs spaces in Theodore's cloud";
/** The trust confirm's (and the card's) word on what trusting it means. */
export const CLOUD_TRUST_NOTE =
  "Its key is held by the Theodore cloud. Trust it to run spaces there; it can't reach this computer's spaces.";

export const isCloud = (kind: string): boolean => kind === CLOUD_KIND;

/** One size the cloud runs a space on (`CloudMachine`, shape-checked). */
export interface CloudMachineView {
  size: MachineSize;
  cpuMillis: number;
  memoryMib: number;
  diskGib: number;
  /** The user's plan allows it. */
  allowed: boolean;
}

/** What the cloud device offers this user (`CloudOffer`, shape-checked). */
export interface CloudOfferView {
  machines: CloudMachineView[];
  /** `free` | `pro` | `team` (display only). */
  plan: string;
  minutesUsed: number;
  /** 0: unknown. */
  minutesIncluded: number;
  parallelLimit: number;
  running: number;
  /** Agents whose token is in the cloud's vault. */
  agentsConnected: string[];
}

const SIZES: readonly MachineSize[] = ['small', 'standard', 'large'];
const isSize = (v: unknown): v is MachineSize =>
  (SIZES as readonly unknown[]).includes(v);
const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

/**
 * A device's `cloud` as the pickers read it; `null` when absent or not an
 * object. The listing is unsigned: the cloud checks every start again.
 */
export function uiCloudOffer(v: unknown): CloudOfferView | null {
  if (typeof v !== 'object' || v === null) return null;
  const x = v as Record<string, unknown>;
  const machines: CloudMachineView[] = [];
  for (const m of Array.isArray(x.machines) ? x.machines : []) {
    if (typeof m !== 'object' || m === null) continue;
    const y = m as Record<string, unknown>;
    if (!isSize(y.size) || machines.some((o) => o.size === y.size)) continue;
    machines.push({
      size: y.size,
      cpuMillis: count(y.cpu_millis),
      memoryMib: count(y.memory_mib),
      diskGib: count(y.disk_gib),
      allowed: y.allowed === true,
    });
  }
  const agents = Array.isArray(x.agents_connected)
    ? x.agents_connected
        .filter((a): a is string => typeof a === 'string' && a.length <= 40)
        .slice(0, 8)
    : [];
  return {
    machines,
    plan: typeof x.plan === 'string' ? x.plan.slice(0, 20) : '',
    minutesUsed: count(x.minutes_used),
    minutesIncluded: count(x.minutes_included),
    parallelLimit: count(x.parallel_limit),
    running: count(x.running),
    agentsConnected: [...new Set(agents)],
  };
}

// ── the computer sheet's entry ─────────────────────────────────────────────

/** The cloud in the computer sheet: its row once trusted, else a way to
 *  set it up; nothing when the cloud doesn't list one. */
export type CloudEntry =
  | { kind: 'cloud'; device: FleetDeviceView; enabled: boolean; detail: string }
  | { kind: 'setup'; device: FleetDeviceView }
  | null;

export const SETUP_LABEL = 'Set up Theodore Cloud';

/** The cloud device listed to this one, if any. */
export const cloudDevice = (
  devices: readonly FleetDeviceView[],
): FleetDeviceView | null =>
  devices.find((d) => !d.thisDevice && isCloud(d.kind)) ?? null;

export function cloudEntry(devices: readonly FleetDeviceView[]): CloudEntry {
  const d = cloudDevice(devices);
  if (!d) return null;
  if (!d.trusted) return { kind: 'setup', device: d };
  const n = d.projects.length;
  return {
    kind: 'cloud',
    device: d,
    enabled: n > 0,
    detail:
      n > 0
        ? `${n} repositor${n === 1 ? 'y' : 'ies'}`
        : 'No repositories yet: link GitHub from the desktop app',
  };
}

/** The cloud lists no agent with a token: a start can't run. */
export function needsAgent(d: Pick<FleetDeviceView, 'agents' | 'cloud'>) {
  return d.cloud ? d.cloud.agentsConnected.length === 0 : d.agents.length === 0;
}

// ── machine sizes ──────────────────────────────────────────────────────────

export const MACHINE_LABEL: Record<MachineSize, string> = {
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

/** The plan that unlocks a size (docs/cloud-spaces.md "Machines and plans"). */
export const UNLOCK_PLAN: Record<MachineSize, string> = {
  small: 'Free',
  standard: 'Pro',
  large: 'Team',
};

/** 1.5 → "1.5", 4 → "4", 0.25 → "0.3": one decimal at most. */
const num = (n: number): string => String(Math.round(n * 10) / 10);

/** 500 → "0.5 vCPU". */
export const vcpuText = (millis: number): string =>
  `${num(millis / 1000)} vCPU`;

/** "0.5 vCPU · 4 GiB memory · 8 GB disk". */
export const machineSpecs = (m: CloudMachineView): string =>
  `${vcpuText(m.cpuMillis)} · ${num(m.memoryMib / 1024)} GiB memory · ${num(m.diskGib)} GB disk`;

/** The size a start uses when none was picked: the first the plan allows. */
export function defaultMachine(
  offer: CloudOfferView | null | undefined,
): MachineSize | null {
  return offer?.machines.find((m) => m.allowed)?.size ?? null;
}

/** `picked` when the offer still allows it, else the default. */
export function resolveMachine(
  offer: CloudOfferView | null | undefined,
  picked: MachineSize | null,
): MachineSize | null {
  const ok = offer?.machines.some((m) => m.size === picked && m.allowed);
  return ok ? picked : defaultMachine(offer);
}

export interface MachineOption {
  size: MachineSize;
  label: string;
  specs: string;
  enabled: boolean;
  /** The plan that unlocks it, when the user's doesn't. */
  unlock: string | null;
  selected: boolean;
  accessibilityLabel: string;
}

/** The size control's segments, as the offer lists them. */
export function machineOptions(
  offer: CloudOfferView | null | undefined,
  picked: MachineSize | null,
): MachineOption[] {
  const now = resolveMachine(offer, picked);
  return (offer?.machines ?? []).map((m) => {
    const label = MACHINE_LABEL[m.size];
    const specs = machineSpecs(m);
    const unlock = m.allowed ? null : UNLOCK_PLAN[m.size];
    return {
      size: m.size,
      label,
      specs,
      enabled: m.allowed,
      unlock,
      selected: m.size === now,
      accessibilityLabel: unlock
        ? `${label}, ${specs}, needs ${unlock}`
        : `${label}, ${specs}`,
    };
  });
}

/** Minutes as hours, one decimal: 126 → "2.1". */
export const hoursText = (minutes: number): string =>
  (Math.max(0, minutes) / 60).toFixed(1);

/** "2.1 of 40 h used this month" (the allowance without a trailing ".0");
 *  without a known allowance "2.1 h used this month". */
export function usageText(
  offer: Pick<CloudOfferView, 'minutesUsed' | 'minutesIncluded'>,
): string {
  const used = hoursText(offer.minutesUsed);
  return offer.minutesIncluded > 0
    ? `${used} of ${num(offer.minutesIncluded / 60)} h used this month`
    : `${used} h used this month`;
}

/** "Uses cloud hours · 2.1 of 40 h used this month · 1 of 5 running". */
export function cloudHint(offer: CloudOfferView): string {
  const parts = ['Uses cloud hours', usageText(offer)];
  if (offer.parallelLimit > 0)
    parts.push(`${offer.running} of ${offer.parallelLimit} running`);
  return parts.join(' · ');
}

/** "pro" → "Pro"; "" → "". */
export const planLabel = (plan: string): string =>
  plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : '';

// ── Settings → Cloud ───────────────────────────────────────────────────────

export type SecretAgent = 'claude' | 'codex' | 'gemini';
export type SecretKind = 'api_key' | 'oauth_token';

export const SECRET_AGENTS: readonly SecretAgent[] = [
  'claude',
  'codex',
  'gemini',
];

export const AGENT_LABEL: Record<SecretAgent, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
};

export const KIND_CHOICE_LABEL: Record<SecretKind, string> = {
  api_key: 'API key',
  oauth_token: 'Subscription token (claude setup-token)',
};

/** The kinds a token of `agent` may be. */
export const kindsFor = (agent: SecretAgent): SecretKind[] =>
  agent === 'claude' ? ['api_key', 'oauth_token'] : ['api_key'];

/** What the cloud says is connected (`GET /v1/cloud/secrets`, never a value). */
export interface StoredSecret {
  agent: string;
  kind: string;
  updatedMs: number;
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Unix ms → "Dec 1, 2026" (local time). */
export function shortDate(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

export interface SecretRow {
  agent: SecretAgent;
  label: string;
  connected: boolean;
  /** "Connected · updated Dec 1, 2026" | "Not connected". */
  status: string;
  /** The stored token's kind, when connected. */
  kind: SecretKind | null;
}

/** Claude, Codex, Gemini, each connected or not. */
export function secretRows(stored: readonly StoredSecret[]): SecretRow[] {
  return SECRET_AGENTS.map((agent) => {
    const s = stored.find((x) => x.agent === agent);
    const kind =
      s?.kind === 'api_key' || s?.kind === 'oauth_token' ? s.kind : null;
    return {
      agent,
      label: AGENT_LABEL[agent],
      connected: !!s,
      status: s
        ? s.updatedMs > 0
          ? `Connected · updated ${shortDate(s.updatedMs)}`
          : 'Connected'
        : 'Not connected',
      kind,
    };
  });
}

/** Settings → Cloud's usage line, from the cloud device's offer. */
export interface CloudUsage {
  plan: string;
  usage: string;
  running: string | null;
}

export function cloudUsage(
  devices: readonly FleetDeviceView[],
): CloudUsage | null {
  const offer = cloudDevice(devices)?.cloud;
  if (!offer) return null;
  return {
    plan: planLabel(offer.plan),
    usage: usageText(offer),
    running:
      offer.parallelLimit > 0
        ? `${offer.running} of ${offer.parallelLimit} running`
        : null,
  };
}

/** Settings' Cloud row detail: the plan, when the cloud device lists one. */
export function cloudDetail(devices: readonly FleetDeviceView[]): string {
  return planLabel(cloudDevice(devices)?.cloud?.plan ?? '');
}
