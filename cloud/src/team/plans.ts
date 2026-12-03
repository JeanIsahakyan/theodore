/**
 * The narrow port Team needs from plans (entitlements, seats, member
 * minutes), and its adapter over the plans module (`plansTeamPlans`).
 *
 * ```text
 * team(org)          ─▶ plansClient.entitlements ─▶ limits.teamFeatures, seats
 * seatsChanged(org)  ─▶ syncSeats (Stripe quantity; no billing config: nothing)
 * memberMinutes      ─▶ plansClient.memberMinutes (the Plans DO's ledger)
 * TEAM_ORGS          ─▶ local dev only: these orgs get team features without
 *                       a Team subscription ("*": every non-personal org)
 * ```
 */
import { flagOn } from '../features';
import { billingConfig, type BillingEnv } from '../billing/config';
import { syncSeats } from '../billing/seats';
import { StripeClient, type StripeApi } from '../billing/stripe';
import { plansClient, type PlansBindings } from '../plans/client';
import { CAP_PATH, TEAM_CALLER_HEADER, type TeamFor } from './route';
import type { Blocked } from './types';

export interface TeamPlans {
  team(
    orgId: string,
  ): Promise<{ enabled: boolean; seats: number; upgradeUrl: string }>;
  seatsChanged(orgId: string, seats: number): Promise<void>;
  memberMinutes(orgId: string, userId: string): Promise<number>;
}

export const UPGRADE_URL = 'https://theodore.cloud/pricing';

/** Seats a `TEAM_ORGS` org (local dev) gets without a subscription. */
export const DEFAULT_TEAM_SEATS = 50;

export function parseTeamOrgs(raw: string | undefined): '*' | Set<string> {
  const ids = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return ids.includes('*') ? '*' : new Set(ids);
}

/** What `plansTeamPlans` reads from the Worker's env. */
export interface TeamPlansEnv extends PlansBindings, BillingEnv {
  /** Local dev only: orgs with team features without a subscription. */
  TEAM_ORGS?: string;
}

/**
 * `TeamPlans` over the plans module. A failed seat sync is reported to
 * `onError` and never blocks the membership change (the next change syncs
 * again; the webhook records what Stripe holds).
 */
export function plansTeamPlans(
  env: TeamPlansEnv,
  deps: {
    now?: () => number;
    stripe?: StripeApi;
    onError?: (e: unknown, orgId: string) => void;
  } = {},
): TeamPlans {
  const now = deps.now ?? (() => Date.now());
  const dev = parseTeamOrgs(env.TEAM_ORGS);
  return {
    async team(orgId) {
      // PLANS_BILLING off: nothing is sold; the TEAM flag alone decides
      // (the gate still refuses personal orgs first).
      if (!flagOn(env.PLANS_BILLING)) {
        return {
          enabled: true,
          seats: DEFAULT_TEAM_SEATS,
          upgradeUrl: UPGRADE_URL,
        };
      }
      const e = await plansClient(env, orgId).entitlements(orgId, now());
      const devOn = dev === '*' || dev.has(orgId);
      if (!e.limits.teamFeatures && devOn) {
        return {
          enabled: true,
          seats: DEFAULT_TEAM_SEATS,
          upgradeUrl: e.upgradeUrl,
        };
      }
      return {
        enabled: e.limits.teamFeatures,
        seats: e.seats,
        upgradeUrl: e.upgradeUrl,
      };
    },
    async seatsChanged(orgId, seats) {
      const cfg = billingConfig(env);
      if (!cfg) return;
      try {
        await syncSeats(orgId, seats, cfg, {
          store: plansClient(env, orgId),
          stripe: deps.stripe ?? new StripeClient(cfg.secretKey),
        });
      } catch (e) {
        deps.onError?.(e, orgId);
      }
    },
    memberMinutes: (orgId, userId) =>
      plansClient(env, orgId).memberMinutes(orgId, userId, now()),
  };
}

/** No plans at all (tests): `TEAM_ORGS` decides, nothing is billed or used. */
export function staticTeamPlans(teamOrgs: string | undefined): TeamPlans {
  const on = parseTeamOrgs(teamOrgs);
  return {
    team: async (orgId) => ({
      enabled: on === '*' || on.has(orgId),
      seats: DEFAULT_TEAM_SEATS,
      upgradeUrl: UPGRADE_URL,
    }),
    seatsChanged: async () => undefined,
    memberMinutes: async () => 0,
  };
}

export type CapResult = { ok: true } | { ok: false; blocked: Blocked };

/**
 * `memberCapCheck(orgId, userId)` for the cloud-spaces / plans `canStart`:
 * the member's cloud hours against the org's policy, read in the OrgTeam
 * DO. An org without team features (or a personal one) never blocks.
 */
export function memberCapCheck(
  teamFor: TeamFor,
  origin = 'https://team.internal',
): (orgId: string, userId: string) => Promise<CapResult> {
  return async (orgId, userId) => {
    const res = await teamFor(orgId).fetch(
      new Request(new URL(CAP_PATH, origin), {
        method: 'POST',
        headers: {
          [TEAM_CALLER_HEADER]: JSON.stringify({ userId, orgId, role: null }),
        },
      }),
    );
    if (!res.ok) throw new Error(`team cap check failed (${res.status})`);
    return (await res.json()) as CapResult;
  };
}
