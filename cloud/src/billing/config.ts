/**
 * Stripe billing's configuration: two secrets and four names, all Worker
 * env fields. None is set yet (docs/cloud.md "Billing"); until every one is,
 * every billing route answers `503 billing.unavailable`.
 */
import { flagOn } from '../features';
import { CloudError } from '../errors';
import type { PlanId } from '../plans/contract';

export interface BillingEnv {
  /** The PLANS_BILLING flag (src/features.ts): not `"1"` ─▶ no Stripe at all. */
  PLANS_BILLING?: string;
  /** Worker secret: Stripe's secret API key (`sk_test_…` / `sk_live_…`). */
  STRIPE_SECRET_KEY?: string;
  /** Worker secret: the webhook endpoint's signing secret (`whsec_…`). */
  STRIPE_WEBHOOK_SECRET?: string;
  /** Var: the Pro monthly price id (`price_…`). */
  STRIPE_PRICE_PRO?: string;
  /** Var: the Team monthly per-seat price id (`price_…`). */
  STRIPE_PRICE_TEAM?: string;
  /** Var: the metered overage price id (per hour = per 60 meter units). */
  STRIPE_PRICE_OVERAGE?: string;
  /** Var: the Billing Meter's event name (aggregation "sum", value = minutes). */
  STRIPE_METER_EVENT?: string;
}

export interface BillingConfig {
  secretKey: string;
  webhookSecret: string;
  prices: { pro: string; team: string; overage: string };
  meterEvent: string;
}

/**
 * The configuration, or null when PLANS_BILLING is off or any field is
 * missing: every Stripe call (routes, overage alarm, seat sync) needs it.
 */
export function billingConfig(env: BillingEnv): BillingConfig | null {
  if (!flagOn(env.PLANS_BILLING)) return null;
  const {
    STRIPE_SECRET_KEY: secretKey,
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_PRICE_PRO: pro,
    STRIPE_PRICE_TEAM: team,
    STRIPE_PRICE_OVERAGE: overage,
    STRIPE_METER_EVENT: meterEvent,
  } = env;
  if (
    !secretKey ||
    !webhookSecret ||
    !pro ||
    !team ||
    !overage ||
    !meterEvent
  ) {
    return null;
  }
  return {
    secretKey,
    webhookSecret,
    prices: { pro, team, overage },
    meterEvent,
  };
}

export const unavailable = () =>
  new CloudError(503, 'billing.unavailable', 'billing is not configured');

/** The paid plan a price id sells, or null for any other price. */
export function planOfPrice(
  cfg: Pick<BillingConfig, 'prices'>,
  priceId: string,
): Exclude<PlanId, 'free'> | null {
  if (priceId === cfg.prices.pro) return 'pro';
  if (priceId === cfg.prices.team) return 'team';
  return null;
}
