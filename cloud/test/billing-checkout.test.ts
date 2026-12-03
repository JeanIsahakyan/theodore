import { describe, expect, it } from 'vitest';
import { CANCEL_URL, SUCCESS_URL } from '../src/billing/checkout';
import { BILLING_CORS_PATHS } from '../src/billing/route';
import { ENV, body, harness } from './billing-harness';

describe('POST /v1/billing/checkout', () => {
  it('Pro on a personal org: a customer, then a Checkout URL', async () => {
    const h = harness();
    const res = await h.post('/v1/billing/checkout', 'tok-admin-personal', {
      plan: 'pro',
    });
    expect(res!.status).toBe(200);
    const { url } = await body(res);
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
    const [session] = [...h.stripe.sessions.values()];
    expect(session).toMatchObject({
      orgId: 'org_personal_a',
      lineItems: [
        { price: ENV.STRIPE_PRICE_PRO, quantity: 1 },
        { price: ENV.STRIPE_PRICE_OVERAGE },
      ],
      successUrl: SUCCESS_URL,
      cancelUrl: CANCEL_URL,
    });
    expect(SUCCESS_URL).toBe('https://theodore.cloud/pricing?checkout=success');
    const customer = h.stripe.customers.get(session!.customerId)!;
    expect(customer.id).toMatch(/^cus_test/);
    expect(customer.metadata).toEqual({ org_id: 'org_personal_a' });
    // The customer is remembered before any event arrives.
    expect(
      await h.store('org_personal_a').subscription('org_personal_a'),
    ).toMatchObject({
      plan: 'free',
      status: 'none',
      stripeCustomerId: customer.id,
      updatedFromEventAt: 0,
    });
  });

  it('reuses the org customer on a second checkout', async () => {
    const h = harness();
    await h.post('/v1/billing/checkout', 'tok-admin-team', {
      plan: 'team',
      seats: 4,
    });
    await h.post('/v1/billing/checkout', 'tok-admin-team', {
      plan: 'team',
      seats: 4,
    });
    expect(h.stripe.customers.size).toBe(1);
    expect(h.stripe.sessions.size).toBe(2);
    const [s] = [...h.stripe.sessions.values()];
    expect(s!.lineItems[0]).toEqual({
      price: ENV.STRIPE_PRICE_TEAM,
      quantity: 4,
    });
  });

  it.each([
    ['tok-member-personal', { plan: 'pro' }],
    ['tok-member-team', { plan: 'team', seats: 2 }],
    ['tok-no-org', { plan: 'pro' }],
  ])('%s: 403 billing.forbidden', async (token, req) => {
    const h = harness();
    const res = await h.post('/v1/billing/checkout', token, req);
    expect(res!.status).toBe(403);
    expect((await body(res)).error?.code).toBe('billing.forbidden');
    expect(h.stripe.calls).toEqual([]);
  });

  it('no bearer: 401', async () => {
    const h = harness();
    const res = await h.post('/v1/billing/checkout', null, { plan: 'pro' });
    expect(res!.status).toBe(401);
  });

  it('Pro on a team org and Team on a personal org: 400', async () => {
    const h = harness();
    for (const [tok, req] of [
      ['tok-admin-team', { plan: 'pro' }],
      ['tok-admin-personal', { plan: 'team', seats: 1 }],
    ] as const) {
      const res = await h.post('/v1/billing/checkout', tok, req);
      expect(res!.status).toBe(400);
      expect((await body(res)).error?.code).toBe('billing.plan_not_allowed');
    }
    expect(h.stripe.calls).toEqual([]);
  });

  it.each([
    [{ plan: 'free' }],
    [{ plan: 'team', seats: 0 }],
    [{ plan: 'team', seats: 1.5 }],
    [{ plan: 'team', seats: '3' }],
    [{ plan: 'team', seats: 1001 }],
    [{ plan: 'pro', seats: 2 }],
  ])('bad body %j: 400', async (req) => {
    const h = harness();
    const res = await h.post('/v1/billing/checkout', 'tok-admin-team', req);
    expect(res!.status).toBe(400);
    expect((await body(res)).error?.code).toBe('cloud.bad_request');
  });

  it('already on the plan: 409, the portal changes it', async () => {
    const h = harness();
    await h.store('org_team').putSubscription({
      orgId: 'org_team',
      plan: 'team',
      status: 'active',
      seats: 3,
      stripeCustomerId: 'cus_test_1',
      stripeSubscriptionId: 'sub_test_1',
      periodStartMs: null,
      periodEndMs: null,
      updatedFromEventAt: 1,
    });
    const res = await h.post('/v1/billing/checkout', 'tok-admin-team', {
      plan: 'team',
      seats: 5,
    });
    expect(res!.status).toBe(409);
    expect((await body(res)).error?.code).toBe('billing.already_subscribed');
  });

  it('a canceled subscription may check out again, same customer', async () => {
    const h = harness();
    const c = await h.stripe.createCustomer({
      orgId: 'org_team',
      idempotencyKey: 'x',
    });
    await h.store('org_team').putSubscription({
      orgId: 'org_team',
      plan: 'free',
      status: 'canceled',
      seats: 1,
      stripeCustomerId: c.id,
      stripeSubscriptionId: 'sub_old',
      periodStartMs: null,
      periodEndMs: null,
      updatedFromEventAt: 1,
    });
    const res = await h.post('/v1/billing/checkout', 'tok-admin-team', {
      plan: 'team',
    });
    expect(res!.status).toBe(200);
    expect([...h.stripe.sessions.values()][0]?.customerId).toBe(c.id);
    expect(h.stripe.customers.size).toBe(1);
  });

  it('a Stripe failure is 502 billing.stripe', async () => {
    const h = harness();
    const { CloudError } = await import('../src/errors');
    h.stripe.failNext = new CloudError(502, 'billing.stripe', 'down');
    const res = await h.post('/v1/billing/checkout', 'tok-admin-personal', {
      plan: 'pro',
    });
    expect(res!.status).toBe(502);
  });
});

