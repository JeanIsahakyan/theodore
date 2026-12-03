import { describe, expect, it } from 'vitest';
import {
  capitalize,
  formatBytes,
  formatDays,
  formatHours,
  formatUsd,
} from './format';

describe('formatBytes', () => {
  it('uses the largest whole unit', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(25 * 1024 * 1024)).toBe('25 MB');
    expect(formatBytes(500 * 1024 * 1024)).toBe('500 MB');
    expect(formatBytes(1024 ** 3)).toBe('1 GB');
    expect(formatBytes(1.5 * 1024 ** 2)).toBe('1.5 MB');
  });
});

describe('formatHours', () => {
  it('turns minutes into hours', () => {
    expect(formatHours(180)).toBe('3 h');
    expect(formatHours(40 * 60)).toBe('40 h');
    expect(formatHours(90)).toBe('1.5 h');
  });
});

describe('formatDays', () => {
  it('pluralises', () => {
    expect(formatDays(1)).toBe('1 day');
    expect(formatDays(7)).toBe('7 days');
  });
});

describe('formatUsd', () => {
  it('drops cents when whole', () => {
    expect(formatUsd(0)).toBe('$0');
    expect(formatUsd(2000)).toBe('$20');
    expect(formatUsd(50)).toBe('$0.50');
    expect(formatUsd(1250)).toBe('$12.50');
  });
});

describe('capitalize', () => {
  it('upper-cases the first letter', () => {
    expect(capitalize('large')).toBe('Large');
  });
});
