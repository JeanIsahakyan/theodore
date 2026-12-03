import { describe, expect, it } from 'vitest';
import type { StripeSubscription } from '../src/billing/stripe';
import {
  signStripePayload,
  statusOf,
  verifyStripeSignature,
} from '../src/billing/webhook';
import { ENV, NOW_MS, NOW_S, body, harness } from './billing-harness';

const SECRET = ENV.STRIPE_WEBHOOK_SECRET;
const START = NOW_S - 86_400;
const END = START + 30 * 86_400;

function sub(
  o: Partial<StripeSubscription> & {
    price?: string;
    quantity?: number;
    org?: string;
  } = {},
): StripeSubscription {
  return {
    id: o.id ?? 'sub_test_1',
    object: 'subscription',
    customer: o.customer ?? 'cus_test_1',
    status: o.status ?? 'active',
    metadata: { org_id: o.org ?? 'org_team' },
    items: {
      data: [
        {
          id: 'si_test_plan',
          quantity: o.quantity ?? 3,
          price: { id: o.price ?? ENV.STRIPE_PRICE_TEAM },
          current_period_start: START,
          current_period_end: END,
        },
        { id: 'si_test_over', price: { id: ENV.STRIPE_PRICE_OVERAGE } },
      ],
    },
  };
}

