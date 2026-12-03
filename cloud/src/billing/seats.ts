/**
 * Team seats follow the org's members: `syncSeats` sets the Team
 * subscription's quantity (prorated, Stripe's default). The team module
 * calls it on every member or invite change (`plansTeamPlans`). The webhook's
 * `customer.subscription.updated` then records the new seats.
 */
import type { BillingStore } from '../plans/contract';
import { planOfPrice, type BillingConfig } from './config';
import type { StripeApi } from './stripe';
import { serving } from './webhook';

export type SeatSync =
  | { updated: true; from: number; to: number }
  | { updated: false; reason: 'no_team_subscription' | 'unchanged' };

export async function syncSeats(
  orgId: string,
  seats: number,
  cfg: Pick<BillingConfig, 'prices'>,
  deps: { store: BillingStore; stripe: StripeApi },
): Promise<SeatSync> {
  const to = Math.max(1, Math.floor(seats));
  const sub = await deps.store.subscription(orgId);
  if (
    !sub ||
    sub.plan !== 'team' ||
    !serving(sub.status) ||
    !sub.stripeSubscriptionId
  ) {
    return { updated: false, reason: 'no_team_subscription' };
  }
  const remote = await deps.stripe.retrieveSubscription(
    sub.stripeSubscriptionId,
  );
  const item = remote.items.data.find(
    (i) => planOfPrice(cfg, i.price.id) === 'team',
  );
  if (!item) return { updated: false, reason: 'no_team_subscription' };
  const from = item.quantity ?? 1;
  if (from === to) return { updated: false, reason: 'unchanged' };
  await deps.stripe.updateSubscriptionQuantity({
    subscriptionId: remote.id,
    itemId: item.id,
    quantity: to,
    // Same change twice (a retry) is one change.
    idempotencyKey: `seats:${remote.id}:${from}->${to}`,
  });
  return { updated: true, from, to };
}
