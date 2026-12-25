import { describe, expect, it } from 'vitest';
import { verifyAccessToken } from '../src/auth';
import { handle, type Deps } from '../src/index';
import { memoryPlans } from '../src/plans/client';
import { PLANS, PRICING_URL, type Entitlements } from '../src/plans/contract';
import { FakeWorkos } from './fake-workos';
import { API, CLIENT, signer } from './keys';

describe('plan routes', async () => {
  const { keys, sign } = await signer();
  const plans = memoryPlans();
  const limited: string[] = [];
  const deps = (o: Partial<Deps> = {}): Deps => ({
    workos: new FakeWorkos(),
    clientId: CLIENT,
    verify: (t) =>
      verifyAccessToken(t, { apiBase: API, clientId: CLIENT, keys }),
    plans: () => plans,
    limit: async (bucket, key) => {
      limited.push(`${bucket}:${key}`);
      return true;
    },
    ...o,
  });
  const WEB = 'https://app.theodore.test';
  const call = (path: string, init: RequestInit = {}, o?: Partial<Deps>) =>
    handle(new Request(`https://cloud.test${path}`, init), () => deps(o), [
      WEB,
    ]);
  const auth = async (claims: Record<string, unknown>) => ({
    authorization: `Bearer ${await sign(claims)}`,
  });
  const code = async (r: Response) =>
    ((await r.json()) as { error: { code: string } }).error.code;

  it('refuses /v1/plan without a token or an org', async () => {
    let r = await call('/v1/plan');
    expect(r.status).toBe(401);
    r = await call('/v1/plan', { headers: await auth({ sub: 'user_1' }) });
    expect(r.status).toBe(403);
    expect(await code(r)).toBe('plan.no_org');
  });

  it('answers the org’s entitlements, billing for admins only', async () => {
    await plans.putSubscription({
      orgId: 'org_t',
      plan: 'team',
      status: 'active',
      seats: 3,
      stripeCustomerId: 'cus',
      stripeSubscriptionId: 'sub',
      periodStartMs: null,
      periodEndMs: null,
      updatedFromEventAt: 1,
    });
    let r = await call('/v1/plan', {
      headers: await auth({ sub: 'user_1', org_id: 'org_t', role: 'member' }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    let e = (await r.json()) as Entitlements;
    expect(e).toMatchObject({
      orgId: 'org_t',
      plan: 'team',
      seats: 3,
      canManageBilling: false,
      upgradeUrl: PRICING_URL,
    });
    expect(e.limits.parallelCloudSpaces).toBe(
      3 * PLANS.team.limits.parallelCloudSpaces,
    );
    expect(limited).toContain('user:user_1');
    r = await call('/v1/plan', {
      headers: await auth({ sub: 'user_2', org_id: 'org_t', role: 'admin' }),
    });
    e = (await r.json()) as Entitlements;
    expect(e.canManageBilling).toBe(true);
  });

  it('answers Free without a PLANS binding', async () => {
    const r = await call(
      '/v1/plan',
      { headers: await auth({ sub: 'user_1', org_id: 'org_x' }) },
      { plans: undefined },
    );
    expect(((await r.json()) as Entitlements).plan).toBe('free');
  });

  it('serves the catalog without auth, cacheable', async () => {
    const r = await call('/v1/plans/catalog');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(await r.json()).toEqual({ plans: Object.values(PLANS) });
    expect((await call('/v1/plans/catalog', { method: 'POST' })).status).toBe(
      405,
    );
  });

  it('allows the web app’s origin only', async () => {
    const pre = await call('/v1/plan', {
      method: 'OPTIONS',
      headers: { origin: WEB },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(WEB);
    const r = await call('/v1/plans/catalog', { headers: { origin: WEB } });
    expect(r.headers.get('access-control-allow-origin')).toBe(WEB);
    const other = await call('/v1/plans/catalog', {
      headers: { origin: 'https://evil.test' },
    });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('dispatches billing paths to the billing route, with CORS', async () => {
    const seen: string[] = [];
    const billing = async (req: Request) => {
      seen.push(new URL(req.url).pathname);
      return Response.json({ url: 'https://checkout.stripe.test/c' });
    };
    const r = await call(
      '/v1/billing/checkout',
      { method: 'POST', headers: { origin: WEB }, body: '{}' },
      { billing },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe(WEB);
    const pre = await call('/v1/billing/portal', {
      method: 'OPTIONS',
      headers: { origin: WEB },
    });
    expect(pre.headers.get('access-control-allow-origin')).toBe(WEB);
    const hook = await call('/v1/billing/webhook', {
      method: 'OPTIONS',
      headers: { origin: WEB },
    });
    expect(hook.headers.get('access-control-allow-origin')).toBeNull();
    expect(seen).toEqual(['/v1/billing/checkout']);
    // Without a billing dependency a billing path is an unknown route.
    expect(
      (await call('/v1/billing/checkout', { method: 'POST' })).status,
    ).toBe(404);
  });
});
