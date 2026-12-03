/**
 * Which providers are on (docs/automation.md "Secrets and setup"): one
 * whose secrets are all set; the others answer `404 cloud.not_found` on
 * their routes while the rest works.
 *
 * TODO(automation-triggers): register the github/, linear/ and slack/
 * slices' factories in `PROVIDER_FACTORIES`.
 */
import { githubProvider } from './github';
import { linearProvider } from './linear';
import { slackProvider } from './slack';
import type { Provider, ProviderId } from './types';

/** The env vars and secrets each provider needs. */
export const PROVIDER_SECRETS: Record<ProviderId, readonly string[]> = {
  github: [
    'GITHUB_APP_ID',
    'GITHUB_APP_SLUG',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_WEBHOOK_SECRET',
  ],
  linear: ['LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_WEBHOOK_SECRET'],
  slack: ['SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_SIGNING_SECRET'],
};

export type ProviderFactories = Partial<Record<ProviderId, () => Provider>>;

/** The providers' implementations (other slices). */
export const PROVIDER_FACTORIES: ProviderFactories = {
  github: () => githubProvider(),
  linear: () => linearProvider(),
  slack: () => slackProvider(),
};

/**
 * Optional vars providers read, not required to turn one on: the API
 * origin for OAuth redirects, and the GitHub App's OAuth client (the
 * installer check on connect runs only with it).
 */
export const PROVIDER_OPTIONAL = [
  'AUTOMATION_PUBLIC_ORIGIN',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
] as const;

/** Every provider env var, for `ProviderContext.env`. */
export function providerEnv(
  env: Record<string, unknown>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const names of [...Object.values(PROVIDER_SECRETS), PROVIDER_OPTIONAL]) {
    for (const n of names) {
      const v = env[n];
      out[n] = typeof v === 'string' ? v : undefined;
    }
  }
  return out;
}

/** The providers whose secrets are all set. */
export function providersFor(
  env: Record<string, unknown>,
  factories: ProviderFactories = PROVIDER_FACTORIES,
): Map<ProviderId, Provider> {
  const out = new Map<ProviderId, Provider>();
  for (const id of Object.keys(PROVIDER_SECRETS) as ProviderId[]) {
    const make = factories[id];
    const ready = PROVIDER_SECRETS[id].every(
      (n) => typeof env[n] === 'string' && env[n] !== '',
    );
    if (make && ready) out.set(id, make());
  }
  return out;
}
