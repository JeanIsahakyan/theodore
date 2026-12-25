import { describe, expect, it } from 'vitest';
import {
  compactNowRule,
  contextLevel,
  contextMeter,
  estimateTokens,
  formatTokens,
  freshSessionRule,
  longMessageWarning,
} from './contextMeter';

const ctx = (used: number, window: number | null = 200_000) => ({
  used,
  window,
  at: 0,
});

describe('contextLevel', () => {
  it('has exact boundaries', () => {
    expect(contextLevel(0)).toBe('ok');
    expect(contextLevel(69)).toBe('ok');
    expect(contextLevel(70)).toBe('warn');
    expect(contextLevel(89)).toBe('warn');
    expect(contextLevel(90)).toBe('danger');
    expect(contextLevel(100)).toBe('danger');
  });
});

describe('contextMeter', () => {
  it('is hidden without context', () => {
    expect(contextMeter(null)).toBeNull();
    expect(contextMeter(undefined)).toBeNull();
  });
  it('reads 69 / 70 / 89 / 90 / 100 percent', () => {
    expect(contextMeter(ctx(138_000))?.level).toBe('ok');
    expect(contextMeter(ctx(140_000))?.level).toBe('warn');
    expect(contextMeter(ctx(178_000))?.level).toBe('warn');
    expect(contextMeter(ctx(180_000))?.level).toBe('danger');
    expect(contextMeter(ctx(200_000))?.pct).toBe(100);
  });
  it('clamps over 100 and under 0', () => {
    expect(contextMeter(ctx(500_000))?.pct).toBe(100);
    expect(contextMeter(ctx(-5))?.pct).toBe(0);
  });
  it('words the tooltip', () => {
    expect(contextMeter(ctx(158_000))?.tooltip).toBe(
      'Context: 158k / 200k tokens (79%)\nThe agent will compact soon',
    );
    expect(contextMeter(ctx(20_000))?.tooltip).toBe(
      'Context: 20k / 200k tokens (10%)',
    );
  });
  it('shows tokens only without a window', () => {
    const m = contextMeter(ctx(158_000, null))!;
    expect(m.pct).toBeNull();
    expect(m.level).toBe('ok');
    expect(m.tooltip).toBe('Context: 158k tokens');
  });
});

describe('formatTokens', () => {
  it('is compact', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(158_000)).toBe('158k');
    expect(formatTokens(200_000)).toBe('200k');
    expect(formatTokens(1_000_000)).toBe('1M');
    expect(formatTokens(1_200_000)).toBe('1.2M');
  });
});

describe('longMessageWarning', () => {
  const long = 'x'.repeat(4 * 25_000);
  it('warns when it would overflow', () => {
    expect(longMessageWarning(ctx(170_000), 'x'.repeat(4 * 15_000))).toBe(true);
    expect(longMessageWarning(ctx(170_000), 'short')).toBe(false);
  });
  it('warns on a draft over 10% of the window at warn', () => {
    expect(estimateTokens(long)).toBe(25_000);
    expect(longMessageWarning(ctx(140_000), long)).toBe(true);
  });
  it('is quiet while ok, with no window or no context', () => {
    expect(longMessageWarning(ctx(10_000), long)).toBe(false);
    expect(longMessageWarning(ctx(170_000, null), long)).toBe(false);
    expect(longMessageWarning(null, long)).toBe(false);
  });
});

describe('menu rules', () => {
  const s = (over: object = {}) => ({
    agent: 'claude' as const,
    status: 'idle' as const,
    ...over,
  });
  it('compact now: Claude, idle', () => {
    expect(compactNowRule(s()).ok).toBe(true);
    expect(compactNowRule(s({ agent: 'codex' })).ok).toBe(false);
    expect(compactNowRule(s({ status: 'running' })).ok).toBe(false);
    expect(compactNowRule(s({ status: 'archived' })).ok).toBe(false);
  });
  it('fresh session: also not remote', () => {
    expect(freshSessionRule(s()).ok).toBe(true);
    expect(freshSessionRule(s({ remote: { host_device: 'd' } })).ok).toBe(
      false,
    );
    expect(freshSessionRule(s({ status: 'running' })).ok).toBe(false);
  });
});
