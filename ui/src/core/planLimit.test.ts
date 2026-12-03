import { describe, expect, it } from 'vitest';
import { PRICING_URL, planLimitFrom, safeUpgradeUrl } from './planLimit';

describe('planLimitFrom', () => {
  it('reads a command error behind the core prefix', () => {
    expect(
      planLimitFrom(
        'plan.limit_reached',
        'account: cloud_hours: Free includes 3 cloud hours a month. https://theodore.cloud/pricing',
      ),
    ).toEqual({
      limit: 'cloud_hours',
      text: 'Free includes 3 cloud hours a month.',
      url: 'https://theodore.cloud/pricing',
    });
  });

  it('reads a fleet error with the code after it', () => {
    expect(
      planLimitFrom(
        null,
        'devices: Free includes 3 devices. https://theodore.cloud/pricing?from=app (plan.limit_reached)',
      ),
    ).toEqual({
      limit: 'devices',
      text: 'Free includes 3 devices.',
      url: 'https://theodore.cloud/pricing?from=app',
    });
  });

  it('is null for any other failure', () => {
    expect(planLimitFrom('account.network', 'devices: x')).toBeNull();
    expect(
      planLimitFrom(null, 'refused by the cloud: fleet.offline'),
    ).toBeNull();
  });

  it('never opens a link off theodore.cloud', () => {
    const p = planLimitFrom(
      'plan.limit_reached',
      'devices: Upgrade here. https://evil.example/theodore.cloud',
    );
    expect(p?.url).toBe(PRICING_URL);
    expect(p?.text).toBe('Upgrade here.');
  });

  it('says something even without the words', () => {
    const p = planLimitFrom(null, 'refused by the cloud: plan.limit_reached');
    expect(p?.url).toBe(PRICING_URL);
    expect(p?.text).toBeTruthy();
  });
});

describe('safeUpgradeUrl', () => {
  it('keeps theodore.cloud https links only', () => {
    expect(safeUpgradeUrl('https://app.theodore.cloud/upgrade?plan=pro')).toBe(
      'https://app.theodore.cloud/upgrade?plan=pro',
    );
    expect(safeUpgradeUrl('http://theodore.cloud/pricing')).toBe(PRICING_URL);
    expect(safeUpgradeUrl('https://theodore.cloud.evil.example/')).toBe(
      PRICING_URL,
    );
    expect(safeUpgradeUrl('javascript:alert(1)')).toBe(PRICING_URL);
  });
});