describe('Stripe-Signature', () => {
  const raw = '{"id":"evt_1"}';

  it('accepts a good signature, among others', async () => {
    const good = await signStripePayload(SECRET, raw, NOW_S);
    await verifyStripeSignature(SECRET, raw, good, NOW_MS);
    const v1 = good.split('v1=')[1];
    await verifyStripeSignature(
      SECRET,
      raw,
      `t=${NOW_S},v1=${'0'.repeat(64)},v0=abc,v1=${v1}`,
      NOW_MS,
    );
  });

  it.each([
    ['missing', null],
    ['malformed', 'garbage'],
    ['no v1', `t=${NOW_S},v0=abc`],
    ['wrong', `t=${NOW_S},v1=${'a'.repeat(64)}`],
  ])('refuses %s', async (_name, header) => {
    await expect(
      verifyStripeSignature(SECRET, raw, header, NOW_MS),
    ).rejects.toMatchObject({ status: 400, code: 'billing.bad_signature' });
  });

  it('refuses another secret, another body and a stale or future t', async () => {
    const other = await signStripePayload('whsec_other', raw, NOW_S);
    await expect(
      verifyStripeSignature(SECRET, raw, other, NOW_MS),
    ).rejects.toMatchObject({ code: 'billing.bad_signature' });
    const good = await signStripePayload(SECRET, raw, NOW_S);
    await expect(
      verifyStripeSignature(SECRET, raw + ' ', good, NOW_MS),
    ).rejects.toMatchObject({ code: 'billing.bad_signature' });
    for (const t of [NOW_S - 301, NOW_S + 301]) {
      const s = await signStripePayload(SECRET, raw, t);
      await expect(
        verifyStripeSignature(SECRET, raw, s, NOW_MS),
      ).rejects.toMatchObject({ code: 'billing.bad_signature' });
    }
    // Within 5 minutes is fine.
    const edge = await signStripePayload(SECRET, raw, NOW_S - 299);
    await verifyStripeSignature(SECRET, raw, edge, NOW_MS);
  });

  it('a bad signature through the route is 400 and stores nothing', async () => {
    const h = harness();
    const res = await h.deliver('customer.subscription.created', sub(), {
      secret: 'whsec_wrong',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('x-theodore-error')).toBe('billing.bad_signature');
    expect(await h.store('org_team').subscription('org_team')).toBeNull();
    const stale = await h.deliver('customer.subscription.created', sub(), {
      t: NOW_S - 3600,
    });
    expect(stale.status).toBe(400);
  });
});

describe('webhook events', () => {
  it('subscription.created records plan, seats, status and period', async () => {
    const h = harness();
    const res = await h.deliver('customer.subscription.created', sub());
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ received: true, applied: true });
    expect(await h.store('org_team').subscription('org_team')).toEqual({
      orgId: 'org_team',
      plan: 'team',
      status: 'active',
      seats: 3,
      stripeCustomerId: 'cus_test_1',
      stripeSubscriptionId: 'sub_test_1',
      periodStartMs: START * 1000,
      periodEndMs: END * 1000,
      updatedFromEventAt: NOW_S,
    });
  });

  it('Pro has one seat whatever the quantity', async () => {
    const h = harness();
    await h.deliver(
      'customer.subscription.created',
      sub({ price: ENV.STRIPE_PRICE_PRO, quantity: 4, org: 'org_p' }),
    );
    expect(await h.store('org_p').subscription('org_p')).toMatchObject({
      plan: 'pro',
      seats: 1,
    });
  });

  it('subscription.updated changes seats; past_due keeps the plan', async () => {
    const h = harness();
    await h.deliver('customer.subscription.created', sub());
    await h.deliver(
      'customer.subscription.updated',
      sub({ quantity: 5, status: 'past_due' }),
      { created: NOW_S + 10 },
    );
    expect(await h.store('org_team').subscription('org_team')).toMatchObject({
      plan: 'team',
      status: 'past_due',
      seats: 5,
      updatedFromEventAt: NOW_S + 10,
    });
  });

  it('subscription.deleted drops to free, canceled', async () => {
    const h = harness();
    await h.deliver('customer.subscription.created', sub());
    await h.deliver(
      'customer.subscription.deleted',
      sub({ status: 'canceled' }),
      { created: NOW_S + 10 },
    );
    expect(await h.store('org_team').subscription('org_team')).toMatchObject({
      plan: 'free',
      status: 'canceled',
      seats: 1,
      stripeCustomerId: 'cus_test_1',
      periodStartMs: null,
    });
  });

  it('checkout.session.completed fetches the subscription', async () => {
    const h = harness();
    const customer = await h.stripe.createCustomer({
      orgId: 'org_team',
      idempotencyKey: 'k',
    });
    const s = await h.stripe.createCheckoutSession({
      orgId: 'org_team',
      customerId: customer.id,
      lineItems: [
        { price: ENV.STRIPE_PRICE_TEAM, quantity: 2 },
        { price: ENV.STRIPE_PRICE_OVERAGE },
      ],
      successUrl: 'x',
      cancelUrl: 'y',
      idempotencyKey: 'c',
    });
    const done = h.stripe.completeCheckout(s.id, { start: START, end: END });
    expect(done.session.id).toMatch(/^cs_test_/);
    expect(done.subscription.id).toMatch(/^sub_test/);
    const res = await h.deliver('checkout.session.completed', done.session);
    expect(await body(res)).toMatchObject({ applied: true });
    expect(h.stripe.calls).toContain(
      `retrieveSubscription ${done.subscription.id}`,
    );
    expect(await h.store('org_team').subscription('org_team')).toMatchObject({
      plan: 'team',
      seats: 2,
      stripeCustomerId: customer.id,
      stripeSubscriptionId: done.subscription.id,
    });
  });

  it('invoice.payment_failed and invoice.paid reconcile the status', async () => {
    const h = harness();
    const s = sub();
    h.stripe.subscriptions.set(s.id, s);
    // API 2025+: the subscription is under parent.subscription_details.
    const invoice = (id: string) => ({
      id,
      object: 'invoice',
      customer: 'cus_test_1',
      parent: {
        type: 'subscription_details',
        subscription_details: {
          subscription: s.id,
          metadata: { org_id: 'org_team' },
        },
      },
    });
    s.status = 'past_due';
    await h.deliver('invoice.payment_failed', invoice('in_1'));
    expect((await h.store('org_team').subscription('org_team'))?.status).toBe(
      'past_due',
    );
    s.status = 'active';
    // Older API shape: subscription + subscription_details at the top.
    await h.deliver(
      'invoice.paid',
      {
        id: 'in_2',
        object: 'invoice',
        subscription: s.id,
        subscription_details: { metadata: { org_id: 'org_team' } },
      },
      { created: NOW_S + 5 },
    );
    expect((await h.store('org_team').subscription('org_team'))?.status).toBe(
      'active',
    );
  });

  it('a replayed event answers 200 and changes nothing', async () => {
    const h = harness();
    const s = sub();
    await h.deliver('customer.subscription.created', s, { id: 'evt_x' });
    const before = await h.store('org_team').subscription('org_team');
    const again = await h.deliver('customer.subscription.created', s, {
      id: 'evt_x',
    });
    expect(again.status).toBe(200);
    expect(await body(again)).toEqual({
      received: true,
      applied: true,
      duplicate: true,
    });
    expect(await h.store('org_team').subscription('org_team')).toEqual(before);
  });

  it('a failed apply is 500, not marked seen; the retry applies', async () => {
    const h = harness();
    const store = h.store('org_team');
    const put = store.putSubscription.bind(store);
    store.putSubscription = async () => {
      throw new Error('storage down');
    };
    const failed = await h.deliver('customer.subscription.created', sub(), {
      id: 'evt_retry',
    });
    expect(failed.status).toBe(500);
    expect(failed.headers.get('x-theodore-error')).toBe(
      'billing.webhook_failed',
    );
    expect(store.seen.has('evt_retry')).toBe(false);
    store.putSubscription = put;
    const retry = await h.deliver('customer.subscription.created', sub(), {
      id: 'evt_retry',
    });
    expect(await body(retry)).toEqual({ received: true, applied: true });
    expect((await store.subscription('org_team'))?.plan).toBe('team');
    expect(store.seen.has('evt_retry')).toBe(true);
  });

  it('a Stripe failure while applying is 502, and retried', async () => {
    const h = harness();
    const s = sub();
    h.stripe.subscriptions.set(s.id, s);
    const { CloudError } = await import('../src/errors');
    h.stripe.failNext = new CloudError(502, 'billing.stripe', 'down');
    const session = {
      id: 'cs_test_r',
      object: 'checkout.session',
      mode: 'subscription',
      subscription: s.id,
      metadata: { org_id: 'org_team' },
    };
    const failed = await h.deliver('checkout.session.completed', session, {
      id: 'evt_cs',
    });
    expect(failed.status).toBe(502);
    const retry = await h.deliver('checkout.session.completed', session, {
      id: 'evt_cs',
    });
    expect(await body(retry)).toEqual({ received: true, applied: true });
  });

  it('out of order: an older event loses to a newer one', async () => {
    const h = harness();
    await h.deliver('customer.subscription.updated', sub({ quantity: 7 }), {
      created: NOW_S + 60,
    });
    await h.deliver('customer.subscription.created', sub({ quantity: 2 }), {
      created: NOW_S,
    });
    expect((await h.store('org_team').subscription('org_team'))?.seats).toBe(7);
  });

  it('an old subscription ending does not undo a newer one', async () => {
    const h = harness();
    await h.deliver('customer.subscription.created', sub({ id: 'sub_new' }));
    await h.deliver(
      'customer.subscription.deleted',
      sub({ id: 'sub_old', status: 'canceled' }),
      { created: NOW_S + 30 },
    );
    expect(await h.store('org_team').subscription('org_team')).toMatchObject({
      plan: 'team',
      stripeSubscriptionId: 'sub_new',
    });
  });

  it('the org comes from metadata only; none or foreign prices are ignored', async () => {
    const h = harness();
    const noOrg = { ...sub(), metadata: {} };
    expect(
      await body(await h.deliver('customer.subscription.created', noOrg)),
    ).toEqual({ received: true, ignored: 'no_org' });
    const foreign = await h.deliver(
      'customer.subscription.created',
      sub({ price: 'price_someone_else' }),
    );
    expect(await body(foreign)).toEqual({ received: true, applied: false });
    expect(await h.store('org_team').subscription('org_team')).toBeNull();
    const other = await h.deliver('customer.created', { id: 'cus_x' });
    expect(await body(other)).toEqual({ received: true, ignored: 'type' });
  });

  it('a checkout whose subscription names another org is not applied', async () => {
    const h = harness();
    const s = sub({ org: 'org_other' });
    h.stripe.subscriptions.set(s.id, s);
    const res = await h.deliver('checkout.session.completed', {
      id: 'cs_test_x',
      object: 'checkout.session',
      mode: 'subscription',
      subscription: s.id,
      metadata: { org_id: 'org_team' },
    });
    expect(await body(res)).toMatchObject({ applied: false });
    expect(await h.store('org_team').subscription('org_team')).toBeNull();
  });

  it('a body that is not an event is 400', async () => {
    const h = harness();
    const raw = '{"nope":true}';
    const res = await h.route(
      new Request('https://api.theodore.cloud/v1/billing/webhook', {
        method: 'POST',
        headers: {
          'stripe-signature': await signStripePayload(SECRET, raw, NOW_S),
        },
        body: raw,
      }),
    );
    expect(res!.status).toBe(400);
  });

  it('maps Stripe statuses', () => {
    expect(
      [
        'active',
        'trialing',
        'past_due',
        'unpaid',
        'canceled',
        'incomplete',
        'incomplete_expired',
        'paused',
      ].map(statusOf),
    ).toEqual([
      'active',
      'trialing',
      'past_due',
      'past_due',
      'canceled',
      'none',
      'canceled',
      'canceled',
    ]);
  });
});
