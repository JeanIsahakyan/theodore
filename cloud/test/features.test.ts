// The feature flags (src/features.ts, docs/cloud-launch.md "Flags"): off,
// a feature's routes don't exist; on, they reach their handlers.
import { describe, expect, it } from 'vitest';
import { featuresOf, type Features } from '../src/features';
import { billingConfig } from '../src/billing/config';
import { handle, type Deps } from '../src/index';
import { ENV as BILLING_ENV } from './billing-harness';

const OFF: Features = {
  cloud_spaces: false,
  plans_billing: false,
  automation: false,
  team: false,
};

const deps = (features: Features): Deps =>
  ({
    features,
    workos: {},
    clientId: 'client_x',
    verify: async () => {
      throw new Error('no token checks in these tests');
    },
  }) as unknown as Deps;

const call = (path: string, features: Features, method = 'GET') =>
  handle(new Request(`https://api.test${path}`, { method }), () =>
    deps(features),
  );

describe('feature flags', () => {
  it('reads "1" as on and anything else as off', () => {
    expect(featuresOf({})).toEqual(OFF);
    expect(
      featuresOf({
        CLOUD_SPACES: '1',
        PLANS_BILLING: ' 1 ',
        AUTOMATION_ENABLED: 'on',
        TEAM: '0',
      }),
    ).toEqual({
      cloud_spaces: true,
      plans_billing: true,
      automation: false,
      team: false,
    });
  });

  it('answers 404 on every route of a feature that is off', async () => {
    for (const [path, method] of [
      ['/v1/plan', 'GET'],
      ['/v1/plans/catalog', 'GET'],
      ['/v1/billing/checkout', 'POST'],
      ['/v1/billing/webhook', 'POST'],
      ['/v1/automation/status', 'GET'],
      ['/v1/automation/webhooks/github', 'POST'],
      ['/v1/cloud/secrets', 'GET'],
      ['/v1/cloud/github', 'POST'],
      ['/v1/team/members', 'GET'],
    ] as const) {
      const res = await call(path, OFF, method);
      expect(res.status, path).toBe(404);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe('cloud.not_found');
    }
  });

  it('tells a client polling team state that there is no team', async () => {
    const res = await call('/v1/team/state', OFF);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ team: false });
  });

  it('lets an on feature reach its handler (401 without a token)', async () => {
    const on: Features = { ...OFF, plans_billing: true, team: true };
    expect((await call('/v1/plan', on)).status).toBe(401);
    expect((await call('/v1/team/state', on)).status).toBe(401);
  });

  it('says which features are on, without a token', async () => {
    const res = await call('/v1/features', OFF);
    expect(await res.json()).toEqual(OFF);
  });

  it('never configures Stripe with PLANS_BILLING off', () => {
    expect(billingConfig(BILLING_ENV)).not.toBeNull();
    expect(billingConfig({ ...BILLING_ENV, PLANS_BILLING: '0' })).toBeNull();
  });
});
