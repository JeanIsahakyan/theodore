/**
 * `Plans`: one Durable Object per `org_id` (`idFromName`), SQLite-backed.
 * Holds the org's subscription, metering ledger and leases (store.ts) and
 * answers the entitlements logic (entitlements.ts). Separate from OrgHub on
 * purpose: the hub may lose its storage (docs/fleet.md "Hub reset"), the
 * ledger must not.
 *
 * ```text
 * Worker (plansClient) ─▶ POST /entitlements {orgId, nowMs, canManageBilling?} ─▶ Entitlements
 *                      ─▶ POST /can-start CanStartInput ─▶ CanStartResult
 *                      ─▶ POST /usage UsageInput ─▶ UsageResult
 *                      ─▶ GET  /subscription ─▶ Subscription | null
 *                      ─▶ PUT  /subscription Subscription ─▶ { ok }
 *                      ─▶ POST /event-seen {eventId, nowMs} ─▶ { first }
 *                      ─▶ GET  /overage ─▶ { minutes, upToMs }
 *                      ─▶ POST /overage {upToMs} ─▶ { ok }
 * bad input ─▶ 400 plan.bad_request; unknown path ─▶ 404 plan.not_found
 * ```
 *
 * Every answer is one object call with no I/O but SQLite between its reads
 * and writes, so two `can-start`s never both take the last slot.
 * Not reachable from the internet: only the Worker holds the binding.
 */
import { CloudError, errorResponse } from '../errors';
import {
  telemetryFor,
  type Telemetry,
  type TelemetryEnv,
} from '../telemetry/cloud';
import { billingConfig, type BillingEnv } from '../billing/config';
import { reportOverage } from '../billing/metering';
import { StripeClient, type StripeApi } from '../billing/stripe';
import { EntitlementsService } from './entitlements';
import { SqliteStore } from './sqlite-store';
import {
  asBody,
  int,
  parseCanStart,
  parseSubscription,
  parseUsage,
  PLANS_PATHS,
  str,
} from './wire';

export type PlansEnv = TelemetryEnv & BillingEnv;

/** Overage goes to Stripe's meter at most this often per org (the alarm). */
export const OVERAGE_REPORT_MS = 3_600_000;
/** A failed report tries again after this. */
const OVERAGE_RETRY_MS = 15 * 60_000;

/** Whether the Worker's `PLANS_ENFORCE` turns the relay's plan limits on. */
export const plansEnforced = (env: { PLANS_ENFORCE?: string }) =>
  env.PLANS_ENFORCE?.trim().toLowerCase() === 'on';

const ok = (body: unknown) => Response.json(body);

export class Plans implements DurableObject {
  private store: SqliteStore;
  private service: EntitlementsService;
  private telemetry: Telemetry;

