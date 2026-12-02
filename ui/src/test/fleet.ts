/** Fleet fixtures for tests. */
import type {
  FleetCloudOffer,
  FleetConfirm,
  FleetDevice,
  FleetQuestion,
  FleetRemoteSpace,
  FleetStatus,
  FleetTrustNeeded,
} from '../gen/contract';

export const device = (over: Partial<FleetDevice> = {}): FleetDevice => ({
  device_id: 'd2',
  name: 'Studio Mac',
  os: 'macos',
  kind: 'desktop',
  online: true,
  last_seen_ms: 0,
  projects: [
    { id: 'p1', name: 'app' },
    { id: 'p2', name: 'api' },
  ],
  accepts_remote: true,
  max_mode: 'edit',
  fingerprint: 'a1b2 c3d4 e5f6 0718 9abc def0 1234 5678',
  public_key: 'pk-studio-mac',
  trusted: false,
  this_device: false,
  delegated: false,
  delegation_live: false,
  agents: [],
  ...over,
});

export const thisDevice = (over: Partial<FleetDevice> = {}): FleetDevice =>
  device({
    device_id: 'd1',
    name: 'Laptop',
    fingerprint: '1111 2222 3333 4444 5555 6666 7777 8888',
    public_key: 'pk-laptop',
    this_device: true,
    projects: [],
    accepts_remote: false,
    ...over,
  });

export const status = (over: Partial<FleetStatus> = {}): FleetStatus => ({
  available: true,
  enabled: true,
  connected: true,
  device_id: 'd1',
  name: 'Laptop',
  fingerprint: '1111 2222 3333 4444 5555 6666 7777 8888',
  accept_remote: false,
  max_mode: 'edit',
  devices: [thisDevice(), device()],
  error: null,
  ...over,
});

export const question = (over: Partial<FleetQuestion> = {}): FleetQuestion => ({
  ask_id: 'ask1',
  space: 'rs_1',
  from: 'Studio Mac · fix login',
  questions: [
    {
      question: 'Which database?',
      options: ['sqlite', 'postgres'],
      multi: false,
    },
  ],
  via: 'active',
  ...over,
});

export const remoteSpace = (
  over: Partial<FleetRemoteSpace> = {},
): FleetRemoteSpace => ({
  space: 'rs_1',
  host_device: 'd2',
  host_name: 'Studio Mac',
  origin_device: 'd1',
  project_name: 'app',
  name: 'fix login',
  branch: 'fix-login',
  status: 'idle',
  mode: 'edit',
  depth: 0,
  parent: null,
  last_reply: null,
  question: null,
  hosted_here: false,
  local_space: null,
  error: null,
  ...over,
});

/** "Studio Mac wants to run spaces here": the key it asked with. */
export const trustNeeded = (
  over: Partial<FleetTrustNeeded> = {},
): FleetTrustNeeded => ({
  device_id: 'd2',
  device_name: 'Studio Mac',
  fingerprint: 'a1b2 c3d4 e5f6 0718 9abc def0 1234 5678',
  public_key: 'pk-studio-mac-asked',
  kind: 'desktop',
  ...over,
});

/** Claude via the cloud wants to start an Edit space in app. */
export const confirmRequest = (
  over: Partial<FleetConfirm> = {},
): FleetConfirm => ({
  id: 'req1',
  device_id: 'dm',
  device_name: 'Claude',
  action: 'start',
  mode: 'edit',
  project_name: 'app',
  space_name: null,
  local_space: null,
  text: 'Fix the login bug',
  // Five minutes from now: a prompt out of time is not shown.
  expires_at_ms: Date.now() + 300_000,
  ...over,
});

/** Theodore Cloud's offer: Free plan, small only. */
export const offer = (
  over: Partial<FleetCloudOffer> = {},
): FleetCloudOffer => ({
  machines: [
    {
      size: 'small',
      cpu_millis: 500,
      memory_mib: 4096,
      disk_gib: 8,
      allowed: true,
    },
    {
      size: 'standard',
      cpu_millis: 1000,
      memory_mib: 6144,
      disk_gib: 12,
      allowed: false,
    },
    {
      size: 'large',
      cpu_millis: 4000,
      memory_mib: 12288,
      disk_gib: 20,
      allowed: false,
    },
  ],
  plan: 'free',
  minutes_used: 126,
  minutes_included: 180,
  parallel_limit: 1,
  running: 0,
  agents_connected: ['claude'],
  ...over,
});
