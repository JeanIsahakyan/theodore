/**
 * The narrow port Team needs from plans (entitlements, seats, member
 * minutes). The plans module implements it once it lands; until then the
 * default reads the Worker var `TEAM_ORGS`.
 *
 * ```text
 * TEAM_ORGS = ""           ─▶ no org has team features (402 plan.limit_reached)
 * TEAM_ORGS = "org_a,org_b" ─▶ those orgs
 * TEAM_ORGS = "*"          ─▶ every non-personal org (the gate refuses personal ones first)
 * seatsChanged ─▶ recorded in the OrgTeam DO only; memberMinutes ─▶ 0
 * ```
 */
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

/** Seats an org with team on gets until plans sells them. */
export const DEFAULT_TEAM_SEATS = 50;

export function parseTeamOrgs(raw: string | undefined): '*' | Set<string> {
  const ids = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return ids.includes('*') ? '*' : new Set(ids);
}

/**
 * `TEAM_ORGS` as `TeamPlans`. Seats: `Team` keeps the count it reports in
 * its own SQLite (`seats_used`); nothing leaves the DO.
 */
export function defaultTeamPlans(teamOrgs: string | undefined): TeamPlans {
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
