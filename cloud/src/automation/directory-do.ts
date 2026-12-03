/**
 * `AutomationDirectory`: the one Durable Object (named "global") that holds
 * the automation's connections, identities, repos, deliveries, runs and
 * schedules; a thin shell over [`Directory`]. The Worker, the cron handler
 * and the org hubs call it over `POST /rpc` (rpc.ts).
 *
 * ```text
 * Worker routes ──remote(DIRECTORY_PATH)──▶ Directory (DIRECTORY_CALLS)
 * scheduled ─────────────── tick ─────────▶ Directory ─▶ OrgHub(org) dispatch / poke
 * OrgHub automation device ── report ─────▶ Directory ─▶ Provider.report
 * ```
 */
import { featuresOf, type FeatureEnv } from '../features';
import {
  telemetryFor,
  type Telemetry,
  type TelemetryEnv,
} from '../telemetry/cloud';
import { Directory } from './directory';
import { hubClient } from './org';
import type { PlansBindings } from '../plans/client';
import { plansEntitlements } from './ports';
import { providerEnv, providersFor } from './providers';
import { remote, serve, type FetchTarget, type Remote } from './rpc';

export const DIRECTORY_PATH = '/rpc';
/** The directory's one instance. */
export const DIRECTORY_NAME = 'global';

/** What the directory answers over DIRECTORY_PATH. */
export const DIRECTORY_CALLS = [
  'connection',
  'trigger',
  'report',
  'tick',
  'status',
  'recordIdentity',
  'link',
  'saveConnection',
  'updateSecret',
  'removeConnection',
  'repos',
  'putRepo',
  'schedules',
  'createSchedule',
  'updateSchedule',
  'deleteSchedule',
  'runs',
  'stopRun',
  'purgeUser',
  'purgeOrg',
] as const;

export type DirectoryApi = Pick<Directory, (typeof DIRECTORY_CALLS)[number]>;

export interface AutomationEnv extends TelemetryEnv, PlansBindings, FeatureEnv {
  /** Wraps provider secrets and automation device keys; absent: off. */
  AUTOMATION_KEY_WRAP?: string;
  AUTOMATION?: DurableObjectNamespace;
  ORG_HUB?: DurableObjectNamespace;
  WEB_ORIGINS?: string;
}

/** The app's origin for links: the first web origin, else production's. */
export function appUrlOf(webOrigins: string | undefined): string {
  const first = (webOrigins ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .find((o) => o.startsWith('https://'));
  return first ?? 'https://app.theodore.cloud';
}

/** The directory, called from anywhere that holds the binding. */
export function directoryClient(
  ns: DurableObjectNamespace,
): Remote<DirectoryApi> {
  const stub: FetchTarget = ns.get(ns.idFromName(DIRECTORY_NAME));
  return remote<DirectoryApi>(stub, DIRECTORY_PATH);
}

export class AutomationDirectory implements DurableObject {
  private directory: Directory | null;
  private telemetry: Telemetry;

  constructor(
    private ctx: DurableObjectState,
    env: AutomationEnv & Record<string, unknown>,
  ) {
    this.telemetry = telemetryFor(env);
    const log = this.telemetry.log.child({ component: 'automation' });
    const hubs = env.ORG_HUB;
    this.directory =
      env.AUTOMATION_KEY_WRAP && hubs && featuresOf(env).automation
        ? new Directory({
            sql: {
              exec: (q: string, ...b: (string | number | null)[]) =>
                ctx.storage.sql.exec(q, ...b).toArray() as Record<
                  string,
                  unknown
                >[],
            },
            now: () => Date.now(),
            secret: env.AUTOMATION_KEY_WRAP,
            providers: providersFor(env),
            providerEnv: providerEnv(env),
            fetch: (input, init) => fetch(input, init),
            entitlements: plansEntitlements(env),
            hub: hubClient((org) => hubs.get(hubs.idFromName(org))),
            appUrl: appUrlOf(env.WEB_ORIGINS),
            log: (event, fields) => log.info(event, fields),
          })
        : null;
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (
        !this.directory ||
        request.method !== 'POST' ||
        path !== DIRECTORY_PATH
      ) {
        return Response.json(
          { error: { status: 404, code: 'cloud.not_found', message: 'off' } },
          { status: 404 },
        );
      }
      return await serve(this.directory, DIRECTORY_CALLS, request);
    } finally {
      this.ctx.waitUntil(this.telemetry.flush());
    }
  }
}
