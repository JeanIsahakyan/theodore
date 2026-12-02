/**
 * `POST /v1/billing/checkout {plan, seats?}` ─▶ `{ url }`, a Stripe Checkout
 * page. The web sells; the iOS app never calls this (App Store 3.1.1).
 *
 * ```text
 * caller: org admin (JWT role admin) ── else ─▶ 403 billing.forbidden
 * plan pro  ─▶ personal org only   ┐ else ─▶ 400 billing.plan_not_allowed
 * plan team ─▶ team org, seats ≥ 1 ┘
 * org already on that plan (active / trialing / past_due) ─▶ 409 billing.already_subscribed
 * customer: the org's, or a new one (metadata.org_id, idempotent per org)
 * session: plan price × quantity + metered overage price,
 *          metadata.org_id on the session and the subscription
 * ```
 */
import type { Caller } from '../auth';
import { CloudError, json } from '../errors';
import { PRICING_URL, type BillingStore } from '../plans/contract';
import type { BillingConfig } from './config';
import type { StripeApi } from './stripe';
import { serving } from './webhook';

/** A Team checkout sells at most this many seats at once. */
export const MAX_SEATS = 1000;

export const SUCCESS_URL = `${PRICING_URL}?checkout=success`;
export const CANCEL_URL = `${PRICING_URL}?checkout=cancel`;

export interface BillingCaller {
  userId: string;
  orgId: string;
}

/** The caller's org, when they may manage its billing. */
export function billingAdmin(caller: Caller): BillingCaller {
  if (!caller.organizationId || caller.role !== 'admin') {
    throw new CloudError(
      403,
      'billing.forbidden',
      "only the organization's admin can manage billing",
    );
  }
  return { userId: caller.userId, orgId: caller.organizationId };
}

export interface CheckoutRequest {
  plan: 'pro' | 'team';
  seats: number;
}

export function parseCheckout(body: Record<string, unknown>): CheckoutRequest {
  const plan = body.plan;
  if (plan !== 'pro' && plan !== 'team') {
    throw new CloudError(400, 'cloud.bad_request', "plan is 'pro' or 'team'");
  }
  const raw = body.seats ?? 1;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > MAX_SEATS ||
    (plan === 'pro' && raw !== 1)
  ) {
    throw new CloudError(
      400,
      'cloud.bad_request',
      plan === 'pro'
        ? 'Pro has no seats'
        : `seats is a whole number from 1 to ${MAX_SEATS}`,
    );
  }
  return { plan, seats: raw };
}

export interface CheckoutDeps {
  store: BillingStore;
  stripe: StripeApi;
  /** True when the org is the caller's personal one (`personal:<user>`). */
  personal: boolean;
}

export async function startCheckout(
  who: BillingCaller,
  req: CheckoutRequest,
  cfg: BillingConfig,
  deps: CheckoutDeps,
): Promise<Response> {
  if (req.plan === 'pro' && !deps.personal) {
    throw new CloudError(
      400,
      'billing.plan_not_allowed',
      'Pro is for a personal organization; a team buys Team',
    );
  }
  if (req.plan === 'team' && deps.personal) {
    throw new CloudError(
      400,
      'billing.plan_not_allowed',
      'Team is for a team organization, not a personal one',
    );
  }
  const sub = await deps.store.subscription(who.orgId);
  if (sub && sub.plan === req.plan && serving(sub.status)) {
    throw new CloudError(
      409,
      'billing.already_subscribed',
      'already on this plan: change it in the billing portal',
    );
  }

  let customerId = sub?.stripeCustomerId ?? null;
  if (!customerId) {
    const c = await deps.stripe.createCustomer({
      orgId: who.orgId,
      idempotencyKey: `customer:${who.orgId}`,
    });
    customerId = c.id;
    if (!sub) {
      // Remember the customer before any event: event 0 loses to every real one.
      await deps.store.putSubscription({
        orgId: who.orgId,
        plan: 'free',
        status: 'none',
        seats: 1,
        stripeCustomerId: customerId,
        stripeSubscriptionId: null,
        periodStartMs: null,
        periodEndMs: null,
        updatedFromEventAt: 0,
      });
    }
  }

  const session = await deps.stripe.createCheckoutSession({
    orgId: who.orgId,
    customerId,
    lineItems: [
      {
        price: req.plan === 'pro' ? cfg.prices.pro : cfg.prices.team,
        quantity: req.seats,
      },
      { price: cfg.prices.overage },
    ],
    successUrl: SUCCESS_URL,
    cancelUrl: CANCEL_URL,
    idempotencyKey: crypto.randomUUID(),
  });
  if (!session.url) {
    throw new CloudError(502, 'billing.stripe', 'Stripe returned no URL');
  }
  return json({ url: session.url });
}
