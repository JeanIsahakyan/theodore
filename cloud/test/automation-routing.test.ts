// The hub's rule for automation starts: a `start_space` with `source` goes
// only to a target on protocol 14+, else refused{fleet.upgrade_required},
// when sent and again when an offline target comes back. Plus the hub
// calls' caller check.
import { describe, expect, it } from 'vitest';
import type { RemoteRequest } from '../src/gen/fleet';
import { hubApi } from '../src/automation/org';
import type { AutomationDevice } from '../src/automation/device';
import { Harness, startOp, refusals, type Device } from './fleet-harness';

const SOURCE = {
  kind: 'github',
  url: 'https://github.com/acme/app/issues/1',
  title: 'acme/app#1',
  repo: 'acme/app',
  branch: null,
  base: null,
  ship: 'draft_pr',
  run_id: 'run_1',
};

const withSource = (space: string) =>
  ({
    ...startOp(space),
    attachments: [],
    source: SOURCE,
  }) as unknown as RemoteRequest['op'];

async function pair(protocol: number) {
  const h = new Harness();
  const origin = await h.device('user_1', 'origin');
  await origin.connect();
  const host: Device = await h.device('user_1', 'host');
  host.protocol = protocol;
  await host.connect();
  return { h, origin, host };
}

describe('automation start routing', () => {
  it('refuses a start with source to a protocol-13 host', async () => {
    const { origin, host } = await pair(13);
    await origin.request(host.id!, withSource('rs_a'));
    expect(refusals(origin)).toEqual(['fleet.upgrade_required']);
    expect(host.take('request')).toEqual([]);
    // Without source it goes through as before.
    await origin.request(host.id!, startOp('rs_b'));
    expect(host.take('request')).toHaveLength(1);
  });

  it('routes it to a protocol-14 host', async () => {
    const { origin, host } = await pair(14);
    await origin.request(host.id!, withSource('rs_a'));
    expect(refusals(origin)).toEqual([]);
    const req = host.take('request')[0]!;
    expect(JSON.parse(req.envelope.body).op.source).toEqual(SOURCE);
  });

  it('refuses it when an offline target comes back on 13', async () => {
    const { origin, host } = await pair(13);
    await host.disconnect();
    await origin.request(host.id!, withSource('rs_a'));
    await origin.request(host.id!, startOp('rs_b'));
    expect(refusals(origin)).toEqual([]);
    await host.connect();
    expect(refusals(origin)).toEqual(['fleet.upgrade_required']);
    const delivered = host.take('request');
    expect(delivered).toHaveLength(1);
    expect(JSON.parse(delivered[0]!.envelope.body).op.space).toBe('rs_b');
  });

  it('tells a device’s live protocol', async () => {
    const { h, host } = await pair(13);
    expect(h.hub.connectedProtocol('user_1', host.id!)).toBe(13);
    expect(h.hub.connectedProtocol('user_2', host.id!)).toBeNull();
    await host.disconnect();
    expect(h.hub.connectedProtocol('user_1', host.id!)).toBeNull();
  });
});

describe('automation hub calls', () => {
  it('act only for the caller the hub was told', async () => {
    const seen: string[] = [];
    const device = {
      dispatch: async () => {
        seen.push('dispatch');
        return { ok: false, code: 'x' };
      },
      card: async () => {
        seen.push('card');
        return { id: 'd', name: 'n', fingerprint: 'f' };
      },
    } as unknown as AutomationDevice;
    const api = hubApi(device, { userId: 'user_1', orgId: 'org_1', expMs: 0 });
    await expect(api.card('org_2', 'user_1')).rejects.toThrow(/caller/);
    await expect(api.card('org_1', 'user_2')).rejects.toThrow(/caller/);
    await expect(
      api.dispatch({ org_id: 'org_1', user_id: 'user_2' } as never),
    ).rejects.toThrow(/caller/);
    await api.card('org_1', 'user_1');
    expect(seen).toEqual(['card']);
  });
});
