import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearPlansCache,
  freePlans,
  memoryPlans,
  plansClient,
} from '../src/plans/client';
import { PLANS, type Subscription } from '../src/plans/contract';
import { Plans, plansEnforced, type PlansEnv } from '../src/plans/plans-do';
import { createPlans } from '../src/plans/cloud-adapter';
import { FakeStripe } from '../src/billing/fake-stripe';
import { ENV as BILLING_ENV } from './billing-harness';
import { doState } from './workers-fakes';

const MID_DEC = Date.UTC(2026, 11, 15);
const MIN = 60_000;

/** One `Plans` object per org name, each over its own SQLite. */
function namespace(env: PlansEnv = {}) {
  const objects = new Map<string, Plans>();
  const calls: string[] = [];
  const ns = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: (url: string, init?: RequestInit) => {
        let o = objects.get(id);
        if (!o) {
          o = new Plans(doState(new DatabaseSync(':memory:')), env);
          objects.set(id, o);
        }
        calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
        return o.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, objects, calls };
}

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  orgId: 'org_1',
  plan: 'pro',
  status: 'active',
  seats: 1,
  stripeCustomerId: 'cus_1',
  stripeSubscriptionId: 'sub_1',
  periodStartMs: null,
  periodEndMs: null,
  updatedFromEventAt: 1,
  ...over,
});

beforeEach(() => clearPlansCache());

