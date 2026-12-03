/**
 * The seams around the automation core: plans (`plansEntitlements`), cloud
 * spaces (the hub's `ensureCloudHost`, wired in OrgHub) and the calls between
 * the `AutomationDirectory` and the org's `OrgHub`.
 *
 * ```text
 * Directory ──dispatch / send / stop / poke──▶ AutomationHub (OrgHub: automation device)
 * automation device ──DeviceReport──▶ RunSink (the Directory) ──▶ Provider.report
 * Directory ──EntitlementsPort.automation──▶ plans
 * automation device ──CloudSpacesPort.ensureHost──▶ the hub's cloud device
 * ```
 */
import { flagOn, type FeatureEnv } from '../features';
import { plansClient, type PlansBindings } from '../plans/client';
import type {
  EntitlementsPort,
  RunOn,
  RunUpdate,
  RunView,
  SpaceSource,
} from './types';

/** Where people upgrade (docs/automation.md "Reporting back"). */
export const PRICING_URL = 'https://theodore.cloud/pricing';

/**
 * Plans: automation is the plan's `limits.automation` (Pro, Team) for the
 * org, the billing subject (src/plans/contract.ts); else the upgrade URL.
 * Without a `PLANS` binding every org is Free: off.
 */
export function plansEntitlements(
  env: PlansBindings & FeatureEnv,
  now: () => number = Date.now,
): EntitlementsPort {
  return {
    automation: async (org_id) => {
      // PLANS_BILLING off: nothing is sold, so no plan says no; the
      // AUTOMATION_ENABLED flag alone decides (src/features.ts).
      if (!flagOn(env.PLANS_BILLING)) return { allowed: true };
      const e = await plansClient(env, org_id).entitlements(org_id, now());
      return e.limits.automation
        ? { allowed: true }
        : { allowed: false, upgrade_url: e.upgradeUrl || PRICING_URL };
    },
  };
}

/** What a run asks the automation device to start. */
export interface DispatchInput {
  run_id: string;
  org_id: string;
  user_id: string;
  /** The `rs_` id chosen with the run (links work before it starts). */
  space: string;
  repo: string;
  task: string;
  run_on: RunOn;
  /** The computer chosen in the repo's settings, if any. */
  device_id: string | null;
  agent: string | null;
  model: string | null;
  source: SpaceSource;
}

export type DeviceRef = NonNullable<RunView['device']>;

export type DispatchResult =
  { ok: true; device: DeviceRef; space: string } | { ok: false; code: string };

export type SendResult = { ok: true } | { ok: false; code: string };

/** The automation device in one org's hub, as the directory reaches it. */
export interface AutomationHub {
  dispatch(input: DispatchInput): Promise<DispatchResult>;
  /** A follow-up message into the run's space. */
  send(
    org: string,
    user: string,
    run: string,
    text: string,
  ): Promise<SendResult>;
  stop(org: string, user: string, run: string): Promise<SendResult>;
  /** Reconnects the org's automation devices with live runs, reads what came. */
  poke(org: string): Promise<void>;
}

/** A milestone of a run, from the automation device. */
export interface DeviceReport {
  run_id: string;
  update: RunUpdate;
  /** The space it runs in, when it changed (a fallback start). */
  space?: string;
  device?: DeviceRef;
}

export interface RunSink {
  report(r: DeviceReport): Promise<void>;
}

/** What `/status` shows of the caller's automation device. */
export interface DeviceCard {
  id: string;
  name: string;
  fingerprint: string;
}

/** The automation device's user-facing calls (Worker routes). */
export interface AutomationDeviceApi {
  card(org: string, user: string): Promise<DeviceCard>;
  /** Pins a computer whose listed key has this fingerprint. */
  trust(
    org: string,
    user: string,
    device: string,
    fingerprint: string,
  ): Promise<{ device: string; name: string }>;
  /** Forgets a computer pinned through `trust` (cloud hosts stay). */
  untrust(org: string, user: string, device: string): Promise<void>;
}