describe('POST /v1/billing/portal', () => {
  it('answers the portal URL for an org with a customer', async () => {
    const h = harness();
    await h.post('/v1/billing/checkout', 'tok-admin-personal', { plan: 'pro' });
    const res = await h.post('/v1/billing/portal', 'tok-admin-personal');
    expect(res!.status).toBe(200);
    expect((await body(res)).url).toMatch(
      /^https:\/\/billing\.stripe\.com\/p\/session\/bps_test_/,
    );
  });

  it('no customer: 404 billing.no_customer; a member: 403', async () => {
    const h = harness();
    const none = await h.post('/v1/billing/portal', 'tok-admin-team');
    expect(none!.status).toBe(404);
    expect((await body(none)).error?.code).toBe('billing.no_customer');
    const member = await h.post('/v1/billing/portal', 'tok-member-team');
    expect(member!.status).toBe(403);
  });
});

describe('billingRoute', () => {
  it('is null off its paths, 405 on GET', async () => {
    const h = harness();
    expect(
      await h.route(new Request('https://api.theodore.cloud/v1/plan')),
    ).toBeNull();
    const get = await h.route(
      new Request('https://api.theodore.cloud/v1/billing/checkout'),
    );
    expect(get!.status).toBe(405);
  });

  it('without config every billing route is 503 billing.unavailable', async () => {
    for (const missing of Object.keys(ENV)) {
      const h = harness({ ...ENV, [missing]: undefined });
      for (const path of [
        '/v1/billing/checkout',
        '/v1/billing/portal',
        '/v1/billing/webhook',
      ]) {
        const res = await h.post(path, 'tok-admin-team', { plan: 'team' });
        expect(res!.status).toBe(503);
        expect(res!.headers.get('x-theodore-error')).toBe(
          'billing.unavailable',
        );
      }
      expect(h.stripe.calls).toEqual([]);
    }
  });

  it('CORS paths are checkout and portal, never the webhook', () => {
    expect(BILLING_CORS_PATHS).toEqual([
      '/v1/billing/checkout',
      '/v1/billing/portal',
    ]);
  });
});
