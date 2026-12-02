import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Subscription } from '../src/plans/contract';
import { MemoryStore } from '../src/plans/memory-store';
import { SqliteStore } from '../src/plans/sqlite-store';
import {
  EVENT_KEEP_MS,
  type LedgerRow,
  type PlansStore,
} from '../src/plans/store';

const sqlite = () => {
  const db = new DatabaseSync(':memory:');
  return new SqliteStore({
    exec: (q, ...b) => db.prepare(q).all(...b),
  });
};

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  orgId: 'org_1',
  plan: 'pro',
  status: 'active',
  seats: 1,
  stripeCustomerId: 'cus_1',
  stripeSubscriptionId: 'sub_1',
  periodStartMs: 1_000,
  periodEndMs: 2_000,
  updatedFromEventAt: 10,
  ...over,
});

const row = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  spaceId: 'rs_1',
  startedMs: 0,
  periodStartMs: 0,
  segStartMs: 0,
  stoppedMs: 60_000,
  userId: 'user_1',
  machine: 'small',
  minutes: 1,
  weightedMinutes: 1,
  ...over,
});

describe.each([
  ['memory', () => new MemoryStore() as PlansStore],
  ['sqlite', () => sqlite() as PlansStore],
])('%s plans store', (_name, make) => {
  it('keeps the subscription, newer events only', async () => {
    const s = make();
    expect(await s.subscription('org_1')).toBeNull();
    await s.putSubscription(sub());
    expect(await s.subscription('org_1')).toEqual(sub());
    await s.putSubscription(sub({ plan: 'team', updatedFromEventAt: 9 }));
    await s.putSubscription(sub({ plan: 'team', updatedFromEventAt: 10 }));
    expect((await s.subscription('org_1'))?.plan).toBe('pro');
    await s.putSubscription(
      sub({
        plan: 'team',
        seats: 4,
        stripeCustomerId: null,
        updatedFromEventAt: 11,
      }),
    );
    expect(await s.subscription('org_1')).toEqual(
      sub({
        plan: 'team',
        seats: 4,
        stripeCustomerId: null,
        updatedFromEventAt: 11,
      }),
    );
  });

  it('sees a Stripe event once, forgets it after 30 days', async () => {
    const s = make();
    expect(await s.markEventSeen('evt_1', 0)).toBe(true);
    expect(await s.markEventSeen('evt_1', 1)).toBe(false);
    expect(await s.markEventSeen('evt_2', 2)).toBe(true);
    expect(await s.markEventSeen('evt_1', EVENT_KEEP_MS + 1)).toBe(true);
  });

  it('replaces a run and sums parts by where they start', async () => {
    const s = make();
    await s.replaceRun('rs_1', 0, [row({ weightedMinutes: 3 })]);
    await s.replaceRun('rs_1', 0, [
      row({ weightedMinutes: 5 }),
      row({ periodStartMs: 100, segStartMs: 100, weightedMinutes: 2 }),
    ]);
    await s.replaceRun('rs_2', 50, [
      row({
        spaceId: 'rs_2',
        startedMs: 50,
        segStartMs: 50,
        weightedMinutes: 7,
      }),
    ]);
    expect(await s.usedMinutes(0, 100)).toBe(12);
    expect(await s.usedMinutes(100, 200)).toBe(2);
    expect(await s.run('rs_1', 0)).toHaveLength(2);
    expect(await s.run('rs_1', 1)).toEqual([]);
    expect((await s.ledger()).map((r) => r.segStartMs)).toEqual([0, 50, 100]);
  });

  it('keeps leases and expires the idle ones', async () => {
    const s = make();
    const l = {
      spaceId: 'a',
      userId: 'u',
      machine: 'small' as const,
      grantedMs: 1,
    };
    await s.putLease({ ...l, lastSeenMs: 10 });
    await s.putLease({ ...l, spaceId: 'b', grantedMs: 2, lastSeenMs: 20 });
    await s.putLease({ ...l, lastSeenMs: 30 });
    await s.expireLeases(25);
    expect((await s.leases()).map((x) => x.spaceId)).toEqual(['a']);
    await s.deleteLease('a');
    expect(await s.leases()).toEqual([]);
  });

  it('reports overage once per read, only what it read', async () => {
    const s = make();
    const p = { startMs: 0, endMs: 100, includedMinutes: 10, overage: true };
    await s.putPeriod({ ...p, usedMinutes: 15 }, 1);
    await s.putPeriod(
      {
        startMs: 100,
        endMs: 200,
        includedMinutes: 10,
        usedMinutes: 30,
        overage: false,
      },
      2,
    );
    const first = await s.unreportedOverage('org_1');
    expect(first.minutes).toBe(5);
    // More usage after the read: not marked by the mark of the read.
    await s.putPeriod({ ...p, usedMinutes: 18 }, 3);
    await s.markOverageReported('org_1', first.upToMs);
    const second = await s.unreportedOverage('org_1');
    expect(second.minutes).toBe(3);
    expect(second.upToMs).toBeGreaterThan(first.upToMs);
    // A stale mark changes nothing.
    await s.markOverageReported('org_1', first.upToMs);
    expect((await s.unreportedOverage('org_1')).minutes).toBe(3);
    await s.markOverageReported('org_1', second.upToMs);
    expect(await s.unreportedOverage('org_1')).toEqual({
      minutes: 0,
      upToMs: second.upToMs,
    });
    // reportedMinutes survives a later putPeriod.
    await s.putPeriod({ ...p, usedMinutes: 18 }, 4);
    expect((await s.period(0))?.reportedMinutes).toBe(8);
    expect(await s.period(999)).toBeNull();
  });
});
