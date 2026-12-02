/**
 * `POST /v1/billing/portal` ─▶ `{ url }`: Stripe's customer portal, where an
 * org admin changes the plan's seats, the card, cancels, sees invoices.
 * An org that never started a checkout has no customer: 404.
 */
import { CloudError, json } from '../errors';
import { PRICING_URL, type BillingStore } from '../plans/contract';
import type { BillingCaller } from './checkout';
import type { StripeApi } from './stripe';

export async function openPortal(
  who: BillingCaller,
  deps: { store: BillingStore; stripe: StripeApi },
): Promise<Response> {
  const customerId = (await deps.store.subscription(who.orgId))
    ?.stripeCustomerId;
  if (!customerId) {
    throw new CloudError(
      404,
      'billing.no_customer',
      'this organization has no billing account yet',
    );
  }
  const s = await deps.stripe.createPortalSession({
    customerId,
    returnUrl: PRICING_URL,
  });
  return json({ url: s.url });
}
