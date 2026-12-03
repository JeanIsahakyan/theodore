/**
 * The public plan routes (docs/cloud.md "Plans", docs/plans.md).
 *
 * ```text
 * GET /v1/plan + Bearer <access JWT> ─▶ verify (401) ─▶ org_id? (403 plan.no_org)
 *   ─▶ RL_USER ─▶ Plans(org).entitlements (fresh) ─▶ Entitlements,
 *      canManageBilling = the token's role is admin
 * GET /v1/plans/catalog ─▶ RL_PUBLIC ─▶ { plans: PlanSpec[] }, cacheable 1 h
 * ```
 */
import { bearer, type Caller } from '../auth';
import { CloudError } from '../errors';
import { PLANS, type PlansApi } from './contract';

export const PLAN_PATH = '/v1/plan';
export const CATALOG_PATH = '/v1/plans/catalog';

/** The role that may buy, change seats or open the billing portal. */
export const BILLING_ROLE = 'admin';

export interface PlanRouteDeps {
  verify: (token: string) => Promise<Caller>;
  plans: (orgId: string) => PlansApi;
  rateLimit: (userId: string) => Promise<void>;
  now: () => number;
}

export async function planRoute(
  request: Request,
  d: PlanRouteDeps,
): Promise<Response> {
  const caller = await d.verify(bearer(request));
  const orgId = caller.organizationId;
  if (!orgId) {
    throw new CloudError(403, 'plan.no_org', 'the token has no organization');
  }
  await d.rateLimit(caller.userId);
  const e = await d.plans(orgId).entitlements(orgId, d.now());
  return Response.json(
    { ...e, canManageBilling: caller.role === BILLING_ROLE },
    { headers: { 'cache-control': 'no-store' } },
  );
}

export function catalogRoute(): Response {
  return Response.json(
    { plans: Object.values(PLANS) },
    { headers: { 'cache-control': 'public, max-age=3600' } },
  );
}
