import { describe, expect, it } from 'vitest';
import {
  LIMIT_REACHED,
  PLANS,
  PRICING_URL,
  type Machine,
  type Subscription,
} from '../src/plans/contract';
import {
  EntitlementsService,
  LEASE_TTL_MS,
  PAST_DUE_GRACE_MS,
  periodAt,
  planState,
} from '../src/plans/entitlements';
import { MemoryStore } from '../src/plans/memory-store';
import { Logger, type LogRecord } from '../src/telemetry/log';

const MIN = 60_000;
const DEC = Date.UTC(2026, 11, 1);
const NOV = Date.UTC(2026, 10, 1);
const JAN = Date.UTC(2027, 0, 1);
const MID_DEC = Date.UTC(2026, 11, 15);

class World {
  now = MID_DEC;
  store = new MemoryStore();
  logs: LogRecord[] = [];
  svc: EntitlementsService;
  constructor(enforce = true) {
    this.svc = new EntitlementsService(this.store, {
      enforce,
      now: () => this.now,
      log: new Logger({
        local: (r) => this.logs.push(r),
        remote: () => {},
      }),
    });
  }
  async subscribe(over: Partial<Subscription> = {}) {
    await this.store.putSubscription({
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
  }
  start(spaceId: string, machine: Machine = 'small', nowMs = this.now) {
    return this.svc.canStart({
      orgId: 'org_1',
      userId: 'user_1',
      spaceId,
      machine,
      nowMs,
    });
  }
  use(
    spaceId: string,
    startedMs: number,
    stoppedMs: number,
    o: { final?: boolean; machine?: Machine } = {},
  ) {
    return this.svc.usage({
      orgId: 'org_1',
      userId: 'user_1',
      spaceId,
      startedMs,
      stoppedMs,
      machine: o.machine ?? 'small',
      final: o.final ?? true,
    });
  }
  ent() {
    return this.svc.entitlements('org_1', this.now);
  }
}

const refusal = (r: Awaited<ReturnType<World['start']>>) =>
  r.ok ? null : r.limit;

describe('plan state', () => {
  it('is Free without a paying subscription', () => {
    expect(planState(null, 0).plan).toBe('free');
    for (const status of ['none', 'canceled'] as const) {
      const s = {
        plan: 'pro',
        status,
        seats: 1,
        periodEndMs: null,
      } as Subscription;
      expect(planState(s, 0).plan).toBe('free');
    }
  });

  it('keeps a past_due plan for 7 days past the period end', () => {
    const s = {
      plan: 'pro',
      status: 'past_due',
      seats: 1,
      periodStartMs: NOV,
      periodEndMs: DEC,
    } as Subscription;
    expect(planState(s, DEC + PAST_DUE_GRACE_MS).plan).toBe('pro');
    expect(planState(s, DEC + PAST_DUE_GRACE_MS + 1).plan).toBe('free');
  });

  it('pools Team minutes and parallel spaces over seats', () => {
    const s = { plan: 'team', status: 'trialing', seats: 3 } as Subscription;
    const st = planState(s, 0);
    expect(st.seats).toBe(3);
    expect(st.limits.cloudMinutesPerMonth).toBe(
      3 * PLANS.team.limits.cloudMinutesPerMonth,
    );
    expect(st.limits.parallelCloudSpaces).toBe(
      3 * PLANS.team.limits.parallelCloudSpaces,
    );
    // Pro never pools.
    expect(planState({ ...s, plan: 'pro' }, 0).seats).toBe(1);
  });

  it('uses the Stripe period of a paid plan, rolled by its length', () => {
    const s = { periodStartMs: 1_000, periodEndMs: 2_000 } as Subscription;
    expect(periodAt(s, 'pro', 1_500)).toEqual({ startMs: 1_000, endMs: 2_000 });
    expect(periodAt(s, 'pro', 2_500)).toEqual({ startMs: 2_000, endMs: 3_000 });
    expect(periodAt(s, 'pro', 500)).toEqual({ startMs: 0, endMs: 1_000 });
    expect(periodAt(s, 'free', MID_DEC)).toEqual({ startMs: DEC, endMs: JAN });
  });
});

describe('entitlements', () => {
  it('answers Free for an org without a subscription', async () => {
    const w = new World();
    const e = await w.ent();
    expect(e).toEqual({
      orgId: 'org_1',
      plan: 'free',
      status: 'none',
      seats: 1,
      limits: PLANS.free.limits,
      period: { startMs: DEC, endMs: JAN },
      usage: { cloudMinutes: 0, runningCloudSpaces: 0 },
      canManageBilling: false,
      upgradeUrl: PRICING_URL,
    });
  });

  it('counts usage and running spaces', async () => {
    const w = new World();
    await w.subscribe();
    expect((await w.start('a')).ok).toBe(true);
    await w.use('a', MID_DEC, MID_DEC + 10 * MIN + 1, { final: false });
    const e = await w.ent();
    expect(e.plan).toBe('pro');
    expect(e.usage).toEqual({ cloudMinutes: 11, runningCloudSpaces: 1 });
  });
});

describe('canStart', () => {
  it('refuses a machine the plan lacks', async () => {
    const w = new World();
    const r = await w.start('a', 'standard');
    expect(r).toEqual({
      ok: false,
      code: LIMIT_REACHED,
      limit: 'machine',
      message: expect.any(String),
      upgradeUrl: PRICING_URL,
    });
    await w.subscribe();
    expect((await w.start('a', 'standard')).ok).toBe(true);
    expect(refusal(await w.start('b', 'large'))).toBe('machine');
  });

  it('holds a slot per running space until the final record', async () => {
    const w = new World();
    expect(await w.start('a')).toEqual({
      ok: true,
      remainingMinutes: PLANS.free.limits.cloudMinutesPerMonth,
      overage: false,
    });
    expect(refusal(await w.start('b'))).toBe('parallel_cloud_spaces');
    // Asking again for the same space is fine (a retry).
    expect((await w.start('a')).ok).toBe(true);
    await w.use('a', MID_DEC, MID_DEC + MIN);
    expect((await w.start('b')).ok).toBe(true);
  });

  it('frees a slot with no usage for 15 minutes', async () => {
    const w = new World();
    await w.start('a');
    w.now += LEASE_TTL_MS - 1;
    expect(refusal(await w.start('b', 'small', w.now))).toBe(
      'parallel_cloud_spaces',
    );
    // An interim record keeps it alive.
    await w.use('a', MID_DEC, w.now, { final: false });
    w.now += LEASE_TTL_MS - 1;
    expect(refusal(await w.start('b', 'small', w.now))).toBe(
      'parallel_cloud_spaces',
    );
    w.now += 2;
    expect((await w.start('b', 'small', w.now)).ok).toBe(true);
  });

  it('pools Team parallel spaces over seats', async () => {
    const w = new World();
    await w.subscribe({ plan: 'team', seats: 2 });
    const n = PLANS.team.limits.parallelCloudSpaces * 2;
    for (let i = 0; i < n; i++) expect((await w.start(`s${i}`)).ok).toBe(true);
    expect(refusal(await w.start('over'))).toBe('parallel_cloud_spaces');
  });

  it('refuses Free past its minutes, bills Pro overage', async () => {
    const w = new World();
    const free = PLANS.free.limits.cloudMinutesPerMonth;
    await w.start('a');
    const u = await w.use('a', DEC, DEC + free * MIN);
    expect(u).toEqual({ remainingMinutes: 0, overageMinutes: 0, stop: true });
    expect(refusal(await w.start('b'))).toBe('cloud_hours');

    await w.subscribe();
    const pro = PLANS.pro.limits.cloudMinutesPerMonth;
    await w.use('c', DEC + MIN, DEC + MIN + pro * MIN, { final: false });
    expect(await w.start('d')).toEqual({
      ok: true,
      remainingMinutes: 0,
      overage: true,
    });
  });

  it('logs and allows when enforcement is off', async () => {
    const w = new World(false);
    await w.start('a');
    expect(await w.start('b', 'large')).toMatchObject({ ok: true });
    const would = w.logs.filter((l) => l.msg === 'plan would refuse');
    expect(would.map((l) => l.attrs['limit'])).toEqual(['machine']);
    const free = PLANS.free.limits.cloudMinutesPerMonth;
    const u = await w.use('a', DEC, DEC + (free + 5) * MIN);
    expect(u.stop).toBe(false);
  });
});

describe('usage', () => {
  it('is idempotent per (space, start) and ignores an older record', async () => {
    const w = new World();
    await w.subscribe();
    await w.use('a', MID_DEC, MID_DEC + 30 * MIN, { final: false });
    await w.use('a', MID_DEC, MID_DEC + 30 * MIN, { final: false });
    expect((await w.ent()).usage.cloudMinutes).toBe(30);
    await w.use('a', MID_DEC, MID_DEC + 45 * MIN);
    await w.use('a', MID_DEC, MID_DEC + 30 * MIN, { final: false });
    expect((await w.ent()).usage.cloudMinutes).toBe(45);
    // The late interim didn't take the slot back.
    expect((await w.ent()).usage.runningCloudSpaces).toBe(0);
  });

  it('weighs a large machine double', async () => {
    const w = new World();
    await w.subscribe({ plan: 'team' });
    const u = await w.use('a', MID_DEC, MID_DEC + 10 * MIN, {
      machine: 'large',
    });
    expect(u.remainingMinutes).toBe(
      PLANS.team.limits.cloudMinutesPerMonth - 20,
    );
  });

  it('starts a new month from zero and splits a run across it', async () => {
    const w = new World();
    w.now = DEC + 20 * MIN;
    await w.use('old', NOV + MIN, NOV + 61 * MIN);
    await w.use('a', DEC - 10 * MIN, DEC + 20 * MIN);
    expect((await w.ent()).usage.cloudMinutes).toBe(20);
    const parts = (await w.store.ledger()).filter((r) => r.spaceId === 'a');
    expect(parts.map((r) => [r.periodStartMs, r.minutes])).toEqual([
      [NOV, 10],
      [DEC, 20],
    ]);
    expect((await w.store.period(NOV))?.usedMinutes).toBe(70);
  });

  it('counts overage for Stripe once per period', async () => {
    const w = new World();
    await w.subscribe({ periodStartMs: DEC, periodEndMs: JAN });
    const pro = PLANS.pro.limits.cloudMinutesPerMonth;
    const u = await w.use('a', DEC, DEC + (pro + 7) * MIN);
    expect(u).toEqual({ remainingMinutes: 0, overageMinutes: 7, stop: false });
    const r = await w.store.unreportedOverage('org_1');
    expect(r.minutes).toBe(7);
    await w.store.markOverageReported('org_1', r.upToMs);
    await w.use('b', DEC + MIN, DEC + 4 * MIN);
    expect((await w.store.unreportedOverage('org_1')).minutes).toBe(3);
  });

  it('drops the plan after the past_due grace', async () => {
    const w = new World();
    await w.subscribe({
      status: 'past_due',
      periodStartMs: NOV,
      periodEndMs: DEC,
    });
    w.now = DEC + PAST_DUE_GRACE_MS - 1;
    expect((await w.ent()).plan).toBe('pro');
    w.now = DEC + PAST_DUE_GRACE_MS + 1;
    expect((await w.ent()).plan).toBe('free');
    expect(refusal(await w.start('a', 'standard', w.now))).toBe('machine');
  });
});
