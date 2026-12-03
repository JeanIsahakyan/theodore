import { describe, expect, it } from 'vitest';
import { CommandFailure } from '../../core/api';
import {
  DEFAULT_CHOICE,
  agoWords,
  describeCron,
  errorSentence,
  fromCron,
  isLive,
  looksLikeCron,
  parseChannels,
  projectRepo,
  toAutomationError,
  toCron,
  untilWords,
} from './automation';

describe('cron presets', () => {
  it('turn into crons', () => {
    const at = { ...DEFAULT_CHOICE, hour: 9, minute: 30 };
    expect(toCron({ ...at, preset: 'daily' })).toBe('30 9 * * *');
    expect(toCron({ ...at, preset: 'weekdays' })).toBe('30 9 * * 1-5');
    expect(toCron({ ...at, preset: 'weekly', weekday: 1 })).toBe('30 9 * * 1');
    expect(toCron({ ...at, preset: 'monthly', day: 15 })).toBe('30 9 15 * *');
    expect(toCron({ ...at, preset: 'custom', custom: ' 0  */6 * * * ' })).toBe(
      '0 */6 * * *',
    );
  });

  it('read back from the crons they make', () => {
    for (const cron of [
      '0 9 * * *',
      '5 18 * * 1-5',
      '0 9 * * 1',
      '0 7 3 * *',
    ]) {
      expect(toCron(fromCron(cron))).toBe(cron);
      expect(fromCron(cron).preset).not.toBe('custom');
    }
    expect(fromCron('0 9 * * 7')).toMatchObject({
      preset: 'weekly',
      weekday: 0,
    });
  });

  it('anything else stays custom', () => {
    for (const cron of [
      '*/15 * * * *',
      '0 9 * 1 *',
      '0 9 31 * *',
      'nonsense',
    ]) {
      expect(fromCron(cron)).toMatchObject({ preset: 'custom', custom: cron });
    }
  });

  it('describe themselves', () => {
    expect(describeCron('0 9 * * 1')).toBe('Every Monday at 9:00');
    expect(describeCron('30 18 * * *')).toBe('Every day at 18:30');
    expect(describeCron('0 8 * * 1-5')).toBe('Every weekday at 8:00');
    expect(describeCron('0 8 2 * *')).toBe('Every month on the 2nd at 8:00');
    expect(describeCron('*/5 * * * *')).toBe('cron */5 * * * *');
  });

  it('look like crons or not', () => {
    expect(looksLikeCron('0 9 * * 1')).toBe(true);
    expect(looksLikeCron('0 9 * *')).toBe(false);
    expect(looksLikeCron('every monday')).toBe(false);
  });
});

describe('errors', () => {
  it('say a known code in words and keep the rest of the message', () => {
    expect(
      errorSentence({ code: 'plan.limit_reached', message: 'x' }),
    ).toContain('Pro and Team');
    expect(errorSentence({ code: 'cloud.offline', message: 'x' })).toContain(
      'can’t reach the cloud',
    );
    expect(errorSentence({ code: 'invalid', message: 'pick a timezone' })).toBe(
      'pick a timezone',
    );
    expect(
      errorSentence({ code: 'fleet.denied', message: 'denied' }),
    ).toContain('denied');
  });

  it('come from command failures and thrown objects', () => {
    expect(
      toAutomationError(
        new CommandFailure({ code: 'automation.not_enabled', message: 'm' }),
      ),
    ).toEqual({ code: 'automation.not_enabled', message: 'm' });
    expect(toAutomationError({ code: 'c', message: 'm' })).toEqual({
      code: 'c',
      message: 'm',
    });
    expect(toAutomationError(new Error('boom')).code).toBe('internal');
  });
});

describe('the rest', () => {
  it('a run is live until it ends', () => {
    expect(isLive({ status: 'running' })).toBe(true);
    expect(isLive({ status: 'waiting' })).toBe(true);
    expect(isLive({ status: 'done' })).toBe(false);
    expect(isLive({ status: 'refused' })).toBe(false);
  });

  it('Slack channels are read as typed', () => {
    expect(parseChannels('#dev, ops  #qa,')).toEqual(['dev', 'ops', 'qa']);
    expect(parseChannels('  ')).toEqual([]);
  });

  it('only GitHub projects have a repo for automation', () => {
    expect(
      projectRepo({ repo: { host: 'github', owner: 'acme', name: 'web' } }),
    ).toBe('acme/web');
    expect(
      projectRepo({ repo: { host: 'gitlab', owner: 'acme', name: 'web' } }),
    ).toBeNull();
  });

  it('times read as words', () => {
    const now = 1_000_000_000;
    expect(untilWords(now + 30_000, now)).toBe('soon');
    expect(untilWords(now + 3 * 3_600_000, now)).toBe('in 3 h');
    expect(agoWords(now - 5 * 60_000, now)).toBe('5 min ago');
  });
});
