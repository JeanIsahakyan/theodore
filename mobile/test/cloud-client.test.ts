/**
 * Theodore Cloud through the fleet client (docs/cloud-spaces.md): the
 * cloud device is listed with its offer and only its connected agents, and
 * a start to it carries the machine size; a computer's never does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFleetClient } from '../src/fleet/client';
import { open } from '../src/fleet/crypto';
import type { RemoteRequest, SignedEnvelope } from '../src/gen/fleet';
import { seedKey } from '../src/keys/ed25519';
import { initialFleet, useFleetState } from '../src/state/fleet';
import {
  CLOUD as CLOUD_URL,
  HOST,
  TIMING,
  device,
  fakeAuth,
  fakePlatform,
  handshake,
  hostKey,
  waitFor,
} from './fake-hub';

const CLOUD = 'dev_00000000-0000-4000-8000-0000000000d4';
const cloudKey = seedKey(new Uint8Array(32).fill(77));
const myKey = seedKey(new Uint8Array(32).fill(1));

const offer = {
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
      allowed: true,
    },
    {
      size: 'large',
      cpu_millis: 4000,
      memory_mib: 12288,
      disk_gib: 20,
      allowed: false,
    },
  ],
  plan: 'pro',
  minutes_used: 126,
  minutes_included: 2400,
  parallel_limit: 5,
  running: 1,
  agents_connected: ['claude'],
};

const agent = (id: string, label: string) => ({
  id,
  label,
  default_model: null,
  default_effort: null,
  models: [],
});

const cloudDevice = () => ({
  ...device(CLOUD, cloudKey, {
    name: 'Theodore Cloud',
    kind: 'cloud',
    os: 'linux',
    accepts_remote: false,
    projects: [{ id: 'github:acme/app', name: 'acme/app' }],
    max_mode: 'run',
    agents: [agent('claude', 'Claude'), agent('codex', 'Codex')],
    cloud: offer,
  } as never),
  online: false,
});

let clients: { stop(): void }[] = [];
beforeEach(() => useFleetState.setState(initialFleet));
afterEach(() => {
  for (const c of clients) c.stop();
  clients = [];
});

async function connected() {
  const hub = fakePlatform();
  const client = createFleetClient(
    fakeAuth().auth,
    { deviceKey: async () => myKey, forget: async () => {} },
    {
      platform: hub.platform,
      cloudUrl: CLOUD_URL,
      timing: TIMING,
      random: () => 0.5,
    },
  );
  clients.push(client);
  await client.start();
  const sock = await handshake(hub, [cloudDevice(), device(HOST, hostKey)]);
  await waitFor(() => useFleetState.getState().devices.length === 2, 'devices');
  await client.trust(CLOUD, cloudKey.publicKey);
  await client.trust(HOST, hostKey.publicKey);
  return { client, sock };
}

function lastOp(sock: {
  of: (t: 'request') => { envelope: SignedEnvelope }[];
}) {
  const reqs = sock.of('request');
  const body = open(
    reqs[reqs.length - 1]!.envelope,
    myKey.publicKey,
    'request',
  );
  return (body as RemoteRequest).op as Record<string, unknown>;
}

describe('Theodore Cloud', () => {
  it('is listed online, with its offer and only its connected agents', async () => {
    await connected();
    const cloud = useFleetState
      .getState()
      .devices.find((d) => d.deviceId === CLOUD)!;
    expect(cloud.kind).toBe('cloud');
    expect(cloud.online).toBe(true);
    expect(cloud.agents.map((a) => a.id)).toEqual(['claude']);
    expect(cloud.cloud).toMatchObject({
      plan: 'pro',
      minutesUsed: 126,
      minutesIncluded: 2400,
      agentsConnected: ['claude'],
    });
    expect(cloud.cloud!.machines.map((m) => [m.size, m.allowed])).toEqual([
      ['small', true],
      ['standard', true],
      ['large', false],
    ]);
  });

  it('sends the machine to the cloud, never to a computer', async () => {
    const { client, sock } = await connected();
    void client
      .startSpace({
        deviceId: CLOUD,
        projectId: 'github:acme/app',
        goal: 'fix it',
        mode: 'edit',
        machine: 'standard',
      })
      .catch(() => {});
    await waitFor(() => sock.of('request').length === 1, 'request');
    expect(lastOp(sock)).toMatchObject({
      op: 'start_space',
      machine: 'standard',
    });

    void client
      .startSpace({
        deviceId: HOST,
        projectId: 'p1',
        goal: 'fix it',
        mode: 'edit',
        machine: 'large',
      })
      .catch(() => {});
    await waitFor(() => sock.of('request').length === 2, 'request');
    expect(lastOp(sock).machine).toBeNull();
  });
});
