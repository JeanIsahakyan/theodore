/** Theodore Cloud as the pickers and Devices show it (docs/cloud-spaces.md
 *  "Desktop and phone"): pure rules, no React. */
import type {
  CloudSecretKind,
  FleetCloudMachine,
  FleetCloudOffer,
  FleetDevice,
  FleetMachineSize,
} from '../../gen/contract';

/** The cloud device: one per account and organization. */
export const isCloud = (d: Pick<FleetDevice, 'kind'>): boolean =>
  d.kind === 'cloud';

export const CLOUD_NAME = 'Theodore Cloud';
export const CLOUD_SUBTITLE = "Runs spaces in Theodore's cloud";

/** Shown wherever the cloud device is trusted, like Claude via cloud's. */
export const CLOUD_TRUST_WARNING =
  "Its key is held by the Theodore cloud. Trust it to run spaces there; it can't reach this computer's spaces.";

export const MACHINE_LABEL: Record<FleetMachineSize, string> = {
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

/** The plan a size needs (docs/cloud-spaces.md "Machines and plans"). */
export const MACHINE_PLAN: Record<FleetMachineSize, string> = {
  small: 'Free',
  standard: 'Pro',
  large: 'Team',
};

/** "½ vCPU · 4 GiB memory · 8 GB disk". */
export function machineSpecs(m: FleetCloudMachine): string {
  const cpu =
    m.cpu_millis === 500
      ? '½'
      : String(Math.round(m.cpu_millis / 100) / 10).replace(/\.0$/, '');
  const mem = String(Math.round((m.memory_mib / 1024) * 10) / 10).replace(
    /\.0$/,
    '',
  );
  return `${cpu} vCPU · ${mem} GiB memory · ${m.disk_gib} GB disk`;
}

/** Minutes as hours with one decimal: 126 → "2.1". */
export const hours = (minutes: number): string => (minutes / 60).toFixed(1);

/** "Uses cloud hours · 2.1 of 40.0 h used this month · 1 of 5 running";
 *  without an included amount: "… · 2.1 h used this month · …". */
export function cloudHint(o: FleetCloudOffer): string {
  const used =
    o.minutes_included > 0
      ? `${hours(o.minutes_used)} of ${hours(o.minutes_included)} h`
      : `${hours(o.minutes_used)} h`;
  return `Uses cloud hours · ${used} used this month · ${o.running} of ${o.parallel_limit} running`;
}

/** The size a start picks first: the first one the plan allows. */
export function defaultMachine(
  o: FleetCloudOffer | null | undefined,
): FleetMachineSize | null {
  return o?.machines.find((m) => m.allowed)?.size ?? null;
}

/** "Free", "Pro", "Team" from the offer's plan word. */
export const planLabel = (plan: string): string =>
  plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : '';

/** The cloud device still to trust: "Set up Theodore Cloud" in the
 *  pickers. */
export function cloudToSetUp(
  devices: readonly FleetDevice[],
): FleetDevice | null {
  return devices.find((d) => isCloud(d) && !d.trusted) ?? null;
}

/** Settings → Cloud's agents, in order. */
export const CLOUD_AGENTS: readonly {
  id: string;
  label: string;
  kinds: readonly CloudSecretKind[];
}[] = [
  { id: 'claude', label: 'Claude', kinds: ['api_key', 'oauth_token'] },
  { id: 'codex', label: 'Codex', kinds: ['api_key'] },
  { id: 'gemini', label: 'Gemini', kinds: ['api_key'] },
];

export const SECRET_KIND_LABEL: Record<CloudSecretKind, string> = {
  api_key: 'API key',
  oauth_token: 'Subscription token (claude setup-token)',
};

/** A vault error, said plainly; the code picks the words. */
export function cloudErrorText(raw: string): string {
  if (raw.includes('cloud.unauthorized'))
    return 'The cloud didn’t accept your sign-in. Sign in again, then retry.';
  if (raw.includes('cloud.bad_request'))
    return 'The cloud didn’t accept that key or token. Check it and paste it again.';
  if (raw.includes('cloud.config'))
    return 'Cloud spaces aren’t set up on this Theodore cloud yet.';
  return raw;
}
