/**
 * Plans, billing and quotas: the ONE catalog and the contract every slice
 * builds against (docs/plans.md). Pure data and types, no imports, so the
 * site (`site/`) can import this file as is for /pricing.
 *
 * ```text
 * billing subject = the org (every user has a personal org: Free / Pro;
 *                   a team org: Team, per seat)
 * Stripe webhook ─▶ Plans DO (one per org_id) ─ subscription row
 * hub / blobs    ─▶ plansClient(env, org).entitlements() ─▶ limits (cached 60 s)
 * cloud spaces   ─▶ canStart(...) before a container starts
 *                ─▶ usage(...) while it runs (interim) and when it stops (final)
 * ```
 *
 * Numbers are placeholders until cloud-spaces measures cost per container
 * hour: change them here only.
 */

export type PlanId = 'free' | 'pro' | 'team';
export type Machine = 'small' | 'standard' | 'large';

/** Which limit a `plan.limit_reached` names. */
export type LimitName =
  | 'devices'
  | 'history'
  | 'file_size'
  | 'cloud_hours'
  | 'parallel_cloud_spaces'
  | 'machine'
  | 'automation'
  | 'team';

export interface Limits {
  /** Devices per user in the org. */
  devices: number;
  /** Days a finished space's history is kept for the phone. */
  historyDays: number;
  /** Largest file between devices (plaintext bytes). */
  fileMaxBytes: number;
  /** Days an unfetched file stays in R2. */
  fileRetentionDays: number;
  /** Cloud minutes per billing month; Team: per seat, pooled over the org. */
  cloudMinutesPerMonth: number;
  /** Cloud spaces running at once; Team: per seat, pooled. */
  parallelCloudSpaces: number;
  /** Machine sizes the plan may start. */
  machines: readonly Machine[];
  /** Past the included minutes: billed per hour (true) or refused (false). */
  overage: boolean;
  /** GitHub "@theodore", Linear, Slack, cron triggers. */
  automation: boolean;
  /** Org, roles, shared inbox, shared skills/config, policies, audit log. */
  teamFeatures: boolean;
}

export interface PlanSpec {
  id: PlanId;
  name: string;
  /** Placeholder list price in USD cents per month (Team: per seat). */
  priceCents: number;
  perSeat: boolean;
  /** Placeholder overage price in USD cents per cloud hour (0: none). */
  overageCentsPerHour: number;
  /** Limits for ONE seat; `limitsFor` scales the pooled ones by seats. */
  limits: Limits;
  /** Shown on /pricing; on request, not enforced. */
  selfHostLicence: boolean;
}

const MB = 1024 * 1024;

/** THE catalog. Every number about plans lives here and nowhere else. */
export const PLANS: Readonly<Record<PlanId, PlanSpec>> = {
  free: {
    id: 'free',
    name: 'Free',
    priceCents: 0,
    perSeat: false,
    overageCentsPerHour: 0,
    selfHostLicence: false,
    limits: {
      devices: 3,
      historyDays: 7,
      fileMaxBytes: 25 * MB,
      fileRetentionDays: 1,
      cloudMinutesPerMonth: 3 * 60,
      parallelCloudSpaces: 1,
      machines: ['small'],
      overage: false,
      automation: false,
      teamFeatures: false,
    },
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceCents: 2000,
    perSeat: false,
    overageCentsPerHour: 50,
    selfHostLicence: false,
    limits: {
      devices: 10,
      historyDays: 90,
      fileMaxBytes: 500 * MB,
      fileRetentionDays: 30,
      cloudMinutesPerMonth: 40 * 60,
      parallelCloudSpaces: 5,
      machines: ['small', 'standard'],
      overage: true,
      automation: true,
      teamFeatures: false,
    },
  },
  team: {
    id: 'team',
    name: 'Team',
    priceCents: 3000,
    perSeat: true,
    overageCentsPerHour: 50,
    selfHostLicence: true,
    limits: {
      devices: 10,
      historyDays: 90,
      fileMaxBytes: 500 * MB,
      fileRetentionDays: 30,
      cloudMinutesPerMonth: 60 * 60,
      parallelCloudSpaces: 10,
      machines: ['small', 'standard', 'large'],
      overage: true,
      automation: true,
      teamFeatures: true,
    },
  },
};

/** The org's limits: Team's cloud minutes and parallel spaces pool over seats. */
export function limitsFor(plan: PlanId, seats: number): Limits {
  const spec = PLANS[plan];
  const n = spec.perSeat ? Math.max(1, Math.floor(seats)) : 1;
  return {
    ...spec.limits,
    cloudMinutesPerMonth: spec.limits.cloudMinutesPerMonth * n,
    parallelCloudSpaces: spec.limits.parallelCloudSpaces * n,
  };
}

/** Where every upgrade prompt points (the web sells; never inside iOS). */
export const PRICING_URL = 'https://theodore.cloud/pricing';

export type SubscriptionStatus =
  'none' | 'active' | 'trialing' | 'past_due' | 'canceled';

