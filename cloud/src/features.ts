/**
 * The cloud's feature flags (docs/cloud-launch.md "Flags"): Worker vars,
 * each `"1"` to turn it on, anything else (unset included) off. Off means
 * today's product: the feature's routes answer 404 (`GET /v1/team/state`
 * answers `{team: false}`), nothing of it reaches a client, and no call
 * goes to Stripe, the GitHub App, Linear or Slack for it.
 *
 * ```text
 * CLOUD_SPACES        cloud device, containers, vault + container routes
 * PLANS_BILLING       /v1/plan, /v1/plans/catalog, /v1/billing/*, the
 *                     relay's plan limits, every Stripe call
 * AUTOMATION_ENABLED  /v1/automation/*, the cron tick, the automation device
 * TEAM                /v1/team/*, the team member cap on cloud starts
 * ```
 */
export interface FeatureEnv {
  CLOUD_SPACES?: string;
  PLANS_BILLING?: string;
  /** Not `AUTOMATION`: that name is the directory's DO binding. */
  AUTOMATION_ENABLED?: string;
  TEAM?: string;
}

export interface Features {
  cloud_spaces: boolean;
  plans_billing: boolean;
  automation: boolean;
  team: boolean;
}

export const flagOn = (v: string | undefined): boolean => v?.trim() === '1';

export function featuresOf(env: FeatureEnv): Features {
  return {
    cloud_spaces: flagOn(env.CLOUD_SPACES),
    plans_billing: flagOn(env.PLANS_BILLING),
    automation: flagOn(env.AUTOMATION_ENABLED),
    team: flagOn(env.TEAM),
  };
}

/** Every feature on (tests that build their own deps). */
export const ALL_FEATURES: Features = {
  cloud_spaces: true,
  plans_billing: true,
  automation: true,
  team: true,
};
