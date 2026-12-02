/**
 * What the Plans Durable Object keeps (one store per org): the billing side
 * every slice shares (`BillingStore`, contract.ts) plus the metering rows.
 *
 * ```text
 * subscription  org_id ─ plan, status, seats, Stripe ids and period, the
 *               last Stripe event `created` applied
 * ledger        (space_id, started_ms, period_start_ms) ─ one run of a cloud
 *               space, split at period boundaries: user, machine, segment
 *               start, stopped, minutes, weighted minutes
 * periods       period_start_ms ─ end, included and used minutes, overage
 *               allowed, overage minutes already sent to Stripe's meter
 * leases        space_id ─ a running slot canStart reserved: user, machine,
 *               granted, last seen (usage refreshes it; 20 min idle: gone)
 * stripe_events event_id ─ seen at (webhook idempotency, kept 30 days)
 * overage_mark  the last `unreportedOverage` answer, so
 *               `markOverageReported(upToMs)` marks exactly what was read
 * ```
 *
 * Implementations: `SqliteStore` (the DO's SQLite) and `MemoryStore`
 * (tests, `memoryPlans()`); both pass `test/plans-store.test.ts`. A
 * PlanetScale store can replace them behind the same interface.
 */
import type { BillingStore, Machine, Subscription } from './contract';

/** One run's part inside one billing period. */
export interface LedgerRow {
  spaceId: string;
  /** The run's start: with `spaceId`, what a usage record upserts. */
  startedMs: number;
  /** The period this part belongs to (a run spanning a boundary splits). */
  periodStartMs: number;
  /** Where this part starts: `startedMs` or a period boundary. */
  segStartMs: number;
  /** Where this part ends (the record's `stoppedMs` or the boundary). */
  stoppedMs: number;
  userId: string;
  machine: Machine;
  /** Wall-clock minutes, rounded up. */
  minutes: number;
  /** `minutes × MACHINE_WEIGHT[machine]`: what counts against the plan. */
  weightedMinutes: number;
}

export interface PeriodRow {
  startMs: number;
  endMs: number;
  includedMinutes: number;
  usedMinutes: number;
  /** The plan bills past the included minutes. */
  overage: boolean;
  /** Overage minutes already sent to Stripe's meter. */
  reportedMinutes: number;
}

export interface LeaseRow {
  spaceId: string;
  userId: string;
  machine: Machine;
  grantedMs: number;
  lastSeenMs: number;
}

/** Stripe event ids are kept this long (Stripe retries for 3 days). */
export const EVENT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export interface PlansStore extends BillingStore {
  /** Replaces every part of the run `(spaceId, startedMs)` with `rows`. */
  replaceRun(
    spaceId: string,
    startedMs: number,
    rows: readonly LedgerRow[],
  ): Promise<void>;
  /** The parts of the run `(spaceId, startedMs)`, empty when none. */
  run(spaceId: string, startedMs: number): Promise<LedgerRow[]>;
  /** Weighted minutes of the parts starting in `[fromMs, toMs)`. */
  usedMinutes(fromMs: number, toMs: number): Promise<number>;
  /** Every ledger part (tests, reporting). */
  ledger(): Promise<LedgerRow[]>;

  period(startMs: number): Promise<PeriodRow | null>;
  /**
   * Upserts a period; `reportedMinutes` of an existing one stays. A change
   * moves the overage cursor (`upToMs`) to `nowMs`, or one past the last.
   */
  putPeriod(
    row: Omit<PeriodRow, 'reportedMinutes'>,
    nowMs: number,
  ): Promise<void>;

  leases(): Promise<LeaseRow[]>;
  putLease(lease: LeaseRow): Promise<void>;
  deleteLease(spaceId: string): Promise<void>;
  /** Drops the leases last seen before `ms`. */
  expireLeases(beforeMs: number): Promise<void>;
}

/** What `unreportedOverage` read, per period, keyed by `upToMs`. */
export interface OverageMark {
  upToMs: number;
  /** period start ─▶ overage minutes in it at that read */
  totals: Record<string, number>;
}

/** A period's overage: minutes past the included ones, when billed. */
export const periodOverage = (p: PeriodRow) =>
  p.overage ? Math.max(0, p.usedMinutes - p.includedMinutes) : 0;

/**
 * The shared half of `unreportedOverage`: what every period owes past what
 * was sent, and the mark to remember. `upToMs` is the latest period update
 * (monotonic per org), so the same unchanged state reads the same mark.
 */
export function readOverage(
  periods: readonly PeriodRow[],
  lastChangeMs: number,
): { minutes: number; upToMs: number; mark: OverageMark } {
  let minutes = 0;
  const totals: Record<string, number> = {};
  for (const p of periods) {
    const owed = periodOverage(p);
    if (owed > p.reportedMinutes) {
      minutes += owed - p.reportedMinutes;
      totals[String(p.startMs)] = owed;
    }
  }
  return {
    minutes,
    upToMs: lastChangeMs,
    mark: { upToMs: lastChangeMs, totals },
  };
}

/** `putSubscription`'s rule: only a newer Stripe event replaces the row. */
export const newer = (sub: Subscription, stored: Subscription | null) =>
  stored === null || sub.updatedFromEventAt > stored.updatedFromEventAt;
