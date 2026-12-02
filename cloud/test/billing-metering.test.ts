import { describe, expect, it } from 'vitest';
import { CloudError } from '../src/errors';
import { reportOverage, reportOverageForOrgs } from '../src/billing/metering';
import { syncSeats } from '../src/billing/seats';
import type { Subscription } from '../src/plans/contract';
import { ENV, NOW_MS, harness } from './billing-harness';

const cfg = {
  meterEvent: ENV.STRIPE_METER_EVENT,
  prices: {
    pro: ENV.STRIPE_PRICE_PRO,
    team: ENV.STRIPE_PRICE_TEAM,
    overage: ENV.STRIPE_PRICE_OVERAGE,
  },
};

const teamSub = (o: Partial<Subscription> = {}): Subscription => ({
  orgId: 'org_team',
  plan: 'team',
  status: 'active',
  seats: 3,
  stripeCustomerId: 'cus_test_1',
  stripeSubscriptionId: 'sub_test_1',
  periodStartMs: null,
  periodEndMs: null,
  updatedFromEventAt: 1,
  ...o,
});

describe('reportOverage', () => {
  it('sends minutes with an org:upTo identifier, then marks them', async () => {
    const h = harness();
    const store = h.store('org_team');
    await store.putSubscription(teamSub());
    store.overage.push(
      { atMs: NOW_MS - 1000, minutes: 30 },
      { atMs: NOW_MS, minutes: 15.4 },
    );
    const r = await reportOverage('org_team', cfg, { store, stripe: h.stripe });
    expect(r).toEqual({
      reported: true,
      minutes: 45,
      identifier: `org_team:${NOW_MS}`,
    });
    expect(h.stripe.meterEvents).toEqual([
      {
        eventName: 'theodore_cloud_minutes',
        customerId: 'cus_test_1',
        value: 45,
        identifier: `org_team:${NOW_MS}`,
        timestamp: Math.floor(NOW_MS / 1000),
      },
    ]);
    expect(store.reportedUpTo).toBe(NOW_MS);
    // Nothing new: nothing sent.
    expect(
      await reportOverage('org_team', cfg, { store, stripe: h.stripe }),
    ).toEqual({ reported: false, reason: 'nothing' });
  });

  it('a crash before marking resends the same identifier: billed once', async () => {
    const h = harness();
    const store = h.store('org_team');
    await store.putSubscription(teamSub());
    store.overage.push({ atMs: NOW_MS, minutes: 60 });
    const mark = store.markOverageReported.bind(store);
    store.markOverageReported = async () => {
      throw new Error('crash');
    };
    await expect(
      reportOverage('org_team', cfg, { store, stripe: h.stripe }),
    ).rejects.toThrow('crash');
    store.markOverageReported = mark;
    await reportOverage('org_team', cfg, { store, stripe: h.stripe });
    expect(
      h.stripe.calls.filter((c) => c.startsWith('createMeterEvent')),
    ).toEqual([
      `createMeterEvent org_team:${NOW_MS}`,
      `createMeterEvent org_team:${NOW_MS}`,
    ]);
    expect(h.stripe.meterEvents).toHaveLength(1);
  });

  it('under a minute or no customer: nothing sent, nothing marked', async () => {
    const h = harness();
    const store = h.store('org_team');
    store.overage.push({ atMs: NOW_MS, minutes: 0.4 });
    expect(
      await reportOverage('org_team', cfg, { store, stripe: h.stripe }),
    ).toEqual({ reported: false, reason: 'nothing' });
    store.overage.push({ atMs: NOW_MS + 1, minutes: 5 });
    expect(
      await reportOverage('org_team', cfg, { store, stripe: h.stripe }),
    ).toEqual({ reported: false, reason: 'no_customer' });
    expect(store.reportedUpTo).toBe(0);
    expect(h.stripe.meterEvents).toEqual([]);
  });

  it('reportOverageForOrgs goes on past a failure', async () => {
    const h = harness();
    for (const org of ['org_a', 'org_b']) {
      await h.store(org).putSubscription(teamSub({ orgId: org }));
      h.store(org).overage.push({ atMs: NOW_MS, minutes: 10 });
    }
    h.stripe.failNext = new CloudError(502, 'billing.stripe', 'down');
    const errors: string[] = [];
    const r = await reportOverageForOrgs(['org_a', 'org_b'], cfg, {
      store: h.store,
      stripe: h.stripe,
      onError: (org) => errors.push(org),
    });
    expect(r).toEqual({ reported: 1, failed: 1 });
    expect(errors).toEqual(['org_a']);
  });
});

describe('syncSeats', () => {
  async function withTeam(quantity: number) {
    const h = harness();
    h.stripe.subscriptions.set('sub_test_1', {
      id: 'sub_test_1',
      object: 'subscription',
      customer: 'cus_test_1',
      status: 'active',
      metadata: { org_id: 'org_team' },
      items: {
        data: [
          { id: 'si_over', price: { id: ENV.STRIPE_PRICE_OVERAGE } },
          { id: 'si_team', quantity, price: { id: ENV.STRIPE_PRICE_TEAM } },
        ],
      },
    });
    await h.store('org_team').putSubscription(teamSub({ seats: quantity }));
    return h;
  }

  it('sets the Team item quantity, idempotently keyed', async () => {
    const h = await withTeam(3);
    const deps = { store: h.store('org_team'), stripe: h.stripe };
    expect(await syncSeats('org_team', 5, cfg, deps)).toEqual({
      updated: true,
      from: 3,
      to: 5,
    });
    expect(
      h.stripe.subscriptions.get('sub_test_1')!.items.data[1]!.quantity,
    ).toBe(5);
    expect(await syncSeats('org_team', 5, cfg, deps)).toEqual({
      updated: false,
      reason: 'unchanged',
    });
    // Never below one seat.
    expect(await syncSeats('org_team', 0, cfg, deps)).toMatchObject({ to: 1 });
  });

  it('no Team subscription: nothing', async () => {
    const h = harness();
    expect(
      await syncSeats('org_team', 4, cfg, {
        store: h.store('org_team'),
        stripe: h.stripe,
      }),
    ).toEqual({ updated: false, reason: 'no_team_subscription' });
    await h
      .store('org_team')
      .putSubscription(teamSub({ status: 'canceled', plan: 'free' }));
    expect(
      await syncSeats('org_team', 4, cfg, {
        store: h.store('org_team'),
        stripe: h.stripe,
      }),
    ).toEqual({ updated: false, reason: 'no_team_subscription' });
    expect(h.stripe.calls).toEqual([]);
  });
});
