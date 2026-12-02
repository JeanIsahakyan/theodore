/**
 * The automation device's side of the org's `OrgHub`: what the directory
 * and the Worker call there, over `POST /automation/rpc` (rpc.ts), with
 * the caller header the hub reads on every request.
 *
 * ```text
 * Directory ─▶ hubClient(org).dispatch / send / stop / poke ─┐
 * Worker    ─▶ hubClient(org).card / trust ──────────────────┼─▶ OrgHub ─▶ hubApi(device)
 * ```
 */
import { CloudError } from '../errors';
import type { FleetCaller } from '../fleet/hub';
import { CALLER_HEADER } from '../fleet/route';
import type { AutomationDevice } from './device';
import type {
  AutomationDeviceApi,
  AutomationHub,
  DeviceCard,
  DispatchInput,
} from './ports';
import { remote, type FetchTarget, type Remote } from './rpc';

export const AUTOMATION_HUB_PATH = '/automation/rpc';

/** What the hub answers on AUTOMATION_HUB_PATH. */
export const HUB_CALLS = [
  'dispatch',
  'send',
  'stop',
  'poke',
  'card',
  'trust',
  'untrust',
] as const;

export type HubApi = AutomationHub & AutomationDeviceApi;

/**
 * The calls, served by the org's automation device for the header's
 * caller only: the org and user in the arguments must be the caller's.
 */
export function hubApi(device: AutomationDevice, caller: FleetCaller): HubApi {
  const mine = (org: string, user?: string) => {
    if (
      org !== caller.orgId ||
      (user !== undefined && user !== caller.userId)
    ) {
      throw new CloudError(403, 'cloud.forbidden', 'not this caller’s');
    }
  };
  return {
    dispatch: async (input) => {
      mine(input.org_id, input.user_id);
      return device.dispatch(input);
    },
    send: async (org, user, run, text) => {
      mine(org, user);
      return device.sendText(org, user, run, String(text ?? ''));
    },
    stop: async (org, user, run) => {
      mine(org, user);
      return device.stop(org, user, run);
    },
    poke: async (org) => {
      mine(org);
      return device.poke();
    },
    card: async (org, user) => {
      mine(org, user);
      return device.card(org, user);
    },
    trust: async (org, user, d, fp) => {
      mine(org, user);
      return device.trust(org, user, String(d ?? ''), String(fp ?? ''));
    },
    untrust: async (org, user, d) => {
      mine(org, user);
      return device.untrust(user, String(d ?? ''));
    },
  };
}

/** The org's hub for (org, user), as `remote` calls it. */
function hubFor(
  stubFor: (org: string) => FetchTarget,
  org: string,
  user: string,
): Remote<HubApi> {
  const caller: FleetCaller = { userId: user, orgId: org, expMs: 0 };
  return remote<HubApi>(stubFor(org), AUTOMATION_HUB_PATH, {
    [CALLER_HEADER]: JSON.stringify(caller),
  });
}

/** Reaches each org's hub through `stubFor` (the ORG_HUB namespace). */
export function hubClient(stubFor: (org: string) => FetchTarget): HubApi {
  return {
    dispatch: (i: DispatchInput) =>
      hubFor(stubFor, i.org_id, i.user_id).dispatch(i),
    send: (org, user, run, text) =>
      hubFor(stubFor, org, user).send(org, user, run, text),
    stop: (org, user, run) => hubFor(stubFor, org, user).stop(org, user, run),
    poke: (org) => hubFor(stubFor, org, '').poke(org),
    card: (org, user): Promise<DeviceCard> =>
      hubFor(stubFor, org, user).card(org, user),
    trust: (org, user, d, fp) =>
      hubFor(stubFor, org, user).trust(org, user, d, fp),
    untrust: (org, user, d) => hubFor(stubFor, org, user).untrust(org, user, d),
  };
}
