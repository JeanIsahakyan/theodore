// The contracts between plans, cloud spaces, team and automation, wired
// (docs/cloud-launch.md): each adapter over the real Plans DO.
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { plansEntitlements } from '../src/automation/ports';
import { FakeStripe } from '../src/billing/fake-stripe';
import { CloudError } from '../src/errors';
import { clearPlansCache, plansClient } from '../src/plans/client';
import { createPlans } from '../src/plans/cloud-adapter';
import type { Subscription } from '../src/plans/contract';
import { Plans } from '../src/plans/plans-do';
import { plansTeamPlans } from '../src/team/plans';
import { CAP_PATH } from '../src/team/route';
import { ENV as BILLING_ENV } from './billing-harness';
import { doState } from './workers-fakes';

const NOW = Date.UTC(2026, 11, 15);

function plansNs() {
  const objects = new Map<string, Plans>();
  const calls: string[] = [];
  const ns = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: (url: string, init?: RequestInit) => {
        let o = objects.get(id);
        if (!o) {
          o = new Plans(doState(new DatabaseSync(':memory:')), {});
          objects.set(id, o);
        }
        calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
        return o.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, calls };
}

/** An OrgTeam stand-in answering the cap path only. */
function teamNs(blocked: boolean) {
  const seen: string[] = [];
  const ns = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: async (req: Request) => {
        seen.push(`${id} ${new URL(req.url).pathname}`);
        return Response.json(
          blocked
            ? {
                ok: false,
                blocked: {
                  code: 'team.policy_blocked',
                  rule: 'cloud_hours',
                  message: 'your cap is 10 h',
                },
              }
            : { ok: true },
        );
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, seen };
}

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  orgId: 'org_1',
  plan: 'team',
  status: 'active',
  seats: 3,
  stripeCustomerId: 'cus_1',
  stripeSubscriptionId: 'sub_1',
  periodStartMs: null,
  periodEndMs: null,
  updatedFromEventAt: 1,
  ...over,
});

beforeEach(() => clearPlansCache());

describe('cloud spaces ─▶ plans ─▶ team cap', () => {
  const q = {
    user: 'u',
    org: 'org_1',
    machine: 'small' as const,
    running: 0,
    space: 'rs_1',
  };

  it('refuses over a member cap before the Plans DO takes a lease', async () => {
    const plans = plansNs();
    const team = teamNs(true);
    const p = createPlans(
      { PLANS: plans.ns, ORG_TEAM: team.ns, TEAM: '1' },
      () => NOW,
    );
    expect(await p.canStart(q)).toEqual({
      ok: false,
      code: 'team.policy_blocked',
      reason: 'policy',
    });
    expect(team.seen).toEqual([`org_1 ${CAP_PATH}`]);
    expect(plans.calls).not.toContain('POST /can-start');
  });

  it('goes on to the plan when the cap allows it', async () => {
    const plans = plansNs();
    const p = createPlans(
      { PLANS: plans.ns, ORG_TEAM: teamNs(false).ns, TEAM: '1' },
      () => NOW,
    );
    expect(await p.canStart(q)).toEqual({ ok: true });
  });

  it('runs no cap without the OrgTeam binding', async () => {
    const p = createPlans({ PLANS: plansNs().ns }, () => NOW);
    expect(await p.canStart(q)).toEqual({ ok: true });
  });
});

describe('team ─▶ plans', () => {
  it('reads team features and seats from the plan', async () => {
    const { ns } = plansNs();
    const t = plansTeamPlans(
      { PLANS: ns, PLANS_BILLING: '1' },
      { now: () => NOW },
    );
    expect(await t.team('org_1')).toMatchObject({ enabled: false });
    await plansClient({ PLANS: ns }, 'org_1').putSubscription(sub());
    clearPlansCache();
    expect(await t.team('org_1')).toEqual({
      enabled: true,
      seats: 3,
      upgradeUrl: 'https://theodore.cloud/pricing',
    });
    expect(await t.memberMinutes('org_1', 'u')).toBe(0);
  });

  it('turns team on for TEAM_ORGS (local dev) without a subscription', async () => {
    const t = plansTeamPlans(
      { TEAM_ORGS: '*', PLANS_BILLING: '1' },
      { now: () => NOW },
    );
    expect(await t.team('org_9')).toMatchObject({ enabled: true });
  });

  it('syncs seats to Stripe, and never throws when Stripe fails', async () => {
    const { ns } = plansNs();
    await plansClient({ PLANS: ns }, 'org_1').putSubscription(sub());
    const stripe = new FakeStripe();
    stripe.subscriptions.set('sub_1', {
      id: 'sub_1',
      object: 'subscription',
      customer: 'cus_1',
      status: 'active',
      items: {
        data: [{ id: 'si_1', quantity: 3, price: { id: 'price_test_team' } }],
      },
    });
    const errors: unknown[] = [];
    const t = plansTeamPlans(
      { PLANS: ns, ...BILLING_ENV },
      { now: () => NOW, stripe, onError: (e) => errors.push(e) },
    );
    await t.seatsChanged('org_1', 5);
    expect(stripe.subscriptions.get('sub_1')!.items.data[0]!.quantity).toBe(5);
    stripe.failNext = new CloudError(502, 'billing.stripe', 'down');
    await t.seatsChanged('org_1', 6);
    expect(errors).toHaveLength(1);
    // No billing config: nothing to sync.
    await plansTeamPlans({ PLANS: ns }).seatsChanged('org_1', 7);
  });
});

describe('automation ─▶ plans', () => {
  it('allows automation on Pro and Team, else names the upgrade', async () => {
    const { ns } = plansNs();
    const e = plansEntitlements({ PLANS: ns, PLANS_BILLING: '1' }, () => NOW);
    expect(await e.automation('org_1', 'u')).toEqual({
      allowed: false,
      upgrade_url: 'https://theodore.cloud/pricing',
    });
    await plansClient({ PLANS: ns }, 'org_1').putSubscription(
      sub({ plan: 'pro', seats: 1 }),
    );
    clearPlansCache();
    expect(await e.automation('org_1', 'u')).toEqual({ allowed: true });
    // No PLANS binding: Free, off.
    expect(
      (
        await plansEntitlements({ PLANS_BILLING: '1' }, () => NOW).automation(
          'org_2',
          'u',
        )
      ).allowed,
    ).toBe(false);
  });
});

describe('flags off', () => {
  it('runs no member cap with TEAM off', async () => {
    const team = teamNs(true);
    const p = createPlans(
      { PLANS: plansNs().ns, ORG_TEAM: team.ns },
      () => NOW,
    );
    expect(
      await p.canStart({
        user: 'u',
        org: 'org_1',
        machine: 'small',
        running: 0,
        space: 'rs_1',
      }),
    ).toEqual({ ok: true });
    expect(team.seen).toEqual([]);
  });

  it('sells nothing with PLANS_BILLING off: no Stripe, no plan says no', async () => {
    const { ns } = plansNs();
    await plansClient({ PLANS: ns }, 'org_1').putSubscription(sub());
    const stripe = new FakeStripe();
    const t = plansTeamPlans(
      { PLANS: ns, ...BILLING_ENV, PLANS_BILLING: '0' },
      { stripe },
    );
    await t.seatsChanged('org_1', 5);
    expect(stripe.calls).toEqual([]);
    expect((await t.team('org_9')).enabled).toBe(true);
    expect(
      await plansEntitlements({ PLANS: ns }, () => NOW).automation(
        'org_2',
        'u',
      ),
    ).toEqual({ allowed: true });
  });
});
