/**
 * The Worker side of Team: `/v1/team/*` verified here, then handed to the
 * org's `OrgTeam` (one Durable Object per org_id).
 *
 * ```text
 * /v1/team/* + Bearer <access JWT> ─▶ verify (401) ─▶ RL_USER (429)
 *   POST /v1/team/orgs ─▶ WorkOS org (no external id) + the caller owner ─▶ { organization_id }
 *   any other ─▶ org_id? no ─▶ 403 team.no_org
 *     ─▶ OrgTeam(idFromName(org_id)) + x-theodore-team-caller {userId, orgId, role}
 *        (built here: nothing the client sent reaches the DO but the body,
 *         If-None-Match and the path)
 * DELETE /v1/account ─▶ OrgTeam /internal/team/purge {scope: user │ org}
 * ```
 */
import { bearer, type Caller } from '../auth';
import { readJson } from '../body';
import { CloudError, json } from '../errors';
import type { Workos } from '../workos';
import * as v from './validate';

export const TEAM_PATH = '/v1/team/';
export const TEAM_ORGS_PATH = '/v1/team/orgs';
/** The verified caller, Worker ─▶ DO. */
export const TEAM_CALLER_HEADER = 'x-theodore-team-caller';
/** Internal DO paths, never routed from outside (they aren't under /v1/team/). */
export const PURGE_PATH = '/internal/team/purge';
export const CAP_PATH = '/internal/team/cap';
export const SEATS_PATH = '/internal/team/seats';

/** The org's OrgTeam, as the Worker reaches it (a DO stub in production). */
export type TeamFor = (orgId: string) => {
  fetch(request: Request): Promise<Response>;
};

export interface TeamRouteDeps {
  workos: Workos;
  verify: (token: string) => Promise<Caller>;
  team?: TeamFor;
  /** RL_USER for the user; throws 429. */
  rateLimit: (userId: string) => Promise<void>;
  maxBody: number;
}

const callerHeader = (c: {
  userId: string;
  orgId: string;
  role: string | null;
}) => JSON.stringify(c);

export async function teamRoute(
  request: Request,
  path: string,
  d: TeamRouteDeps,
): Promise<Response> {
  const caller = await d.verify(bearer(request));
  await d.rateLimit(caller.userId);
  const hasBody = request.method !== 'GET' && request.method !== 'DELETE';

  if (path === TEAM_ORGS_PATH) {
    if (request.method !== 'POST') {
      throw new CloudError(
        405,
        'cloud.method',
        `${request.method} not allowed`,
      );
    }
    const body = await readJson(request, d.maxBody);
    return createTeamOrg(caller.userId, v.orgName(body), d);
  }

  const orgId = caller.organizationId;
  if (!orgId) {
    throw new CloudError(
      403,
      'team.no_org',
      'the token has no organization: switch to a team first',
    );
  }
  if (!d.team)
    throw new CloudError(500, 'cloud.config', 'team is not configured');
  const headers: Record<string, string> = {
    [TEAM_CALLER_HEADER]: callerHeader({
      userId: caller.userId,
      orgId,
      role: caller.role ?? null,
    }),
  };
  const inm = request.headers.get('if-none-match');
  if (inm !== null) headers['if-none-match'] = inm;
  let body: string | undefined;
  if (hasBody) {
    body = JSON.stringify(await readJson(request, d.maxBody));
    headers['content-type'] = 'application/json';
  }
  const url = new URL(request.url);
  return d.team(orgId).fetch(
    new Request(new URL(`${url.pathname}${url.search}`, url.origin), {
      method: request.method,
      headers,
      body,
    }),
  );
}

/** A team org: WorkOS org with no external id (never personal), the caller owner. */
async function createTeamOrg(
  userId: string,
  name: string,
  d: TeamRouteDeps,
): Promise<Response> {
  const org = await d.workos.createOrganization({ name });
  await d.workos.createMembership({
    userId,
    organizationId: org.id,
    roleSlug: 'owner',
  });
  if (d.team) {
    // The first seat, told to plans; the org exists either way.
    await d
      .team(org.id)
      .fetch(
        new Request(new URL(SEATS_PATH, 'https://team.internal'), {
          method: 'POST',
          headers: {
            [TEAM_CALLER_HEADER]: callerHeader({
              userId,
              orgId: org.id,
              role: 'owner',
            }),
          },
        }),
      )
      .catch(() => undefined);
  }
  return json({ organization_id: org.id });
}

/** The caller's (or, `org`, everyone's) team rows dropped from `orgId`. */
export async function purgeInTeam(
  teamFor: TeamFor,
  origin: string,
  userId: string,
  orgId: string,
  scope: 'user' | 'org',
): Promise<void> {
  const res = await teamFor(orgId).fetch(
    new Request(new URL(PURGE_PATH, origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [TEAM_CALLER_HEADER]: callerHeader({ userId, orgId, role: null }),
      },
      body: JSON.stringify({ scope }),
    }),
  );
  if (!res.ok) {
    throw new CloudError(500, 'cloud.internal', 'the team store failed');
  }
}

/** The caller header inside the DO; null when absent or malformed. */
export function readTeamCaller(
  header: string | null,
): { userId: string; orgId: string; role: string | null } | null {
  if (!header) return null;
  try {
    const c = JSON.parse(header) as Record<string, unknown>;
    if (typeof c.userId !== 'string' || typeof c.orgId !== 'string')
      return null;
    return {
      userId: c.userId,
      orgId: c.orgId,
      role: typeof c.role === 'string' ? c.role : null,
    };
  } catch {
    return null;
  }
}
