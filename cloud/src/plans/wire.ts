/**
 * The Plans Durable Object's internal routes: paths and the checks on
 * what comes in. Only the Worker holds the `PLANS` binding, so these are
 * not reachable from the internet; still, every body is validated.
 */
import { CloudError } from '../errors';
import type {
  CanStartInput,
  Machine,
  PlanId,
  Subscription,
  SubscriptionStatus,
  UsageInput,
} from './contract';

export const PLANS_PATHS = {
  entitlements: '/entitlements',
  canStart: '/can-start',
  usage: '/usage',
  subscription: '/subscription',
  eventSeen: '/event-seen',
  overage: '/overage',
  memberMinutes: '/member-minutes',
} as const;

/** A run longer than this is a bad record, not usage (a clock gone wrong). */
export const MAX_RUN_MS = 45 * 24 * 60 * 60 * 1000;

const MACHINES: readonly Machine[] = ['small', 'standard', 'large'];
const PLAN_IDS: readonly PlanId[] = ['free', 'pro', 'team'];
const STATUSES: readonly SubscriptionStatus[] = [
  'none',
  'active',
  'trialing',
  'past_due',
  'canceled',
];

const bad = (why: string) => new CloudError(400, 'plan.bad_request', why);

type Body = Record<string, unknown>;

export function asBody(v: unknown): Body {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw bad('body is not a JSON object');
  }
  return v as Body;
}

export function str(b: Body, k: string, max = 256): string {
  const v = b[k];
  if (typeof v !== 'string' || v === '' || v.length > max) {
    throw bad(`${k} is required`);
  }
  return v;
}

function optStr(b: Body, k: string): string | null {
  const v = b[k];
  if (v === null || v === undefined) return null;
  return str(b, k);
}

export function int(b: Body, k: string, min = 0): number {
  const v = b[k];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) {
    throw bad(`${k} must be an integer ≥ ${min}`);
  }
  return v;
}

function optInt(b: Body, k: string): number | null {
  const v = b[k];
  return v === null || v === undefined ? null : int(b, k);
}

function oneOf<T extends string>(b: Body, k: string, all: readonly T[]): T {
  const v = b[k];
  if (typeof v !== 'string' || !all.includes(v as T)) {
    throw bad(`${k} must be one of ${all.join(', ')}`);
  }
  return v as T;
}

function bool(b: Body, k: string): boolean {
  const v = b[k];
  if (typeof v !== 'boolean') throw bad(`${k} must be a boolean`);
  return v;
}

export function parseCanStart(v: unknown): CanStartInput {
  const b = asBody(v);
  return {
    orgId: str(b, 'orgId'),
    userId: str(b, 'userId'),
    spaceId: str(b, 'spaceId'),
    machine: oneOf(b, 'machine', MACHINES),
    nowMs: int(b, 'nowMs'),
  };
}

export function parseUsage(v: unknown): UsageInput {
  const b = asBody(v);
  const startedMs = int(b, 'startedMs');
  const stoppedMs = int(b, 'stoppedMs');
  if (stoppedMs < startedMs || stoppedMs - startedMs > MAX_RUN_MS) {
    throw bad('stoppedMs must be after startedMs, within 45 days');
  }
  return {
    orgId: str(b, 'orgId'),
    userId: str(b, 'userId'),
    spaceId: str(b, 'spaceId'),
    startedMs,
    stoppedMs,
    machine: oneOf(b, 'machine', MACHINES),
    final: bool(b, 'final'),
  };
}

export function parseSubscription(v: unknown): Subscription {
  const b = asBody(v);
  return {
    orgId: str(b, 'orgId'),
    plan: oneOf(b, 'plan', PLAN_IDS),
    status: oneOf(b, 'status', STATUSES),
    seats: int(b, 'seats', 1),
    stripeCustomerId: optStr(b, 'stripeCustomerId'),
    stripeSubscriptionId: optStr(b, 'stripeSubscriptionId'),
    periodStartMs: optInt(b, 'periodStartMs'),
    periodEndMs: optInt(b, 'periodEndMs'),
    updatedFromEventAt: int(b, 'updatedFromEventAt'),
  };
}
