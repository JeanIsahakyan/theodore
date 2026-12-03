import { describe, expect, it } from 'vitest';
import {
  INTENT_KEY,
  rememberUpgrade,
  takeUpgradeIntent,
  upgradeTarget,
  type IntentStore,
} from '../src/plans/intent';
import {
  canSell,
  fetchPlan,
  hours,
  limitPrompt,
  limitUpgrade,
  openPortal,
  parseUpgradeParams,
  planView,
  resetText,
  runUpgrade,
  startCheckout,
  upgradeLink,
  usageText,
  type Api,
  type Entitlements,
  type Fetch,
} from '../src/plans/plan';
import { errorText } from '../src/ui/logic';

const pro: Entitlements = {
  orgId: 'org_1',
  plan: 'pro',
  status: 'active',
  seats: 1,
  limits: { devices: 10, cloudMinutesPerMonth: 2400, parallelCloudSpaces: 5 },
  period: { startMs: Date.UTC(2026, 11, 1), endMs: Date.UTC(2027, 0, 1) },
  usage: { cloudMinutes: 720, runningCloudSpaces: 1 },
  canManageBilling: true,
  upgradeUrl: 'https://theodore.cloud/pricing',
};
const free: Entitlements = { ...pro, plan: 'free', canManageBilling: false };
const team: Entitlements = { ...pro, plan: 'team', seats: 3 };

interface Call {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

function fake(
  status: number,
  body: unknown,
  calls: Call[] = [],
): { api: Api; calls: Call[] } {
  const f: Fetch = async (url, init) => {
    calls.push({ url, ...init });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () =>
        typeof body === 'string' ? body : JSON.stringify(body),
    };
  };
  return {
    calls,
    api: { baseUrl: 'https://cloud.test/', fetch: f, token: async () => 'tok' },
  };
}

describe('plan formatting', () => {
  it('words usage as hours of hours', () => {
    expect(usageText(pro)).toBe('12 h of 40 cloud hours used');
    expect(hours(90)).toBe('1.5 h');
    expect(hours(0)).toBe('0 h');
  });
  it('names the reset date in UTC', () => {
    expect(resetText(pro)).toBe('Resets Jan 1');
  });
  it('lists plan, usage, devices, and seats for a team only', () => {
    expect(planView(pro, 'android').rows.map((r) => r.key)).toEqual([
      'plan',
      'usage',
      'devices',
    ]);
    expect(planView(team, 'android').rows.map((r) => r.key)).toContain('seats');
    expect(planView(pro, 'android').fraction).toBeCloseTo(0.3);
  });
});

describe('platform gating: iOS is read-only', () => {
  it('offers no purchase action on iOS, whatever the plan', () => {
    for (const e of [free, pro, team]) {
      expect(planView(e, 'ios').actions).toEqual([]);
    }
    expect(canSell('ios')).toBe(false);
  });
  it('shows no price, link or buy wording in the iOS rows, for every plan', () => {
    for (const e of [free, pro, team]) {
      const text = JSON.stringify(planView(e, 'ios'));
      expect(text).not.toMatch(/\$|upgrade|buy|billing|pricing|https?:/i);
    }
  });
  it('offers Upgrade on Free and Manage billing to a paid admin elsewhere', () => {
    for (const os of ['android', 'web']) {
      expect(planView(free, os).actions.map((a) => a.key)).toEqual(['upgrade']);
      expect(planView(pro, os).actions.map((a) => a.key)).toEqual(['manage']);
      expect(planView({ ...pro, canManageBilling: false }, os).actions).toEqual(
        [],
      );
    }
    expect(upgradeLink('pro')).toBe(
      'https://app.theodore.cloud/upgrade?plan=pro',
    );
  });
  it('drops the pricing link from a limit refusal on iOS only', () => {
    const msg =
      'cloud_hours: You used your 3 free cloud hours. https://theodore.cloud/pricing';
    const ios = errorText(new Error(`plan.limit_reached ${msg}`), 'ios');
    expect(ios).toBe('You used your 3 free cloud hours.');
    expect(limitUpgrade(ios, 'ios')).toBe(false);
    for (const os of ['android', 'web']) {
      const t = errorText(new Error(`plan.limit_reached ${msg}`), os);
      expect(t).toBe(
        'You used your 3 free cloud hours. https://theodore.cloud/pricing',
      );
      expect(limitUpgrade(t, os)).toBe(true);
    }
    expect(limitUpgrade('x https://theodore.cloud/pricing', 'ios')).toBe(false);
    expect(limitPrompt(msg, 'ios').upgradeUrl).toBeNull();
  });
});