/** `GET /v1/plan` (bearer JWT with org_id) answers this. */
export interface Entitlements {
  orgId: string;
  plan: PlanId;
  status: SubscriptionStatus;
  seats: number;
  limits: Limits;
  /** The current billing month (UTC month for Free). */
  period: { startMs: number; endMs: number };
  usage: { cloudMinutes: number; runningCloudSpaces: number };
  /** Set only when the caller may manage billing (org admin). */
  canManageBilling: boolean;
  upgradeUrl: string;
}

/** The error code every refusal over a plan limit carries. */
export const LIMIT_REACHED = 'plan.limit_reached';

/**
 * A refusal over a plan limit. HTTP: status 402 (403 for `devices`),
 * body `{ error: { code: 'plan.limit_reached', message, limit, upgrade_url } }`.
 * Fleet socket / refused frames: code `plan.limit_reached`, message
 * `"<limit>: <people text> <upgrade_url>"` (the frame has no extra fields).
 */
export interface LimitReached {
  code: typeof LIMIT_REACHED;
  limit: LimitName;
  message: string;
  upgradeUrl: string;
}

/** Called by cloud spaces before a container starts. */
export interface CanStartInput {
  orgId: string;
  userId: string;
  /** The cloud space's id; ok reserves a running slot for it (a lease). */
  spaceId: string;
  machine: Machine;
  nowMs: number;
}

/**
 * A Team org's policy refused the member (their own cloud-hours cap, in
 * the org's `OrgTeam`): the plans client's `memberCap` hook, checked before
 * the Plans DO reserves a lease (docs/team.md "Plans").
 */
export interface PolicyBlocked {
  code: 'team.policy_blocked';
  rule: 'cloud_hours';
  message: string;
}

/**
 * The per-member cap a Team org's policy sets (`memberCapCheck` in
 * src/team/plans.ts): the plans client runs it before `canStart`.
 */
export type MemberCap = (
  orgId: string,
  userId: string,
) => Promise<{ ok: true } | { ok: false; blocked: { message: string } }>;

/** What the Plans DO answers (the plan's own limits). */
export type PlanCanStartResult =
  | { ok: true; remainingMinutes: number; overage: boolean }
  | ({ ok: false } & LimitReached);

/** What the plans client answers: the DO's, or the member cap's refusal. */
export type CanStartResult =
  PlanCanStartResult | ({ ok: false } & PolicyBlocked);

/**
 * Metering from cloud spaces. Idempotent per `(spaceId, startedMs)`: an
 * interim record (final false, about every 5 min) and the final one upsert
 * the same ledger row with a later `stoppedMs`. `final` releases the slot
 * `canStart` reserved. A lease with no record for 20 min is released.
 */
export interface UsageInput {
  orgId: string;
  userId: string;
  spaceId: string;
  startedMs: number;
  stoppedMs: number;
  machine: Machine;
  final: boolean;
}

export interface UsageResult {
  /** Included minutes left this period (never below 0). */
  remainingMinutes: number;
  /** Minutes past the included ones this period (billed when overage). */
  overageMinutes: number;
  /** True: the plan has no overage and the minutes are spent: stop it. */
  stop: boolean;
}

/** Machine weight: a large hour counts as this many included hours. */
export const MACHINE_WEIGHT: Readonly<Record<Machine, number>> = {
  small: 1,
  standard: 1,
  large: 2,
};

/**
 * What every slice calls; `plansClient(env, orgId)` in
 * `cloud/src/plans/client.ts` implements it over the `PLANS` Durable Object
 * binding (class `Plans`); tests use an in-memory one.
 */
export interface PlansApi {
  entitlements(orgId: string, nowMs: number): Promise<Entitlements>;
  canStart(input: CanStartInput): Promise<CanStartResult>;
  usage(input: UsageInput): Promise<UsageResult>;
  /** One member's weighted cloud minutes in the current period (Team caps). */
  memberMinutes(orgId: string, userId: string, nowMs: number): Promise<number>;
}

/** What Stripe billing writes (the webhook); one row per org. */
export interface Subscription {
  orgId: string;
  plan: PlanId;
  status: SubscriptionStatus;
  seats: number;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  /** The Stripe billing period; null: the UTC calendar month. */
  periodStartMs: number | null;
  periodEndMs: number | null;
  /** Stripe's event `created` (s) last applied: older events are ignored. */
  updatedFromEventAt: number;
}

/** The billing side of the store (Stripe slice uses only this). */
export interface BillingStore {
  subscription(orgId: string): Promise<Subscription | null>;
  /** Applies only when `sub.updatedFromEventAt` is newer than the stored one. */
  putSubscription(sub: Subscription): Promise<void>;
  /** True the first time an event id is seen (webhook idempotency). */
  markEventSeen(eventId: string, nowMs: number): Promise<boolean>;
  /** Overage minutes not yet sent to Stripe's meter, then marked sent. */
  unreportedOverage(
    orgId: string,
  ): Promise<{ minutes: number; upToMs: number }>;
  markOverageReported(orgId: string, upToMs: number): Promise<void>;
}
