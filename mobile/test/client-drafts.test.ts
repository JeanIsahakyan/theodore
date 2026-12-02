import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFleetClient } from '../src/fleet/client';
import { openDraft, sealDraft } from '../src/fleet/draft';
import { draftsStore } from '../src/fleet/drafts';
import { savedScope } from '../src/fleet/saved';
import type { FleetClient } from '../src/fleet/types';
import { seedKey } from '../src/keys/ed25519';
import { memoryStorage } from '../src/keys/storage-types';
import {
  clearDraft,
  focusDraft,
  resetDrafts,
  restoreDrafts,
  setDraftText,
  useDrafts,
} from '../src/state/drafts';
import { initialFleet, useFleetState } from '../src/state/fleet';
import {
  CLOUD,
  HOST,
  ME,
  ORG,
  OTHER,
  TIMING,
  device,
  fakeAuth,
  fakePlatform,
  handshake,
  hostKey,
  strangerKey,
  waitFor,
} from './fake-hub';

const mySeed = new Uint8Array(32).fill(1);
const myKey = seedKey(mySeed);
const hostSeed = new Uint8Array(32).fill(2);
const keys = { deviceKey: async () => myKey, forget: async () => {} };
const SCOPE = savedScope('user_1', ORG);
const text = (k: string) => useDrafts.getState().records[k]?.text ?? '';

let clients: FleetClient[] = [];

async function connected() {
  const hub = fakePlatform();
  const client = createFleetClient(fakeAuth().auth, keys, {
    platform: hub.platform,
    cloudUrl: CLOUD,
    timing: TIMING,
    random: () => 0.5,
    draftPutDelayMs: 20,
  });
  clients.push(client);
  await client.start();
  const sock = await handshake(hub, [device(HOST, hostKey)]);
  await waitFor(() => useFleetState.getState().devices.length === 1, 'devices');
  return { hub, client, sock };
}

const fromHost = (space: string, t: string | null, at: number) =>
  sealDraft(hostKey, space, HOST, at, t === null ? null : { text: t }, [
    { deviceId: ME, publicKey: myKey.publicKey },
    { deviceId: HOST, publicKey: hostKey.publicKey },
  ]);

beforeEach(async () => {
  useFleetState.setState(initialFleet, true);
  resetDrafts();
  await restoreDrafts(draftsStore(memoryStorage()), SCOPE);
});

afterEach(() => {
  clients.forEach((c) => c.stop());
  clients = [];
});

describe('drafts over the fleet link', () => {
  it('syncs after the welcome, then puts what is only here', async () => {
    setDraftText('rs_a', 'typed offline');
    const { sock } = await connected();
    await waitFor(() => sock.of('draft_put').length === 1, 'draft_put');
    const types = sock.sent.map((m) => m.type);
    expect(types.indexOf('drafts_sync')).toBeGreaterThan(
      types.indexOf('hello'),
    );
    expect(types.indexOf('drafts_sync')).toBeLessThan(
      types.indexOf('draft_put'),
    );
    expect(sock.of('drafts_sync')[0]).toEqual({
      type: 'drafts_sync',
      since_ms: 0,
    });
    const env = sock.of('draft_put')[0]!.envelope;
    const o = openDraft(env, myKey.publicKey, ME, mySeed);
    expect(o.body.space).toBe('rs_a');
    expect(o.body.device_id).toBe(ME);
    expect(o.text).toBe('typed offline');
    await waitFor(
      () => useDrafts.getState().records.rs_a?.synced === true,
      'synced',
    );
  });

  it('puts a change a moment later for every pinned device, a clearing at once', async () => {
    const { sock, client } = await connected();
    await client.trust(HOST, hostKey.publicKey);
    setDraftText('rs_a', 'h');
    setDraftText('rs_a', 'hel');
    setDraftText('rs_a', 'hello');
    expect(sock.of('draft_put')).toHaveLength(0);
    await waitFor(() => sock.of('draft_put').length === 1, 'debounced put');
    const put = sock.of('draft_put')[0]!.envelope;
    expect(openDraft(put, myKey.publicKey, HOST, hostSeed).text).toBe('hello');

    clearDraft('rs_a');
    await waitFor(() => sock.of('draft_put').length === 2, 'clearing');
    const cleared = openDraft(
      sock.of('draft_put')[1]!.envelope,
      myKey.publicKey,
      HOST,
      hostSeed,
    );
    expect(cleared.text).toBeNull();
    expect(cleared.body.sealed).toBeNull();
    // Home's draft never leaves the device.
    setDraftText('#home', 'a new space');
    await new Promise((r) => setTimeout(r, 40));
    expect(sock.of('draft_put')).toHaveLength(2);
  });

  it('takes a newer draft from a pinned device; the hint while focused', async () => {
    const { sock, client } = await connected();
    await client.trust(HOST, hostKey.publicKey);
    const at = Date.now() + 1000;
    sock.deliver({
      type: 'drafts',
      list: [await fromHost('rs_b', 'from the mac', at)],
    });
    await waitFor(() => text('rs_b') === 'from the mac', 'applied');
    expect(useDrafts.getState().sinceMs).toBe(at);

    focusDraft('rs_b', true);
    sock.deliver({
      type: 'drafts',
      list: [await fromHost('rs_b', 'even newer', at + 5)],
    });
    await waitFor(() => !!useDrafts.getState().pending.rs_b, 'pending');
    expect(text('rs_b')).toBe('from the mac');
    expect(useDrafts.getState().pending.rs_b?.from).toMatch(/^Mac/);

    // An older one is ignored.
    focusDraft('rs_b', false);
    sock.deliver({
      type: 'drafts',
      list: [await fromHost('rs_b', 'old', at - 5)],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(text('rs_b')).toBe('even newer');
  });

  it('drops a draft whose writer is not trusted here', async () => {
    const { sock } = await connected();
    // HOST is listed but not pinned; OTHER is a stranger.
    sock.deliver({
      type: 'drafts',
      list: [
        await fromHost('rs_c', 'not trusted yet', Date.now()),
        await sealDraft(strangerKey, 'rs_c', OTHER, Date.now(), { text: 'x' }, [
          { deviceId: ME, publicKey: myKey.publicKey },
        ]),
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(text('rs_c')).toBe('');
    expect(useDrafts.getState().sinceMs).toBe(0);
  });

  it('syncs once the drafts are read back after the welcome', async () => {
    resetDrafts();
    const { sock } = await connected();
    await new Promise((r) => setTimeout(r, 10));
    expect(sock.of('drafts_sync')).toHaveLength(0);
    await restoreDrafts(draftsStore(memoryStorage()), SCOPE);
    await waitFor(() => sock.of('drafts_sync').length === 1, 'drafts_sync');
  });
});
