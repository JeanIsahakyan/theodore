// The schedules' cron: parsing, the hour rule, next runs in a timezone,
// across DST in both directions.
import { describe, expect, it } from 'vitest';
import {
  CronError,
  nextRun,
  parseCron,
  validTimezone,
} from '../src/automation/cron';

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

describe('parseCron', () => {
  it('reads the usual forms', () => {
    const c = parseCron('0 9-17/4 1,15 */3 1-5');
    expect(c.minutes).toEqual([0]);
    expect(c.hours).toEqual([9, 13, 17]);
    expect([...c.days]).toEqual([1, 15]);
    expect([...c.months]).toEqual([1, 4, 7, 10]);
    expect([...c.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron('5 0 * * 7').weekdays]).toEqual([0]);
    expect(parseCron('30 */6 * * *').hours).toEqual([0, 6, 12, 18]);
    expect(parseCron('0 3/8 * * *').hours).toEqual([3, 11, 19]);
  });

  it('refuses bad fields and anything more often than hourly', () => {
    for (const bad of [
      '',
      '0 9 * *',
      '0 9 * * * *',
      '60 * * * *',
      '0 24 * * *',
      '0 0 0 * *',
      '0 0 * 13 *',
      '0 0 * * 8',
      '0 5-1 * * *',
      '0 */0 * * *',
      'a b c d e',
      '*/30 * * * *',
      '0,30 * * * *',
      '* * * * *',
    ]) {
      expect(() => parseCron(bad), bad).toThrow(CronError);
    }
  });
});

describe('nextRun', () => {
  it('in UTC', () => {
    const c = parseCron('0 9 * * 1');
    // Wed 2027-01-06 → Mon 2027-01-11 09:00
    expect(iso(nextRun(c, 'UTC', Date.UTC(2027, 0, 6, 10)))).toBe(
      '2027-01-11T09:00:00.000Z',
    );
    // Strictly after: at 09:00 exactly, the next week.
    expect(iso(nextRun(c, 'UTC', Date.UTC(2027, 0, 11, 9)))).toBe(
      '2027-01-18T09:00:00.000Z',
    );
  });

  it('in a timezone: 9:00 New York is 14:00 UTC in winter, 13:00 in summer', () => {
    const c = parseCron('0 9 * * *');
    expect(iso(nextRun(c, 'America/New_York', Date.UTC(2027, 0, 6, 15)))).toBe(
      '2027-01-07T14:00:00.000Z',
    );
    expect(iso(nextRun(c, 'America/New_York', Date.UTC(2027, 6, 6, 15)))).toBe(
      '2027-07-07T13:00:00.000Z',
    );
    // Ahead of UTC: Tokyo 9:00 is 0:00 UTC the same day.
    expect(iso(nextRun(c, 'Asia/Tokyo', Date.UTC(2027, 0, 6, 1)))).toBe(
      '2027-01-07T00:00:00.000Z',
    );
  });

  it('spring forward: a local time that doesn’t exist that day is skipped', () => {
    // US DST starts 2027-03-14 at 2:00 → 3:00 local.
    const c = parseCron('30 2 * * *');
    const before = Date.UTC(2027, 2, 13, 12); // Mar 13, 7:00 EST
    expect(iso(nextRun(c, 'America/New_York', before))).toBe(
      // Mar 15 02:30 EDT (Mar 14 02:30 never happened)
      '2027-03-15T06:30:00.000Z',
    );
    // The hours around it still run.
    expect(
      iso(
        nextRun(
          parseCron('30 3 * * *'),
          'America/New_York',
          before + 3_600_000,
        ),
      ),
    ).toBe('2027-03-14T07:30:00.000Z');
  });

  it('fall back: a local time that happens twice runs once, the first time', () => {
    // US DST ends 2027-11-07 at 2:00 EDT → 1:00 EST: 1:30 happens twice.
    const c = parseCron('30 1 * * *');
    const first = nextRun(c, 'America/New_York', Date.UTC(2027, 10, 6, 12));
    expect(iso(first)).toBe('2027-11-07T05:30:00.000Z'); // 1:30 EDT
    // After the first one, the next is the following day, not 1:30 EST.
    expect(iso(nextRun(c, 'America/New_York', first!))).toBe(
      '2027-11-08T06:30:00.000Z',
    );
  });

  it('a 29 February years away, and none at all', () => {
    expect(
      iso(nextRun(parseCron('0 0 29 2 *'), 'UTC', Date.UTC(2027, 0, 1))),
    ).toBe('2028-02-29T00:00:00.000Z');
    expect(
      nextRun(parseCron('0 0 31 2 *'), 'UTC', Date.UTC(2027, 0, 1)),
    ).toBeNull();
  });

  it('day-of-month and day-of-week both set: either matches', () => {
    const c = parseCron('0 0 1 * 1');
    // Fri 2027-01-01 is the 1st; Mon 2027-01-04 a Monday.
    expect(iso(nextRun(c, 'UTC', Date.UTC(2026, 11, 31, 1)))).toBe(
      '2027-01-01T00:00:00.000Z',
    );
    expect(iso(nextRun(c, 'UTC', Date.UTC(2027, 0, 1, 1)))).toBe(
      '2027-01-04T00:00:00.000Z',
    );
  });
});

describe('validTimezone', () => {
  it('knows IANA zones only', () => {
    expect(validTimezone('Europe/Berlin')).toBe(true);
    expect(validTimezone('UTC')).toBe(true);
    expect(validTimezone('Mars/Base')).toBe(false);
    expect(validTimezone('')).toBe(false);
  });
});
