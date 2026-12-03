/**
 * Plan and usage on the phone and the web (docs/mobile.md "Plan and
 * billing"). Pure: the network, the platform and the browser are injected,
 * so a test runs it with a fake `fetch`.
 *
 * ```text
 * Settings → Plan ─▶ GET /v1/plan (bearer) ─▶ Entitlements
 *     404 ─▶ hidden
 *     iOS      ─▶ plan, "12 h of 40 cloud hours used", reset date, devices, seats
 *                 and NOTHING to buy: no price, no button, no link (App Store 3.1.1)
 *     Android, web ─▶ + Upgrade (free) ─▶ app.theodore.cloud/upgrade?plan=pro
 *                    + Manage billing (paid, admin) ─▶ POST /v1/billing/portal ─▶ {url}
 * /upgrade?plan=pro|team (web) ─▶ signed in ─▶ POST /v1/billing/checkout ─▶ {url}
 *                                 ─▶ window.location.assign(url)
 * ```
 *
 * The JSON is `Entitlements` of `cloud/src/plans/contract.ts`; only the
 * fields the app shows are typed here (no number of the catalog is
 * repeated: the limits arrive in the answer).
 */

export type PlanId = 'free' | 'pro' | 'team';
export type PaidPlan = 'pro' | 'team';

export interface PlanLimits {
  devices: number;
  cloudMinutesPerMonth: number;
  parallelCloudSpaces: number;
}

export interface Entitlements {
  orgId: string;
  plan: PlanId;
  status: string;
  seats: number;
  limits: PlanLimits;
  period: { startMs: number; endMs: number };
  usage: { cloudMinutes: number; runningCloudSpaces: number };
  canManageBilling: boolean;
  upgradeUrl: string;
}

export type Fetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

/** Where Upgrade goes (the web app sells; never inside iOS). */
export const UPGRADE_URL = 'https://app.theodore.cloud/upgrade';

export const upgradeLink = (plan: PaidPlan = 'pro'): string =>
  `${UPGRADE_URL}?plan=${plan}`;

/** iOS never shows anything to buy; every other platform may. */
export const canSell = (os: string): boolean => os !== 'ios';

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Shape-checks the cloud's `Entitlements`; null when it isn't one. */
export function parseEntitlements(raw: unknown): Entitlements | null {
  if (!isObj(raw) || !isObj(raw.limits) || !isObj(raw.period)) return null;
  if (!isObj(raw.usage)) return null;
  const plan = raw.plan;
  if (plan !== 'free' && plan !== 'pro' && plan !== 'team') return null;
  const seats = num(raw.seats);
  const devices = num(raw.limits.devices);
  const minutes = num(raw.limits.cloudMinutesPerMonth);
  const parallel = num(raw.limits.parallelCloudSpaces);
  const start = num(raw.period.startMs);
  const end = num(raw.period.endMs);
  const used = num(raw.usage.cloudMinutes);
  const running = num(raw.usage.runningCloudSpaces);
  if (
    seats === null ||
    devices === null ||
    minutes === null ||
    parallel === null ||
    start === null ||
    end === null ||
    used === null ||
    running === null ||
    typeof raw.orgId !== 'string'
  ) {
    return null;
  }
  return {
    orgId: raw.orgId,
    plan,
    status: typeof raw.status === 'string' ? raw.status : 'none',
    seats,
    limits: {
      devices,
      cloudMinutesPerMonth: minutes,
      parallelCloudSpaces: parallel,
    },
    period: { startMs: start, endMs: end },
    usage: { cloudMinutes: used, runningCloudSpaces: running },
    canManageBilling: raw.canManageBilling === true,
    upgradeUrl: typeof raw.upgradeUrl === 'string' ? raw.upgradeUrl : '',
  };
}

export interface Api {
  baseUrl: string;
  fetch: Fetch;
  token: () => Promise<string | null>;
}

