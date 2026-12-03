/**
 * Overage: cloud minutes past the included ones go to Stripe's Billing
 * Meter as minutes. The meter sums them; the overage price is per hour,
 * so it is set per 60 units (`transform_quantity: divide_by 60, round up`
 * on the price, docs/cloud.md "Billing").
 *
 * ```text
 * store.unreportedOverage(org) ─▶ { minutes, upToMs }
 *   minutes rounded < 1 ─▶ nothing (it accumulates)
 *   no Stripe customer  ─▶ nothing
 * createMeterEvent(identifier `${org}:${upToMs}`) ─▶ markOverageReported(upToMs)
 * ```
 *
 * The identifier makes a resend of the same window one event at Stripe:
 * a crash between the two steps bills nothing twice.
 */
import type { BillingStore } from '../plans/contract';
import type { BillingConfig } from './config';
import type { StripeApi } from './stripe';

export type OverageReport =
  | { reported: true; minutes: number; identifier: string }
  | { reported: false; reason: 'nothing' | 'no_customer' };

export async function reportOverage(
  orgId: string,
  cfg: Pick<BillingConfig, 'meterEvent'>,
  deps: { store: BillingStore; stripe: StripeApi },
): Promise<OverageReport> {
  const { minutes, upToMs } = await deps.store.unreportedOverage(orgId);
  const value = Math.round(minutes);
  if (value < 1) return { reported: false, reason: 'nothing' };
  const customerId = (await deps.store.subscription(orgId))?.stripeCustomerId;
  if (!customerId) return { reported: false, reason: 'no_customer' };
  const identifier = `${orgId}:${upToMs}`;
  await deps.stripe.createMeterEvent({
    eventName: cfg.meterEvent,
    customerId,
    value,
    identifier,
    timestamp: Math.floor(upToMs / 1000),
  });
  await deps.store.markOverageReported(orgId, upToMs);
  return { reported: true, minutes: value, identifier };
}

/**
 * For a cron or the Plans DO alarm: reports each org, one failure doesn't
 * stop the others. Returns how many were reported and how many failed.
 */
export async function reportOverageForOrgs(
  orgIds: readonly string[],
  cfg: Pick<BillingConfig, 'meterEvent'>,
  deps: {
    store: (orgId: string) => BillingStore;
    stripe: StripeApi;
    onError?: (orgId: string, e: unknown) => void;
  },
): Promise<{ reported: number; failed: number }> {
  let reported = 0;
  let failed = 0;
  for (const orgId of orgIds) {
    try {
      const r = await reportOverage(orgId, cfg, {
        store: deps.store(orgId),
        stripe: deps.stripe,
      });
      if (r.reported) reported += 1;
    } catch (e) {
      failed += 1;
      deps.onError?.(orgId, e);
    }
  }
  return { reported, failed };
}
