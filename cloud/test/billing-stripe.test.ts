import { describe, expect, it } from 'vitest';
import { StripeClient, formEncode } from '../src/billing/stripe';

function recorder(status = 200, answer: unknown = { id: 'x', url: 'u' }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe('formEncode', () => {
  it('nests objects and arrays like Stripe', () => {
    const s = formEncode({
      mode: 'subscription',
      line_items: [{ price: 'p1', quantity: 2 }, { price: 'p2' }],
      metadata: { org_id: 'org_1' },
      skip: undefined,
    });
    expect(decodeURIComponent(s).split('&')).toEqual([
      'mode=subscription',
      'line_items[0][price]=p1',
      'line_items[0][quantity]=2',
      'line_items[1][price]=p2',
      'metadata[org_id]=org_1',
    ]);
  });
});

describe('StripeClient', () => {
  it('posts a Checkout session form with an idempotency key', async () => {
    const r = recorder();
    const c = new StripeClient('sk_test_x', r.fetcher);
    await c.createCheckoutSession({
      orgId: 'org_1',
      customerId: 'cus_1',
      lineItems: [
        { price: 'price_team', quantity: 3 },
        { price: 'price_over' },
      ],
      successUrl: 'https://s',
      cancelUrl: 'https://c',
      idempotencyKey: 'idem-1',
    });
    const [call] = r.calls;
    expect(call!.url).toBe('https://api.stripe.com/v1/checkout/sessions');
    const h = call!.init.headers as Record<string, string>;
    expect(h.authorization).toBe('Bearer sk_test_x');
    expect(h['idempotency-key']).toBe('idem-1');
    expect(h['content-type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(call!.init.body as string);
    expect(form.get('mode')).toBe('subscription');
    expect(form.get('customer')).toBe('cus_1');
    expect(form.get('line_items[0][quantity]')).toBe('3');
    expect(form.has('line_items[1][quantity]')).toBe(false);
    expect(form.get('metadata[org_id]')).toBe('org_1');
    expect(form.get('subscription_data[metadata][org_id]')).toBe('org_1');
    expect(form.get('client_reference_id')).toBe('org_1');
  });

  it('meter events: event_name, payload, identifier as the key', async () => {
    const r = recorder();
    const c = new StripeClient('sk_test_x', r.fetcher);
    await c.createMeterEvent({
      eventName: 'cloud_minutes',
      customerId: 'cus_1',
      value: 42,
      identifier: 'org_1:1000',
      timestamp: 1,
    });
    const [call] = r.calls;
    expect(call!.url).toBe('https://api.stripe.com/v1/billing/meter_events');
    expect(
      (call!.init.headers as Record<string, string>)['idempotency-key'],
    ).toBe('org_1:1000');
    const form = new URLSearchParams(call!.init.body as string);
    expect(Object.fromEntries(form)).toEqual({
      event_name: 'cloud_minutes',
      identifier: 'org_1:1000',
      timestamp: '1',
      'payload[stripe_customer_id]': 'cus_1',
      'payload[value]': '42',
    });
  });

  it('a GET has no body and no idempotency key', async () => {
    const r = recorder(200, { id: 'sub_1' });
    await new StripeClient('sk', r.fetcher).retrieveSubscription('sub_1');
    expect(r.calls[0]!.url).toBe(
      'https://api.stripe.com/v1/subscriptions/sub_1',
    );
    expect(r.calls[0]!.init.body).toBeUndefined();
    expect(
      (r.calls[0]!.init.headers as Record<string, string>)['idempotency-key'],
    ).toBeUndefined();
  });

  it('seat updates send the item and prorate', async () => {
    const r = recorder(200, { id: 'sub_1' });
    await new StripeClient('sk', r.fetcher).updateSubscriptionQuantity({
      subscriptionId: 'sub_1',
      itemId: 'si_1',
      quantity: 4,
      idempotencyKey: 'k',
    });
    const form = new URLSearchParams(r.calls[0]!.init.body as string);
    expect(form.get('items[0][id]')).toBe('si_1');
    expect(form.get('items[0][quantity]')).toBe('4');
    expect(form.get('proration_behavior')).toBe('create_prorations');
  });

  it("an error is 502 billing.stripe with Stripe's message", async () => {
    const r = recorder(400, { error: { message: 'No such price' } });
    await expect(
      new StripeClient('sk', r.fetcher).retrieveSubscription('x'),
    ).rejects.toMatchObject({
      status: 502,
      code: 'billing.stripe',
      message: 'No such price',
    });
    const down = (async () => {
      throw new Error('net');
    }) as unknown as typeof fetch;
    await expect(
      new StripeClient('sk', down).retrieveSubscription('x'),
    ).rejects.toMatchObject({ code: 'billing.stripe' });
  });
});