describe('Plans durable object', () => {
  const post = (o: Plans, path: string, body: unknown, method = 'POST') =>
    o.fetch(
      new Request(`https://plans${path}`, {
        method,
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );

  it('validates what comes in', async () => {
    const o = new Plans(doState(new DatabaseSync(':memory:')), {});
    const bad = async (r: Response) => {
      expect(r.status).toBe(400);
      return ((await r.json()) as { error: { code: string } }).error.code;
    };
    expect(await bad(await post(o, '/can-start', 'nope'))).toBe(
      'plan.bad_request',
    );
    expect(
      await bad(
        await post(o, '/can-start', {
          orgId: 'o',
          userId: 'u',
          spaceId: 's',
          machine: 'huge',
          nowMs: 1,
        }),
      ),
    ).toBe('plan.bad_request');
    expect(
      await bad(
        await post(o, '/usage', {
          orgId: 'o',
          userId: 'u',
          spaceId: 's',
          machine: 'small',
          startedMs: 10,
          stoppedMs: 5,
          final: true,
        }),
      ),
    ).toBe('plan.bad_request');
    expect(
      await bad(await post(o, '/subscription', { ...sub(), seats: 0 }, 'PUT')),
    ).toBe('plan.bad_request');
    expect((await post(o, '/nowhere', {})).status).toBe(404);
  });

  it('enforces canStart without PLANS_ENFORCE (cloud spaces are new)', async () => {
    const o = new Plans(doState(new DatabaseSync(':memory:')), {});
    const r = await post(o, '/can-start', {
      orgId: 'o',
      userId: 'u',
      spaceId: 's',
      machine: 'large',
      nowMs: MID_DEC,
    });
    expect(await r.json()).toMatchObject({ ok: false, limit: 'machine' });
  });

  it('reads PLANS_ENFORCE', () => {
    expect(plansEnforced({ PLANS_ENFORCE: 'on' })).toBe(true);
    expect(plansEnforced({ PLANS_ENFORCE: ' ON ' })).toBe(true);
    expect(plansEnforced({ PLANS_ENFORCE: 'off' })).toBe(false);
    expect(plansEnforced({})).toBe(false);
  });
});

describe('plansClient over the DO', () => {
  it('runs the whole API through the object', async () => {
    const { ns } = namespace();
    const c = plansClient({ PLANS: ns }, 'org_1', { cacheMs: 0 });
    expect((await c.entitlements('org_1', MID_DEC)).plan).toBe('free');
    expect(await c.subscription('org_1')).toBeNull();
    await c.putSubscription(sub());
    expect(await c.subscription('org_1')).toEqual(sub());
    expect(
      await c.canStart({
        orgId: 'org_1',
        userId: 'u',
        spaceId: 's1',
        machine: 'large',
        nowMs: MID_DEC,
      }),
    ).toMatchObject({ ok: false, limit: 'machine' });
    expect(
      await c.canStart({
        orgId: 'org_1',
        userId: 'u',
        spaceId: 's1',
        machine: 'standard',
        nowMs: MID_DEC,
      }),
    ).toMatchObject({ ok: true });
    const now = Date.now();
    const u = await c.usage({
      orgId: 'org_1',
      userId: 'u',
      spaceId: 's1',
      startedMs: now - 10 * MIN,
      stoppedMs: now,
      machine: 'standard',
      final: true,
    });
    expect(u).toEqual({
      remainingMinutes: PLANS.pro.limits.cloudMinutesPerMonth - 10,
      overageMinutes: 0,
      stop: false,
    });
    expect(await c.markEventSeen('evt_1', now)).toBe(true);
    expect(await c.markEventSeen('evt_1', now)).toBe(false);
    const o = await c.unreportedOverage('org_1');
    expect(o.minutes).toBe(0);
    await c.markOverageReported('org_1', o.upToMs);
  });

  it('keeps each org in its own object', async () => {
    const { ns, objects } = namespace();
    await plansClient({ PLANS: ns }, 'org_1').putSubscription(sub());
    const two = plansClient({ PLANS: ns }, 'org_2', { cacheMs: 0 });
    expect((await two.entitlements('org_2', MID_DEC)).plan).toBe('free');
    expect([...objects.keys()]).toEqual(['org_1', 'org_2']);
    await expect(two.entitlements('org_1', MID_DEC)).rejects.toThrow(
      /another org/,
    );
  });

  it('caches entitlements for 60 s, dropped on a change', async () => {
    const { ns, calls } = namespace();
    const c = plansClient({ PLANS: ns }, 'org_1');
    await c.entitlements('org_1', MID_DEC);
    await c.entitlements('org_1', MID_DEC + 59_000);
    expect(calls.filter((x) => x === 'POST /entitlements')).toHaveLength(1);
    await c.entitlements('org_1', MID_DEC + 60_000);
    expect(calls.filter((x) => x === 'POST /entitlements')).toHaveLength(2);
    await c.putSubscription(sub());
    expect((await c.entitlements('org_1', MID_DEC + 60_001)).plan).toBe('pro');
  });

  it('turns an object error into a CloudError', async () => {
    const { ns } = namespace();
    const c = plansClient({ PLANS: ns }, 'org_1');
    await expect(
      c.putSubscription({ ...sub(), plan: 'gold' as 'pro' }),
    ).rejects.toMatchObject({ status: 400, code: 'plan.bad_request' });
  });

  it('answers Free and allows everything without a binding', async () => {
    const c = plansClient({}, 'org_1');
    const e = await c.entitlements('org_1', MID_DEC);
    expect(e.plan).toBe('free');
    expect(e.usage.cloudMinutes).toBe(0);
    expect(
      (
        await c.canStart({
          orgId: 'org_1',
          userId: 'u',
          spaceId: 's',
          machine: 'large',
          nowMs: MID_DEC,
        })
      ).ok,
    ).toBe(true);
    expect(await freePlans().markEventSeen('e', 0)).toBe(true);
  });
});

describe('memoryPlans', () => {
  it('serves several orgs in process', async () => {
    const now = MID_DEC;
    const m = memoryPlans({ now: () => now });
    await m.putSubscription(sub({ orgId: 'org_t', plan: 'team', seats: 2 }));
    const t = await m.entitlements('org_t', now);
    expect(t.limits.parallelCloudSpaces).toBe(
      2 * PLANS.team.limits.parallelCloudSpaces,
    );
    expect((await m.entitlements('org_f', now)).plan).toBe('free');
    const start = (orgId: string, spaceId: string) =>
      m.canStart({ orgId, userId: 'u', spaceId, machine: 'small', nowMs: now });
    expect((await start('org_f', 'a')).ok).toBe(true);
    expect(await start('org_f', 'b')).toMatchObject({
      ok: false,
      limit: 'parallel_cloud_spaces',
    });
    expect((await m.store('org_f').leases()).length).toBe(1);
    expect(await m.markEventSeen('evt', now)).toBe(true);
    expect(await m.markEventSeen('evt', now)).toBe(false);
  });
});

describe('Plans overage alarm', () => {
  it('reports overage minutes to the Stripe meter once', async () => {
    const db = new DatabaseSync(':memory:');
    let alarmAt: number | null = null;
    const state = doState(db);
    state.storage.getAlarm = async () => alarmAt;
    state.storage.setAlarm = async (t: number | Date) => {
      alarmAt = Number(t);
    };
    const stripe = new FakeStripe();
    const o = new Plans(state, BILLING_ENV, stripe);
    const send = (path: string, body: unknown, method = 'POST') =>
      o.fetch(
        new Request(`https://plans${path}`, {
          method,
          body: JSON.stringify(body),
        }),
      );
    await send('/subscription', sub(), 'PUT');
    const started = MID_DEC - 41 * 60 * MIN;
    const r = await send('/usage', {
      orgId: 'org_1',
      userId: 'u',
      spaceId: 's',
      machine: 'small',
      startedMs: started,
      stoppedMs: MID_DEC,
      final: true,
    });
    const usage = (await r.json()) as { overageMinutes: number };
    expect(usage.overageMinutes).toBeGreaterThan(0);
    expect(alarmAt).not.toBeNull();
    await o.alarm();
    await o.alarm();
    expect(stripe.meterEvents).toHaveLength(1);
    expect(stripe.meterEvents[0]).toMatchObject({
      customerId: 'cus_1',
      value: usage.overageMinutes,
    });
  });

  it('schedules nothing without billing configured', async () => {
    let set = false;
    const state = doState(new DatabaseSync(':memory:'));
    state.storage.setAlarm = async () => {
      set = true;
    };
    const o = new Plans(state, {});
    await o.fetch(
      new Request('https://plans/subscription', {
        method: 'PUT',
        body: JSON.stringify(sub()),
      }),
    );
    await o.fetch(
      new Request('https://plans/usage', {
        method: 'POST',
        body: JSON.stringify({
          orgId: 'org_1',
          userId: 'u',
          spaceId: 's',
          machine: 'small',
          startedMs: MID_DEC - 41 * 60 * MIN,
          stoppedMs: MID_DEC,
          final: true,
        }),
      }),
    );
    expect(set).toBe(false);
  });
});

describe('memberMinutes', () => {
  it('sums one member’s weighted minutes in the current period', async () => {
    const { ns } = namespace();
    const c = plansClient({ PLANS: ns }, 'org_1', { cacheMs: 0 });
    await c.putSubscription(sub({ plan: 'team', seats: 2 }));
    const run = (userId: string, spaceId: string, machine: 'small' | 'large') =>
      c.usage({
        orgId: 'org_1',
        userId,
        spaceId,
        machine,
        startedMs: MID_DEC - 30 * MIN,
        stoppedMs: MID_DEC,
        final: true,
      });
    await run('u1', 's1', 'small');
    await run('u1', 's2', 'large');
    await run('u2', 's3', 'small');
    expect(await c.memberMinutes('org_1', 'u1', MID_DEC)).toBe(90);
    expect(await c.memberMinutes('org_1', 'u2', MID_DEC)).toBe(30);
    expect(await c.memberMinutes('org_1', 'nobody', MID_DEC)).toBe(0);
    const mem = memoryPlans();
    expect(await mem.memberMinutes('org_x', 'u1', MID_DEC)).toBe(0);
    expect(await freePlans().memberMinutes('org_x', 'u1', MID_DEC)).toBe(0);
  });
});

describe('createPlans (the cloud-spaces CloudPlans)', () => {
  const make = () => {
    const { ns } = namespace();
    return createPlans({ PLANS: ns }, () => MID_DEC);
  };

  it('refuses a machine the plan lacks and a second Free space', async () => {
    const p = make();
    const q = { user: 'u', org: 'org_1', running: 0 };
    expect(await p.canStart({ ...q, machine: 'large', space: 'rs_1' })).toEqual(
      { ok: false, code: 'fleet.quota_exceeded', reason: 'machine' },
    );
    expect(await p.canStart({ ...q, machine: 'small', space: 'rs_1' })).toEqual(
      { ok: true },
    );
    // Same space again (a wake): its own lease, still ok.
    expect(await p.canStart({ ...q, machine: 'small', space: 'rs_1' })).toEqual(
      { ok: true },
    );
    expect(await p.canStart({ ...q, machine: 'small', space: 'rs_2' })).toEqual(
      { ok: false, code: 'fleet.quota_exceeded', reason: 'parallel' },
    );
    // Without a space id: the caller's own count decides parallel.
    expect(await p.canStart({ ...q, machine: 'small', running: 1 })).toEqual({
      ok: false,
      code: 'fleet.quota_exceeded',
      reason: 'parallel',
    });
  });

  it('meters segments, stops Free past its hours, frees the slot on final', async () => {
    const p = make();
    const seg = (startedMin: number, final = false) =>
      p.usage({
        user: 'u',
        org: 'org_1',
        space: 'rs_1',
        machine: 'small',
        started_ms: MID_DEC - startedMin * MIN,
        stopped_ms: MID_DEC - (startedMin - 60) * MIN,
        final,
      });
    await p.canStart({
      user: 'u',
      org: 'org_1',
      machine: 'small',
      running: 0,
      space: 'rs_1',
    });
    expect(await seg(300)).toEqual({ continue: true });
    expect(await seg(240)).toEqual({ continue: true });
    expect(await seg(180, true)).toEqual({ continue: false });
    const offer = await p.offer({ user: 'u', org: 'org_1', running: 0 });
    expect(offer).toMatchObject({
      plan: 'free',
      minutes_used: 180,
      minutes_included: PLANS.free.limits.cloudMinutesPerMonth,
      parallel_limit: 1,
      machines: ['small'],
      default_machine: 'small',
    });
    expect(
      await p.canStart({
        user: 'u',
        org: 'org_1',
        machine: 'small',
        running: 0,
        space: 'rs_2',
      }),
    ).toEqual({ ok: false, code: 'fleet.quota_exceeded', reason: 'hours' });
  });
});
