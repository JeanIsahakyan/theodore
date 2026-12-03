/**
 * `PlansStore` in memory, one per org: tests and `memoryPlans()` (other
 * slices' tests). Same behavior as `SqliteStore` (`test/plans-store.test.ts`
 * runs one suite over both).
 */
import type { Subscription } from './contract';
import {
  EVENT_KEEP_MS,
  newer,
  readOverage,
  type LeaseRow,
  type LedgerRow,
  type OverageMark,
  type PeriodRow,
  type PlansStore,
} from './store';

const runKey = (spaceId: string, startedMs: number) =>
  JSON.stringify([spaceId, startedMs]);

export class MemoryStore implements PlansStore {
  private subs = new Map<string, Subscription>();
  private events = new Map<string, number>();
  /** run key ─▶ its parts */
  private runs = new Map<string, LedgerRow[]>();
  private periods = new Map<number, PeriodRow>();
  private leaseRows = new Map<string, LeaseRow>();
  private cursor = 0;
  private mark: OverageMark | null = null;

  async subscription(orgId: string) {
    const s = this.subs.get(orgId);
    return s ? { ...s } : null;
  }

  async putSubscription(sub: Subscription) {
    if (newer(sub, this.subs.get(sub.orgId) ?? null)) {
      this.subs.set(sub.orgId, { ...sub });
    }
  }

  async markEventSeen(eventId: string, nowMs: number) {
    for (const [id, at] of this.events) {
      if (at < nowMs - EVENT_KEEP_MS) this.events.delete(id);
    }
    if (this.events.has(eventId)) return false;
    this.events.set(eventId, nowMs);
    return true;
  }

  async unreportedOverage(_orgId: string) {
    const r = readOverage([...this.periods.values()], this.cursor);
    this.mark = r.mark;
    return { minutes: r.minutes, upToMs: r.upToMs };
  }

  async markOverageReported(_orgId: string, upToMs: number) {
    if (this.mark?.upToMs !== upToMs) return;
    for (const [start, total] of Object.entries(this.mark.totals)) {
      const p = this.periods.get(Number(start));
      if (p) p.reportedMinutes = Math.max(p.reportedMinutes, total);
    }
    this.mark = null;
  }

  async replaceRun(
    spaceId: string,
    startedMs: number,
    rows: readonly LedgerRow[],
  ) {
    this.runs.set(
      runKey(spaceId, startedMs),
      rows.map((r) => ({ ...r })),
    );
  }

  async run(spaceId: string, startedMs: number) {
    return (this.runs.get(runKey(spaceId, startedMs)) ?? []).map((r) => ({
      ...r,
    }));
  }

  async usedMinutes(fromMs: number, toMs: number) {
    let n = 0;
    for (const rows of this.runs.values()) {
      for (const r of rows) {
        if (r.segStartMs >= fromMs && r.segStartMs < toMs) {
          n += r.weightedMinutes;
        }
      }
    }
    return n;
  }

  async ledger() {
    return [...this.runs.values()]
      .flat()
      .map((r) => ({ ...r }))
      .sort((a, b) => a.segStartMs - b.segStartMs);
  }

  async period(startMs: number) {
    const p = this.periods.get(startMs);
    return p ? { ...p } : null;
  }

  async putPeriod(row: Omit<PeriodRow, 'reportedMinutes'>, nowMs: number) {
    const old = this.periods.get(row.startMs);
    this.periods.set(row.startMs, {
      ...row,
      reportedMinutes: old?.reportedMinutes ?? 0,
    });
    this.cursor = Math.max(this.cursor + 1, nowMs);
  }

  async leases() {
    return [...this.leaseRows.values()]
      .map((l) => ({ ...l }))
      .sort((a, b) => a.grantedMs - b.grantedMs);
  }

  async putLease(lease: LeaseRow) {
    this.leaseRows.set(lease.spaceId, { ...lease });
  }

  async deleteLease(spaceId: string) {
    this.leaseRows.delete(spaceId);
  }

  async expireLeases(beforeMs: number) {
    for (const [id, l] of this.leaseRows) {
      if (l.lastSeenMs < beforeMs) this.leaseRows.delete(id);
    }
  }
}
