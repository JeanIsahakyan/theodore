/**
 * Rows the hub writes, per op per hour (docs/cloud.md "Write budget").
 * Durable Objects bill (and on the free plan cap, 100k a day) the rows a
 * statement writes, each index entry it touches counted too; a storm of
 * them took the fleet down once (500 "Exceeded allowed rows written").
 *
 * ```text
 * Hub.run(op) ─▶ Sql.written() before/after ─▶ meter.add(op, rows)
 *   hour rolls over ─▶ info `fleet rows written` {hour, rows, ops, top_op}
 *   an hour past WRITE_WARN_PER_HOUR ─▶ warn `fleet rows written high` (once)
 * ```
 *
 * In memory only: a counter that wrote its own rows would be the problem
 * it watches. An eviction loses the hour so far; the analytics keep the
 * exact count.
 */
import type { Logger } from '../telemetry/log';

/**
 * An hour's rows past this warns: 24 of them are ~72k a day, most of the
 * free plan's 100k.
 */
export const WRITE_WARN_PER_HOUR = 3_000;

const HOUR_MS = 3_600_000;

export class WriteMeter {
  private hour: number | null = null;
  private rows = 0;
  private byOp = new Map<string, number>();
  private warned = false;

  constructor(
    private readonly now: () => number,
    private readonly log: Logger,
  ) {}

  /** `rows` written by `op` (a client message type, `alarm`, `open`, …). */
  add(op: string, rows: number): void {
    const hour = Math.floor(this.now() / HOUR_MS);
    if (this.hour !== hour) {
      this.flush();
      this.hour = hour;
    }
    if (rows <= 0) return;
    this.rows += rows;
    this.byOp.set(op, (this.byOp.get(op) ?? 0) + rows);
    if (!this.warned && this.rows > WRITE_WARN_PER_HOUR) {
      this.warned = true;
      this.log.warn('fleet rows written high', this.attrs());
    }
  }

  /** The hour so far, per op (tests and the hourly line). */
  snapshot(): { rows: number; ops: Record<string, number> } {
    return { rows: this.rows, ops: Object.fromEntries(this.byOp) };
  }

  /** Logs the hour so far (if it wrote anything) and starts over. */
  flush(): void {
    if (this.hour !== null && this.rows > 0) {
      this.log.info('fleet rows written', this.attrs());
    }
    this.rows = 0;
    this.byOp.clear();
    this.warned = false;
  }

  private attrs(): Record<string, unknown> {
    const ops = [...this.byOp].sort((a, b) => b[1] - a[1]);
    return {
      hour: new Date((this.hour ?? 0) * HOUR_MS).toISOString(),
      rows: this.rows,
      ops: ops.map(([op, n]) => `${op}:${n}`).join(','),
      top_op: ops[0]?.[0],
    };
  }
}