  constructor(
    private ctx: DurableObjectState,
    private env: PlansEnv,
    /** Tests inject a fake; absent: a `StripeClient` when billing is set. */
    private stripe?: StripeApi,
  ) {
    ctx.storage.sql
      .exec(
        'CREATE TABLE IF NOT EXISTS plans_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
      )
      .toArray();
    this.telemetry = telemetryFor(env);
    this.store = new SqliteStore({
      exec: (q, ...b) =>
        ctx.storage.sql.exec(q, ...b).toArray() as Record<string, unknown>[],
    });
    this.service = new EntitlementsService(this.store, {
      // Cloud spaces are new, metered compute: nothing free today, so
      // canStart / usage always enforce. PLANS_ENFORCE gates only the
      // relay limits that exist today (devices, history, files: fleet/).
      enforce: true,
      now: () => Date.now(),
      log: this.telemetry.log.child({ component: 'plans' }),
    });
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.serve(request);
    } catch (e) {
      if (e instanceof CloudError) return errorResponse(e);
      this.telemetry.log.exception('plans failed', e, {
        code: 'plan.internal',
      });
      return errorResponse(
        new CloudError(500, 'plan.internal', 'internal error'),
      );
    } finally {
      this.ctx.waitUntil(this.telemetry.flush());
    }
  }

  private async body(request: Request) {
    try {
      return asBody(await request.json());
    } catch (e) {
      if (e instanceof CloudError) throw e;
      throw new CloudError(400, 'plan.bad_request', 'body is not JSON');
    }
  }

  private async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const s = this.service;
    switch (route) {
      case `POST ${PLANS_PATHS.entitlements}`: {
        const b = await this.body(request);
        return ok(
          await s.entitlements(
            str(b, 'orgId'),
            int(b, 'nowMs'),
            b['canManageBilling'] === true,
          ),
        );
      }
      case `POST ${PLANS_PATHS.canStart}`:
        return ok(await s.canStart(parseCanStart(await this.body(request))));
      case `POST ${PLANS_PATHS.usage}`: {
        const input = parseUsage(await this.body(request));
        const result = await s.usage(input);
        if (result.overageMinutes > 0) await this.scheduleOverage(input.orgId);
        return ok(result);
      }
      case `POST ${PLANS_PATHS.memberMinutes}`: {
        const b = await this.body(request);
        return ok({
          minutes: await s.memberMinutes(
            str(b, 'orgId'),
            str(b, 'userId'),
            int(b, 'nowMs'),
          ),
        });
      }
      case `GET ${PLANS_PATHS.subscription}`: {
        const orgId = url.searchParams.get('orgId') ?? '';
        if (orgId === '') {
          throw new CloudError(400, 'plan.bad_request', 'orgId is required');
        }
        return ok(await this.store.subscription(orgId));
      }
      case `PUT ${PLANS_PATHS.subscription}`:
        await this.store.putSubscription(
          parseSubscription(await this.body(request)),
        );
        return ok({ ok: true });
      case `POST ${PLANS_PATHS.eventSeen}`: {
        const b = await this.body(request);
        const first = await this.store.markEventSeen(
          str(b, 'eventId'),
          int(b, 'nowMs'),
        );
        return ok({ first });
      }
      case `GET ${PLANS_PATHS.overage}`:
        return ok(
          await this.store.unreportedOverage(
            url.searchParams.get('orgId') ?? '',
          ),
        );
      case `POST ${PLANS_PATHS.overage}`: {
        const b = await this.body(request);
        await this.store.markOverageReported(str(b, 'orgId'), int(b, 'upToMs'));
        return ok({ ok: true });
      }
      default:
        throw new CloudError(404, 'plan.not_found', 'no such plans route');
    }
  }

  /**
   * Overage minutes exist: report them within the hour (the alarm), only
   * when billing is configured. The org id is kept for the alarm.
   */
  private async scheduleOverage(orgId: string) {
    if (!billingConfig(this.env)) return;
    this.ctx.storage.sql
      .exec(
        "INSERT OR REPLACE INTO plans_meta (k, v) VALUES ('org_id', ?)",
        orgId,
      )
      .toArray();
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + OVERAGE_REPORT_MS);
    }
  }

  /** The alarm: unreported overage ─▶ Stripe meter event (metering.ts). */
  async alarm(): Promise<void> {
    const cfg = billingConfig(this.env);
    const row = this.ctx.storage.sql
      .exec("SELECT v FROM plans_meta WHERE k = 'org_id'")
      .toArray()[0] as { v?: string } | undefined;
    if (!cfg || !row?.v) return;
    try {
      await reportOverage(row.v, cfg, {
        store: this.store,
        stripe: this.stripe ?? new StripeClient(cfg.secretKey),
      });
    } catch (e) {
      this.telemetry.log.exception('overage report failed', e, {
        code: 'billing.stripe',
      });
      await this.ctx.storage.setAlarm(Date.now() + OVERAGE_RETRY_MS);
    } finally {
      await this.telemetry.flush();
    }
  }
}