describe('cloud calls', () => {
  it('reads the plan with the bearer token', async () => {
    const { api, calls } = fake(200, pro);
    expect(await fetchPlan(api)).toEqual(pro);
    expect(calls[0]?.url).toBe('https://cloud.test/v1/plan');
    expect(calls[0]?.headers?.authorization).toBe('Bearer tok');
  });
  it('hides on 404 and on a body that is not an Entitlements', async () => {
    expect(await fetchPlan(fake(404, '').api)).toBeNull();
    expect(await fetchPlan(fake(200, { plan: 'gold' }).api)).toBeNull();
  });
  it('starts checkout: Pro without seats, Team with them', async () => {
    const a = fake(200, { url: 'https://checkout.stripe.com/c/1' });
    expect(await startCheckout(a.api, 'pro')).toBe(
      'https://checkout.stripe.com/c/1',
    );
    expect(JSON.parse(a.calls[0]?.body ?? '')).toEqual({ plan: 'pro' });
    const b = fake(200, { url: 'https://checkout.stripe.com/c/2' });
    await startCheckout(b.api, 'team', 4);
    expect(JSON.parse(b.calls[0]?.body ?? '')).toEqual({
      plan: 'team',
      seats: 4,
    });
    expect(b.calls[0]?.url).toBe('https://cloud.test/v1/billing/checkout');
  });
  it('opens the portal', async () => {
    const { api, calls } = fake(200, { url: 'https://billing.stripe.com/p/1' });
    expect(await openPortal(api)).toBe('https://billing.stripe.com/p/1');
    expect(calls[0]?.url).toBe('https://cloud.test/v1/billing/portal');
  });
});

describe('/upgrade logic', () => {
  it('parses plan and seats, defaulting to Pro with one seat', () => {
    expect(parseUpgradeParams('team', '5')).toEqual({ plan: 'team', seats: 5 });
    expect(parseUpgradeParams('team', '0')).toEqual({ plan: 'team', seats: 1 });
    expect(parseUpgradeParams('gold', '0')).toEqual({ plan: 'pro', seats: 1 });
    expect(parseUpgradeParams(undefined)).toEqual({ plan: 'pro', seats: 1 });
  });
  it('redirects to the Checkout url', async () => {
    const { api } = fake(200, { url: 'https://checkout.stripe.com/c/9' });
    expect(await runUpgrade(api, { plan: 'pro', seats: 1 })).toEqual({
      kind: 'redirect',
      url: 'https://checkout.stripe.com/c/9',
    });
  });
  it('sends Pro with no seats and Team with its seats', async () => {
    const a = fake(200, { url: 'https://checkout.stripe.com/c/1' });
    await runUpgrade(a.api, { plan: 'pro', seats: 7 });
    expect(JSON.parse(a.calls[0]?.body ?? '')).toEqual({ plan: 'pro' });
    const b = fake(200, { url: 'https://checkout.stripe.com/c/1' });
    await runUpgrade(b.api, { plan: 'team', seats: 7 });
    expect(JSON.parse(b.calls[0]?.body ?? '')).toEqual({
      plan: 'team',
      seats: 7,
    });
  });
  it.each([
    ['billing.forbidden', 403, /admin/i, false],
    ['billing.unavailable', 503, /not available/i, false],
    ['billing.already_subscribed', 409, /already/i, true],
  ])('explains %s', async (code, status, words, portal) => {
    const { api } = fake(status, { error: { code, message: 'x' } });
    const r = await runUpgrade(api, { plan: 'team', seats: 2 });
    expect(r.kind).toBe('error');
    if (r.kind === 'error') {
      expect(r.code).toBe(code);
      expect(r.message).toMatch(words);
      expect(r.portal).toBe(portal);
    }
  });
  it('refuses a non-https checkout url', async () => {
    const { api } = fake(200, { url: 'javascript:alert(1)' });
    expect((await runUpgrade(api, { plan: 'pro', seats: 1 })).kind).toBe(
      'error',
    );
    const http = fake(200, { url: 'http://checkout.stripe.com/c/1' });
    expect((await runUpgrade(http.api, { plan: 'pro', seats: 1 })).kind).toBe(
      'error',
    );
  });
});

describe('signed-out /upgrade is resumed after sign-in', () => {
  const memory = (): IntentStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => void data.set(k, v),
      removeItem: (k) => void data.delete(k),
    };
  };
  it('keeps only /upgrade with a sane query', () => {
    expect(upgradeTarget('/upgrade', '?plan=team&seats=3&x=1')).toBe(
      '/upgrade?plan=team&seats=3',
    );
    expect(upgradeTarget('/upgrade/', '?plan=evil')).toBe('/upgrade');
    expect(upgradeTarget('/settings', '?plan=pro')).toBeNull();
  });
  it('remembers once and takes it once', () => {
    const s = memory();
    rememberUpgrade(s, '/sign-in', '');
    expect(s.data.has(INTENT_KEY)).toBe(false);
    rememberUpgrade(s, '/upgrade', '?plan=pro');
    expect(takeUpgradeIntent(s)).toBe('/upgrade?plan=pro');
    expect(takeUpgradeIntent(s)).toBeNull();
  });
});
