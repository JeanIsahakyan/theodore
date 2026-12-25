/**
 * `PlansStore` over the Plans Durable Object's SQLite (`ctx.storage.sql`;
 * node:sqlite in tests). Tables: store.ts. New tables or columns need no
 * version: `IF NOT EXISTS`; nothing here is ever reset (the subscription
 * comes back from Stripe, the ledger is what we bill on).
 */
import type { Sql, SqlValue } from '../fleet/store';
import type {
  Machine,
  PlanId,
  Subscription,
  SubscriptionStatus,
} from './contract';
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

export type { Sql, SqlValue };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS subscription (
    org_id TEXT PRIMARY KEY,
    plan TEXT NOT NULL,
    status TEXT NOT NULL,
    seats INTEGER NOT NULL,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    period_start_ms INTEGER,
    period_end_ms INTEGER,
    updated_from_event_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ledger (
    space_id TEXT NOT NULL,
    started_ms INTEGER NOT NULL,
    period_start_ms INTEGER NOT NULL,
    seg_start_ms INTEGER NOT NULL,
    stopped_ms INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    machine TEXT NOT NULL,
    minutes INTEGER NOT NULL,
    weighted_minutes INTEGER NOT NULL,
    PRIMARY KEY (space_id, started_ms, period_start_ms))`,
  `CREATE INDEX IF NOT EXISTS ledger_seg ON ledger (seg_start_ms)`,
  `CREATE TABLE IF NOT EXISTS periods (
    start_ms INTEGER PRIMARY KEY,
    end_ms INTEGER NOT NULL,
    included_minutes INTEGER NOT NULL,
    used_minutes INTEGER NOT NULL,
    overage INTEGER NOT NULL,
    reported_minutes INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS leases (
    space_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    machine TEXT NOT NULL,
    granted_ms INTEGER NOT NULL,
    last_seen_ms INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS stripe_events (
    event_id TEXT PRIMARY KEY,
    seen_ms INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL)`,
];

const num = (v: unknown) => Number(v);
const optNum = (v: unknown) =>
  v === null || v === undefined ? null : Number(v);
const optStr = (v: unknown) =>
  v === null || v === undefined ? null : String(v);

export class SqliteStore implements PlansStore {
  constructor(private sql: Sql) {
    for (const s of SCHEMA) sql.exec(s);
  }

  private meta(key: string): string | null {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key)[0];
    return row ? String(row['value']) : null;
  }

  private setMeta(key: string, value: string | null) {
    if (value === null) {
      this.sql.exec(`DELETE FROM meta WHERE key = ?`, key);
    } else {
      this.sql.exec(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        key,
        value,
      );
    }
  }

  async subscription(orgId: string): Promise<Subscription | null> {
    const r = this.sql.exec(
      `SELECT * FROM subscription WHERE org_id = ?`,
      orgId,
    )[0];
    if (!r) return null;
    return {
      orgId: String(r['org_id']),
      plan: String(r['plan']) as PlanId,
      status: String(r['status']) as SubscriptionStatus,
      seats: num(r['seats']),
      stripeCustomerId: optStr(r['stripe_customer_id']),
      stripeSubscriptionId: optStr(r['stripe_subscription_id']),
      periodStartMs: optNum(r['period_start_ms']),
      periodEndMs: optNum(r['period_end_ms']),
      updatedFromEventAt: num(r['updated_from_event_at']),
    };
  }

  async putSubscription(sub: Subscription) {
    if (!newer(sub, await this.subscription(sub.orgId))) return;
    this.sql.exec(
      `INSERT OR REPLACE INTO subscription (org_id, plan, status, seats,
         stripe_customer_id, stripe_subscription_id, period_start_ms,
         period_end_ms, updated_from_event_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sub.orgId,
      sub.plan,
      sub.status,
      sub.seats,
      sub.stripeCustomerId,
      sub.stripeSubscriptionId,
      sub.periodStartMs,
      sub.periodEndMs,
      sub.updatedFromEventAt,
    );
  }

  async markEventSeen(eventId: string, nowMs: number) {
    this.sql.exec(
      `DELETE FROM stripe_events WHERE seen_ms < ?`,
      nowMs - EVENT_KEEP_MS,
    );
    const seen = this.sql.exec(
      `SELECT 1 AS x FROM stripe_events WHERE event_id = ?`,
      eventId,
    );
    if (seen.length > 0) return false;
    this.sql.exec(
      `INSERT INTO stripe_events (event_id, seen_ms) VALUES (?, ?)`,
      eventId,
      nowMs,
    );
    return true;
  }

  private allPeriods(): PeriodRow[] {
    return this.sql
      .exec(`SELECT * FROM periods ORDER BY start_ms`)
      .map((r) => ({
        startMs: num(r['start_ms']),
        endMs: num(r['end_ms']),
        includedMinutes: num(r['included_minutes']),
        usedMinutes: num(r['used_minutes']),
        overage: num(r['overage']) === 1,
        reportedMinutes: num(r['reported_minutes']),
      }));
  }

  async unreportedOverage(_orgId: string) {
    const r = readOverage(this.allPeriods(), num(this.meta('cursor') ?? 0));
    this.setMeta('overage_mark', JSON.stringify(r.mark));
    return { minutes: r.minutes, upToMs: r.upToMs };
  }

  async markOverageReported(_orgId: string, upToMs: number) {
    const raw = this.meta('overage_mark');
    if (raw === null) return;
    const mark = JSON.parse(raw) as OverageMark;
    if (mark.upToMs !== upToMs) return;
    for (const [start, total] of Object.entries(mark.totals)) {
      this.sql.exec(
        `UPDATE periods SET reported_minutes = MAX(reported_minutes, ?)
         WHERE start_ms = ?`,
        total,
        Number(start),
      );
    }
    this.setMeta('overage_mark', null);
  }

  async replaceRun(
    spaceId: string,
    startedMs: number,
    rows: readonly LedgerRow[],
  ) {
    this.sql.exec(
      `DELETE FROM ledger WHERE space_id = ? AND started_ms = ?`,
      spaceId,
      startedMs,
    );
    for (const r of rows) {
      this.sql.exec(
        `INSERT INTO ledger (space_id, started_ms, period_start_ms,
           seg_start_ms, stopped_ms, user_id, machine, minutes,
           weighted_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.spaceId,
        r.startedMs,
        r.periodStartMs,
        r.segStartMs,
        r.stoppedMs,
        r.userId,
        r.machine,
        r.minutes,
        r.weightedMinutes,
      );
    }
  }

  async usedMinutes(fromMs: number, toMs: number) {
    const r = this.sql.exec(
      `SELECT COALESCE(SUM(weighted_minutes), 0) AS n FROM ledger
       WHERE seg_start_ms >= ? AND seg_start_ms < ?`,
      fromMs,
      toMs,
    )[0];
    return num(r?.['n'] ?? 0);
  }

  async run(spaceId: string, startedMs: number) {
    return this.rows(
      this.sql.exec(
        `SELECT * FROM ledger WHERE space_id = ? AND started_ms = ?
         ORDER BY seg_start_ms`,
        spaceId,
        startedMs,
      ),
    );
  }

  async ledger() {
    return this.rows(
      this.sql.exec(`SELECT * FROM ledger ORDER BY seg_start_ms`),
    );
  }

  private rows(rows: Record<string, unknown>[]): LedgerRow[] {
    return rows.map((r) => ({
      spaceId: String(r['space_id']),
      startedMs: num(r['started_ms']),
      periodStartMs: num(r['period_start_ms']),
      segStartMs: num(r['seg_start_ms']),
      stoppedMs: num(r['stopped_ms']),
      userId: String(r['user_id']),
      machine: String(r['machine']) as Machine,
      minutes: num(r['minutes']),
      weightedMinutes: num(r['weighted_minutes']),
    }));
  }

  async period(startMs: number) {
    return this.allPeriods().find((p) => p.startMs === startMs) ?? null;
  }

  async putPeriod(row: Omit<PeriodRow, 'reportedMinutes'>, nowMs: number) {
    this.sql.exec(
      `INSERT INTO periods (start_ms, end_ms, included_minutes, used_minutes,
         overage, reported_minutes)
       VALUES (?, ?, ?, ?, ?, 0)
       ON CONFLICT (start_ms) DO UPDATE SET end_ms = excluded.end_ms,
         included_minutes = excluded.included_minutes,
         used_minutes = excluded.used_minutes, overage = excluded.overage`,
      row.startMs,
      row.endMs,
      row.includedMinutes,
      row.usedMinutes,
      row.overage ? 1 : 0,
    );
    const cursor = num(this.meta('cursor') ?? 0);
    this.setMeta('cursor', String(Math.max(cursor + 1, nowMs)));
  }

  async leases(): Promise<LeaseRow[]> {
    return this.sql
      .exec(`SELECT * FROM leases ORDER BY granted_ms`)
      .map((r) => ({
        spaceId: String(r['space_id']),
        userId: String(r['user_id']),
        machine: String(r['machine']) as Machine,
        grantedMs: num(r['granted_ms']),
        lastSeenMs: num(r['last_seen_ms']),
      }));
  }

  async putLease(l: LeaseRow) {
    this.sql.exec(
      `INSERT OR REPLACE INTO leases (space_id, user_id, machine, granted_ms,
         last_seen_ms) VALUES (?, ?, ?, ?, ?)`,
      l.spaceId,
      l.userId,
      l.machine,
      l.grantedMs,
      l.lastSeenMs,
    );
  }

  async deleteLease(spaceId: string) {
    this.sql.exec(`DELETE FROM leases WHERE space_id = ?`, spaceId);
  }

  async expireLeases(beforeMs: number) {
    this.sql.exec(`DELETE FROM leases WHERE last_seen_ms < ?`, beforeMs);
  }
}
