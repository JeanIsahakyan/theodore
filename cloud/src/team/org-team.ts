/**
 * `OrgTeam`: one Durable Object per `org_id` (`idFromName`), a thin shell
 * over [`Team`] and its SQLite. Not reachable from the internet: only the
 * Worker holds the binding and builds the caller header itself.
 *
 * ```text
 * Worker ─▶ fetch + x-theodore-team-caller ─▶ Team.serve
 * audit write / mark done ─▶ schedule(now + 1 day): set only when no alarm is
 * alarm ─▶ Team.prune ─▶ rows still waiting? setAlarm(now + 1 day) : none
 * purge {scope: org} ─▶ every row, the alarm deleted
 * ```
 *
 * The next alarm is always set explicitly, a day out (never "as soon as
 * possible"), so nothing can wake the object in a tight loop (the hub's
 * 2026-11 alarm loop).
 */
import { WorkosClient } from '../workos';
import { telemetryFor, type TelemetryEnv } from '../telemetry/cloud';
import { plansTeamPlans, type TeamPlansEnv } from './plans';
import { readTeamCaller, TEAM_CALLER_HEADER } from './route';
import { DAY_MS, Team } from './team';

export interface OrgTeamEnv extends TeamPlansEnv, TelemetryEnv {
  WORKOS_API_KEY: string;
  WORKOS_API_BASE?: string;
}

export class OrgTeam implements DurableObject {
  private team: Team;

  constructor(
    private ctx: DurableObjectState,
    env: OrgTeamEnv,
  ) {
    const sql = {
      exec: (q: string, ...b: (string | number | null)[]) =>
        ctx.storage.sql.exec(q, ...b).toArray() as Record<string, unknown>[],
    };
    this.team = new Team({
      sql,
      now: () => Date.now(),
      workos: new WorkosClient(
        env.WORKOS_API_KEY,
        env.WORKOS_API_BASE ?? 'https://api.workos.com',
      ),
      plans: plansTeamPlans(env, {
        onError: (e) => {
          const t = telemetryFor(env);
          t.log.exception('seat sync failed', e, { code: 'team.seats_failed' });
          ctx.waitUntil(t.flush());
        },
      }),
      schedule: (at) => this.schedule(at),
      cancelAlarm: () => ctx.storage.deleteAlarm(),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const caller = readTeamCaller(request.headers.get(TEAM_CALLER_HEADER));
    if (!caller) return new Response('no caller', { status: 400 });
    return this.team.serve(caller, request);
  }

  async alarm() {
    const next = this.team.prune();
    if (next !== null)
      await this.ctx.storage.setAlarm(Math.max(next, Date.now() + DAY_MS));
  }

  /** Sets the alarm only when none is set: at most one a day. */
  private async schedule(at: number) {
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 60_000));
  }
}
