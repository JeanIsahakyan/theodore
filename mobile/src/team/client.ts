/**
 * The Team plan's reads from the cloud (docs/team.md, `/v1/team/*`), with
 * the session's access token, like `GET /v1/orgs` (`src/auth/workos.ts`).
 *
 * ```text
 * state(token, rev?) ─▶ GET /v1/team/state  If-None-Match: "<rev>"
 *                       200 ─▶ TeamState | {team:false}    304 ─▶ 'unchanged'
 * members(token)     ─▶ GET /v1/team/members ─▶ {members, invites, seats}
 * audit(token, q)    ─▶ GET /v1/team/audit?from&to&user&cursor&limit
 * a refusal          ─▶ TeamError {status, code, message, upgradeUrl}
 *                       402 plan.limit_reached · 403 team.no_org |
 *                       team.personal_org | team.forbidden
 * ```
 *
 * The ETag is the state's `rev` (`"<rev>"`), so the cached copy's rev is
 * the validator: no response header has to be readable (CORS on the web).
 */
import type { HttpFetch } from '../auth/workos';
import { parseAudit, parseMembers, parseTeamState } from './parse';
import type {
  AuditAnswer,
  AuditQuery,
  MembersAnswer,
  TeamStateAnswer,
} from './types';

export class TeamError extends Error {
  constructor(
    /** HTTP status; 0: the request didn't get an answer. */
    readonly status: number,
    /** The cloud's code (`plan.limit_reached`), `network`, or `protocol`. */
    readonly code: string,
    message: string,
    /** 402: where the plan is bought (the web). */
    readonly upgradeUrl: string | null = null,
  ) {
    super(message);
    this.name = 'TeamError';
  }
}

export const isTeamError = (e: unknown): e is TeamError =>
  e instanceof TeamError;

/** No Team plan (402 `plan.limit_reached`). */
export const isNoPlan = (e: unknown): e is TeamError =>
  isTeamError(e) && e.status === 402 && e.code === 'plan.limit_reached';

export interface TeamApi {
  /** `rev`: the cached state's; `'unchanged'` when the cloud says 304. */
  state(
    token: string,
    rev?: number | null,
  ): Promise<TeamStateAnswer | 'unchanged'>;
  members(token: string): Promise<MembersAnswer>;
  audit(token: string, query?: AuditQuery): Promise<AuditAnswer>;
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function refusal(status: number, path: string, text: string): TeamError {
  const v = parse(text) as { error?: Record<string, unknown> } | null;
  const err = v && typeof v === 'object' ? v.error : undefined;
  const code = typeof err?.code === 'string' ? err.code : null;
  if (!code)
    return new TeamError(status, 'protocol', `${path} failed (${status})`);
  const message =
    typeof err?.message === 'string' ? err.message.slice(0, 200) : code;
  const upgrade =
    typeof err?.upgrade_url === 'string' && /^https:\/\//.test(err.upgrade_url)
      ? err.upgrade_url
      : null;
  return new TeamError(status, code, message, upgrade);
}

export function createTeamApi(cloudUrl: string, fetch: HttpFetch): TeamApi {
  const base = cloudUrl.replace(/\/+$/, '');

  const get = async (
    path: string,
    token: string,
    extra: Record<string, string> = {},
  ): Promise<{ status: number; body: unknown }> => {
    if (!base) throw new TeamError(0, 'config', 'no Theodore cloud configured');
    let status: number;
    let text: string;
    try {
      const res = await fetch(`${base}/${path}`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...extra,
        },
      });
      status = res.status;
      text = status === 304 ? '' : await res.text();
    } catch (e) {
      throw new TeamError(
        0,
        'network',
        `${path}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200),
      );
    }
    if (status === 304) return { status, body: null };
    if (status >= 200 && status < 300) return { status, body: parse(text) };
    if (status >= 500 || status === 429)
      throw new TeamError(status, 'network', `${path} failed (${status})`);
    throw refusal(status, path, text);
  };

  const shape = <T>(v: T | null, what: string): T => {
    if (v === null) throw new TeamError(200, 'protocol', `decode ${what}`);
    return v;
  };

  return {
    async state(token, rev) {
      const r = await get(
        'v1/team/state',
        token,
        rev != null ? { 'if-none-match': `"${rev}"` } : {},
      );
      if (r.status === 304) return 'unchanged';
      return shape(parseTeamState(r.body), 'team state');
    },
    async members(token) {
      const r = await get('v1/team/members', token);
      return shape(parseMembers(r.body), 'team members');
    },
    async audit(token, query = {}) {
      const q = new URLSearchParams();
      if (query.from != null) q.set('from', String(query.from));
      if (query.to != null) q.set('to', String(query.to));
      if (query.user) q.set('user', query.user);
      if (query.cursor) q.set('cursor', query.cursor);
      if (query.limit != null)
        q.set('limit', String(Math.min(Math.max(1, query.limit), 500)));
      const qs = q.toString();
      const r = await get(`v1/team/audit${qs ? `?${qs}` : ''}`, token);
      return shape(parseAudit(r.body), 'team audit');
    },
  };
}
