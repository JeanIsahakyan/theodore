/**
 * Schedules' cron (docs/automation.md "HTTP API"): five fields, in a
 * timezone (IANA, through `Intl`), at least an hour apart.
 *
 * ```text
 * minute hour day-of-month month day-of-week
 *   each: any  |  n  |  a-b  |  any/s  |  a-b/s  |  n/s  |  lists (a,b-c); any = "*"
 *   minute: exactly one value  ─▶ runs are ≥ 1 h apart
 *   day-of-week 0–7 (0 and 7: Sunday); day-of-month and day-of-week both
 *   restricted ─▶ either matches (as cron does)
 * next(after) ─▶ the first local minute that matches, strictly after
 *   spring forward: a local time that doesn't exist that day is skipped
 *   fall back: a local time that happens twice runs once, the first time
 * ```
 */

export interface Cron {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** Day-of-month was `*`. */
  anyDay: boolean;
  /** Day-of-week was `*`. */
  anyWeekday: boolean;
}

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronError';
  }
}

function field(raw: string, min: number, max: number, name: string): number[] {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new CronError(`bad ${name} field`);
    const [, range, stepRaw] = m;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) {
      throw new CronError(`bad ${name} step`);
    }
    let lo: number;
    let hi: number;
    if (range === '*') {
      lo = min;
      hi = max;
    } else {
      const [a, b] = range!.split('-').map(Number) as [number, number?];
      lo = a;
      // `n/s` runs from n to the end, as cron reads it.
      hi = b ?? (stepRaw === undefined ? a : max);
    }
    if (lo < min || hi > max || lo > hi) {
      throw new CronError(`${name} out of range`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

/** Parses a 5-field expression; throws `CronError`. */
export function parseCron(expr: string): Cron {
  if (typeof expr !== 'string' || expr.length > 200) {
    throw new CronError('cron must be 5 fields');
  }
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new CronError('cron must be 5 fields');
  const [mi, h, dom, mon, dow] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = field(mi, 0, 59, 'minute');
  if (minutes.length !== 1) {
    throw new CronError('runs must be at least an hour apart');
  }
  const weekdays = new Set(
    field(dow, 0, 7, 'day-of-week').map((d) => (d === 7 ? 0 : d)),
  );
  return {
    minutes,
    hours: field(h, 0, 23, 'hour'),
    days: new Set(field(dom, 1, 31, 'day-of-month')),
    months: new Set(field(mon, 1, 12, 'month')),
    weekdays,
    anyDay: dom === '*',
    anyWeekday: dow === '*',
  };
}

/** Whether `tz` is an IANA zone this runtime knows. */
export function validTimezone(tz: string): boolean {
  if (typeof tz !== 'string' || tz === '' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formats = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(tz, f);
  }
  return f;
}

/** The wall clock in `tz` at `ms`, as if it were UTC (ms, seconds kept). */
function wall(tz: string, ms: number): number {
  const p: Record<string, number> = {};
  for (const x of formatter(tz).formatToParts(new Date(ms))) {
    if (x.type !== 'literal') p[x.type] = Number(x.value);
  }
  return Date.UTC(
    p.year!,
    p.month! - 1,
    p.day!,
    p.hour! % 24,
    p.minute!,
    p.second!,
  );
}

/** `tz`'s offset from UTC at `ms` (local − UTC), whole seconds. */
const offset = (tz: string, ms: number) =>
  wall(tz, ms) - Math.floor(ms / 1000) * 1000;

/**
 * The first instant whose wall clock in `tz` is `local` (a naive UTC
 * number), or null when that local time doesn't exist (a DST gap).
 */
function instantOf(tz: string, local: number): number | null {
  const candidates = new Set<number>();
  for (const probe of [local - 86_400_000 / 2, local, local + 86_400_000 / 2]) {
    candidates.add(local - offset(tz, probe));
  }
  const hits = [...candidates]
    .filter((t) => wall(tz, t) === local)
    .sort((a, b) => a - b);
  return hits[0] ?? null;
}

/** How far ahead `next` looks (a 29 Feb fits). */
const HORIZON_DAYS = 366 * 5;

/** The next run strictly after `afterMs`, in `tz`; null if none in 5 years. */
export function nextRun(
  cron: Cron,
  tz: string,
  afterMs: number,
): number | null {
  const startLocal = wall(tz, afterMs);
  const d0 = new Date(startLocal);
  const y = d0.getUTCFullYear();
  const m = d0.getUTCMonth();
  const d = d0.getUTCDate();
  for (let i = 0; i <= HORIZON_DAYS; i++) {
    const day = new Date(Date.UTC(y, m, d + i));
    const dom = day.getUTCDate();
    const month = day.getUTCMonth() + 1;
    const dow = day.getUTCDay();
    if (!cron.months.has(month)) continue;
    const domOk = cron.days.has(dom);
    const dowOk = cron.weekdays.has(dow);
    const dayOk =
      cron.anyDay && cron.anyWeekday
        ? true
        : cron.anyDay
          ? dowOk
          : cron.anyWeekday
            ? domOk
            : domOk || dowOk;
    if (!dayOk) continue;
    for (const h of cron.hours) {
      for (const mi of cron.minutes) {
        const local = Date.UTC(
          day.getUTCFullYear(),
          day.getUTCMonth(),
          dom,
          h,
          mi,
        );
        // Days before today in local time can't hold a later instant.
        if (local + 86_400_000 < startLocal) continue;
        const at = instantOf(tz, local);
        if (at !== null && at > afterMs) return at;
      }
    }
  }
  return null;
}
