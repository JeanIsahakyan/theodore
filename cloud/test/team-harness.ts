// Team without the Workers runtime: a `Team` per org over node:sqlite, a
// fake clock, a fake WorkOS and fake plans, reached through the real
// Worker `handle` with signed tokens.
import { DatabaseSync } from 'node:sqlite';
import { verifyAccessToken } from '../src/auth';
import { handle, type Deps } from '../src/index';
import type { TeamPlans } from '../src/team/plans';
import {
  readTeamCaller,
  TEAM_CALLER_HEADER,
  type TeamFor,
} from '../src/team/route';
import { Team } from '../src/team/team';
import { FakeWorkos } from './fake-workos';
import { API, CLIENT, signer } from './keys';

export const T0 = 1_800_000_000_000;
export const ORIGIN = 'https://cloud.test';
export const WEB = 'https://web.test';
export const ORG = 'org_acme';
export const PERSONAL = 'org_personal';
export const OWNER = 'user_owner';
export const ADMIN = 'user_admin';
export const MEMBER = 'user_member';
export const OUTSIDER = 'user_out';

const keysP = signer();

export class TeamHarness {
  now = T0;
  workos = new FakeWorkos();
  dbs = new Map<string, DatabaseSync>();
  teams = new Map<string, Team>();
  /** Orgs with team on (fake plans). */
  enabled = new Set<string>([ORG]);
  seatsReported: Array<[string, number]> = [];
  minutes = new Map<string, number>();
  /** The alarm as `schedule` / `cancelAlarm` left it. */
  alarm: number | null = null;
  /** The store fails (account deletion). */
  failing = false;

  plans: TeamPlans = {
    team: async (org) => ({
      enabled: this.enabled.has(org),
      seats: 5,
      upgradeUrl: 'https://theodore.test/upgrade',
    }),
    seatsChanged: async (org, n) => {
      this.seatsReported.push([org, n]);
    },
    memberMinutes: async (_org, user) => this.minutes.get(user) ?? 0,
  };

  constructor() {
    this.workos.orgs.push(
      { id: ORG, name: 'Acme' },
      { id: PERSONAL, name: 'Personal', external_id: `personal:${OWNER}` },
    );
    this.workos.addMembership(OWNER, ORG, 'owner');
    this.workos.addMembership(ADMIN, ORG, 'admin');
    this.workos.addMembership(MEMBER, ORG, 'member');
    this.workos.addMembership(OWNER, PERSONAL, 'admin');
    this.workos.users.set(OWNER, {
      id: OWNER,
      email: 'owner@acme.test',
      first_name: 'Olga',
      last_name: 'Owner',
    });
  }

  team(org: string): Team {
    let t = this.teams.get(org);
    if (!t) {
      const db = new DatabaseSync(':memory:');
      this.dbs.set(org, db);
      t = new Team({
        sql: { exec: (q, ...b) => db.prepare(q).all(...b) },
        now: () => this.now,
        workos: this.workos,
        plans: this.plans,
        schedule: async (at) => {
          if (this.alarm === null) this.alarm = at;
        },
        cancelAlarm: async () => {
          this.alarm = null;
        },
      });
      this.teams.set(org, t);
    }
    return t;
  }

  rows(org: string, query: string) {
    this.team(org);
    return this.dbs.get(org)!.prepare(query).all();
  }

  teamFor: TeamFor = (org) => ({
    fetch: async (req) => {
      if (this.failing) return new Response('down', { status: 500 });
      const caller = readTeamCaller(req.headers.get(TEAM_CALLER_HEADER));
      if (!caller) return new Response('no caller', { status: 400 });
      return this.team(org).serve(caller, req);
    },
  });

  async deps(): Promise<Deps> {
    const { keys } = await keysP;
    return {
      workos: this.workos,
      clientId: CLIENT,
      apiBase: API,
      verify: (t) =>
        verifyAccessToken(t, { apiBase: API, clientId: CLIENT, keys }),
      team: this.teamFor,
    };
  }

  /** A token for `user` in `org` (default Acme) with `role` (default WorkOS's). */
  async token(
    user: string,
    o: { org?: string | null; role?: string | null } = {},
  ): Promise<string> {
    const { sign } = await keysP;
    const org = o.org === undefined ? ORG : o.org;
    const role =
      o.role === undefined
        ? (this.workos.memberships_.find(
            (m) => m.user_id === user && m.organization_id === org,
          )?.role?.slug ?? null)
        : o.role;
    return sign({
      sub: user,
      ...(org ? { org_id: org } : {}),
      ...(role ? { role } : {}),
    });
  }

  /** A request through the Worker as `user`. */
  async call(
    user: string | null,
    method: string,
    path: string,
    body?: unknown,
    o: {
      org?: string | null;
      role?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...o.headers };
    if (user) headers.authorization = `Bearer ${await this.token(user, o)}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const deps = await this.deps();
    return handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      () => deps,
      [WEB],
    );
  }

  /** `call`, then the JSON body (asserting nothing). */
  async json<T = Record<string, unknown>>(
    user: string,
    method: string,
    path: string,
    body?: unknown,
    o: { org?: string | null; role?: string | null } = {},
  ): Promise<{ status: number; body: T }> {
    const r = await this.call(user, method, path, body, o);
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as T };
  }
}

export const errCode = async (r: Response) =>
  ((await r.json()) as { error: { code: string } }).error.code;