/** The cloud's `{ error: { code } }`, else null. */
function errorCode(text: string): string | null {
  try {
    const v: unknown = JSON.parse(text);
    if (isObj(v) && isObj(v.error) && typeof v.error.code === 'string') {
      return v.error.code;
    }
  } catch {
    // not JSON
  }
  return null;
}

async function call(
  api: Api,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; ok: boolean; text: string }> {
  const token = await api.token();
  if (!token) throw new PlanError('unauthorized', 401);
  const res = await api.fetch(`${api.baseUrl.replace(/\/+$/, '')}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, ok: res.ok, text: await res.text() };
}

export class PlanError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = 'PlanError';
  }
}

/**
 * `GET /v1/plan`. Null when the cloud has no plans (404) or answers
 * something that isn't an `Entitlements`: the section stays hidden.
 */
export async function fetchPlan(api: Api): Promise<Entitlements | null> {
  const r = await call(api, 'GET', '/v1/plan');
  if (r.status === 404) return null;
  if (!r.ok) throw new PlanError(errorCode(r.text) ?? 'plan.failed', r.status);
  try {
    return parseEntitlements(JSON.parse(r.text));
  } catch {
    return null;
  }
}

async function urlFrom(r: {
  ok: boolean;
  status: number;
  text: string;
}): Promise<string> {
  if (!r.ok) {
    throw new PlanError(errorCode(r.text) ?? 'billing.unavailable', r.status);
  }
  try {
    const v: unknown = JSON.parse(r.text);
    if (isObj(v) && typeof v.url === 'string' && /^https:\/\//.test(v.url)) {
      return v.url;
    }
  } catch {
    // fall through
  }
  throw new PlanError('billing.unavailable', r.status);
}

/** `POST /v1/billing/checkout` ─▶ the Stripe Checkout URL. */
export async function startCheckout(
  api: Api,
  plan: PaidPlan,
  seats?: number,
): Promise<string> {
  const body: { plan: PaidPlan; seats?: number } = { plan };
  if (plan === 'team') body.seats = seats ?? 1;
  return urlFrom(await call(api, 'POST', '/v1/billing/checkout', body));
}

/** `POST /v1/billing/portal` ─▶ the Stripe customer portal URL. */
export async function openPortal(api: Api): Promise<string> {
  return urlFrom(await call(api, 'POST', '/v1/billing/portal', {}));
}

// ── wording ────────────────────────────────────────────────────────────

export const planName = (plan: PlanId): string =>
  plan === 'free' ? 'Free' : plan === 'pro' ? 'Pro' : 'Team';

/** 720 ─▶ "12 h"; 90 ─▶ "1.5 h"; 0 ─▶ "0 h". */
export function hours(minutes: number): string {
  const h = Math.max(0, minutes) / 60;
  const r = Math.round(h * 10) / 10;
  return `${Number.isInteger(r) ? r : r.toFixed(1)} h`;
}

/** "12 h of 40 cloud hours used". */
export function usageText(e: Entitlements): string {
  const limit = hours(e.limits.cloudMinutesPerMonth).replace(/ h$/, '');
  return `${hours(e.usage.cloudMinutes)} of ${limit} cloud hours used`;
}

/** 0..1, for the bar. */
export function usageFraction(e: Entitlements): number {
  const max = e.limits.cloudMinutesPerMonth;
  if (max <= 0) return 0;
  return Math.max(0, Math.min(1, e.usage.cloudMinutes / max));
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

/** The reset date as "Resets Jan 1" (UTC, so every device agrees). */
export function resetText(e: Entitlements): string {
  const d = new Date(e.period.endMs);
  return `Resets ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export interface PlanRow {
  key: 'plan' | 'usage' | 'devices' | 'seats';
  label: string;
  detail: string;
}

export interface PlanAction {
  key: 'upgrade' | 'manage';
  label: string;
}

export interface PlanView {
  rows: PlanRow[];
  fraction: number;
  /** Always empty on iOS. */
  actions: PlanAction[];
}

/**
 * What the Plan section shows. `os` gates selling: on iOS `actions` is
 * empty and no row mentions a price or a way to buy.
 */
export function planView(e: Entitlements, os: string): PlanView {
  const rows: PlanRow[] = [
    { key: 'plan', label: 'Plan', detail: planName(e.plan) },
    { key: 'usage', label: usageText(e), detail: resetText(e) },
    { key: 'devices', label: 'Devices', detail: `Up to ${e.limits.devices}` },
  ];
  if (e.plan === 'team') {
    rows.push({ key: 'seats', label: 'Seats', detail: String(e.seats) });
  }
  const actions: PlanAction[] = [];
  if (canSell(os)) {
    if (e.plan === 'free') actions.push({ key: 'upgrade', label: 'Upgrade' });
    else if (e.canManageBilling) {
      actions.push({ key: 'manage', label: 'Manage billing' });
    }
  }
  return { rows, fraction: usageFraction(e), actions };
}

// ── the /upgrade route ─────────────────────────────────────────────────

export interface UpgradeParams {
  plan: PaidPlan;
  /** Team only; ≥ 1. */
  seats: number;
}

/** `?plan=pro|team&seats=n`: an unknown plan is Pro, seats are ≥ 1. */
export function parseUpgradeParams(
  plan: string | string[] | undefined,
  seats?: string | string[] | undefined,
): UpgradeParams {
  const p = Array.isArray(plan) ? plan[0] : plan;
  const s = Array.isArray(seats) ? seats[0] : seats;
  const n = Math.floor(Number(s));
  return {
    plan: p === 'team' ? 'team' : 'pro',
    seats: Number.isFinite(n) && n >= 1 ? n : 1,
  };
}

/** Readable words for a checkout or portal failure. */
export function billingErrorText(code: string): string {
  switch (code) {
    case 'billing.forbidden':
      return 'Only an organization admin can change the plan. Ask an admin of this organization.';
    case 'billing.already_subscribed':
      return 'This organization already has a subscription. Manage it from billing.';
    case 'billing.unavailable':
      return 'Billing is not available right now. Try again later.';
    case 'unauthorized':
      return 'Sign in again to continue.';
    default:
      return 'Something went wrong starting checkout. Try again.';
  }
}

export type UpgradeOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'error'; code: string; message: string; portal: boolean };

/** Starts Checkout; the screen navigates to `url` or shows the message. */
export async function runUpgrade(
  api: Api,
  { plan, seats }: UpgradeParams,
): Promise<UpgradeOutcome> {
  try {
    return { kind: 'redirect', url: await startCheckout(api, plan, seats) };
  } catch (e) {
    const code = e instanceof PlanError ? e.code : 'billing.unavailable';
    return {
      kind: 'error',
      code,
      message: billingErrorText(code),
      portal: code === 'billing.already_subscribed',
    };
  }
}

// ── plan limit refusals ───────────────────────────────────────────────

export const LIMIT_REACHED = 'plan.limit_reached';

/**
 * A fleet refusal's text `"<limit>: <text> <url>"`: the people text, and
 * the upgrade link (null on iOS, which shows the text only).
 */
export function limitPrompt(
  message: string,
  os: string,
): { text: string; upgradeUrl: string | null } {
  const url = /\bhttps?:\/\/\S+/.exec(message)?.[0] ?? null;
  const text = message
    .replace(/^\s*(?:fleet\.)?plan\.limit_reached\s*:?\s*/, '')
    .replace(/^[a-z_]+:\s+/, '')
    .replace(/\s*\bhttps?:\/\/\S+/g, '')
    .trim();
  return { text, upgradeUrl: canSell(os) ? url : null };
}

/**
 * True when an error line on screen is a plan limit that carries the
 * pricing link (`errorText` leaves it off iOS): the Upgrade action's cue.
 */
export function limitUpgrade(error: string | null, os: string): boolean {
  return !!error && canSell(os) && error.includes(PRICING_HOST);
}

const PRICING_HOST = 'theodore.cloud/pricing';
