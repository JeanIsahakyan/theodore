/**
 * Secrets from this phone (docs/fleet.md "Secrets"): the sealing against the
 * Rust vectors, the `answer_secret` request the client signs (ciphertext
 * only, for the host's pin), and the value never reaching storage, logs or
 * the state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFleetClient } from '../src/fleet/client';
import { open } from '../src/fleet/crypto';
import {
  MAX_SECRET_BYTES,
  SecretError,
  openSecret,
  sealSecret,
} from '../src/fleet/secret';
import type { FleetClient } from '../src/fleet/types';
import type { RemoteRequest, SignedEnvelope } from '../src/gen/fleet';
import vectors from '../src/gen/fleet-vectors.json';
import { fromBase64, toBase64 } from '../src/keys/base64';
import { seedKey } from '../src/keys/ed25519';
import { initialFleet, useFleetState } from '../src/state/fleet';
import {
  CLOUD,
  HOST,
  TIMING,
  device,
  fakeAuth,
  fakePlatform,
  handshake,
  hostKey,
  sealAs,
  waitFor,
} from './fake-hub';

const V = vectors.secrets;
const vectorSeed = fromBase64(V.host_seed_b64)!;

describe('secret sealing against the Rust vectors', () => {
  it('produces the same bytes for the same ephemeral key and nonce', () => {
    for (const c of V.cases) {
      const sealed = sealSecret(
        V.host_public_key,
        V.space,
        V.ask_id,
        c.value,
        undefined,
        {
          ephSk: fromBase64(V.eph_secret_b64)!,
          nonce: fromBase64(V.nonce_b64)!,
        },
      );
      expect(sealed).toEqual(c.sealed);
    }
  });

  it('opens what Rust sealed, for the host only, for its space and question', () => {
    for (const c of V.cases) {
      expect(openSecret(vectorSeed, V.space, V.ask_id, c.sealed)).toBe(c.value);
      expect(() =>
        openSecret(new Uint8Array(32).fill(1), V.space, V.ask_id, c.sealed),
      ).toThrow(SecretError);
      expect(() =>
        openSecret(vectorSeed, 'rs_other', V.ask_id, c.sealed),
      ).toThrow(SecretError);
      expect(() => openSecret(vectorSeed, V.space, 'ask_2', c.sealed)).toThrow(
        SecretError,
      );
    }
  });

  it('hides the length, is fresh each time and refuses bad input', () => {
    const a = sealSecret(V.host_public_key, 's', 'a', 'x');
    const b = sealSecret(V.host_public_key, 's', 'a', 'y'.repeat(200));
    expect(a.ciphertext.length).toBe(b.ciphertext.length);
    expect(a.ciphertext).not.toBe(
      sealSecret(V.host_public_key, 's', 'a', 'x').ciphertext,
    );
    expect(JSON.stringify(a)).not.toContain('"x"');
    expect(() => sealSecret(V.host_public_key, 's', 'a', '')).toThrow(/empty/);
    expect(() =>
      sealSecret(V.host_public_key, 's', 'a', 'z'.repeat(MAX_SECRET_BYTES + 1)),
    ).toThrow(/too long/);
    expect(() =>
      sealSecret(toBase64(new Uint8Array(32).fill(0xff)), 's', 'a', 'v'),
    ).toThrow(/recipient/);
    const max = 'z'.repeat(MAX_SECRET_BYTES);
    expect(
      openSecret(
        vectorSeed,
        's',
        'a',
        sealSecret(V.host_public_key, 's', 'a', max),
      ),
    ).toBe(max);
  });
});

const MY_SEED = new Uint8Array(32).fill(1);
const HOST_SEED = new Uint8Array(32).fill(2);
const myKey = seedKey(MY_SEED);
const keys = { deviceKey: async () => myKey, forget: async () => {} };
const state = () => useFleetState.getState();
const SPACE = 'rs_secret1';
const VALUE = 'zz-not-a-known-prefix-9f8e7d6c5b4a';

let clients: FleetClient[] = [];

beforeEach(() => {
  useFleetState.setState(initialFleet, true);
});
afterEach(() => {
  clients.forEach((c) => c.stop());
  clients = [];
  vi.restoreAllMocks();
});

async function connected() {
  const hub = fakePlatform();
  const account = fakeAuth();
  const client = createFleetClient(account.auth, keys, {
    platform: hub.platform,
    cloudUrl: CLOUD,
    timing: TIMING,
    random: () => 0.5,
    randomBytes: (k) => crypto.getRandomValues(new Uint8Array(k)),
  });
  clients.push(client);
  await client.start();
  const sock = await handshake(hub, [device(HOST, hostKey)]);
  await waitFor(() => state().devices.length === 1, 'devices');
  await client.trust(HOST, hostKey.publicKey);
  // The host's secret card reaches this phone as an ask.
  const ask = await sealAs(
    {
      ask_id: 'ask_s',
      space: SPACE,
      host_device: HOST,
      from: 'Mac · fix-login',
      questions: [
        {
          question: 'STRIPE_API_KEY: to call the Stripe API',
          options: [],
          multi: false,
        },
      ],
    },
    HOST,
    hostKey,
    'ask',
  );
  sock.deliver({ type: 'ask', envelope: ask, via: 'origin' });
  await waitFor(() => state().questions.length === 1, 'the secret ask');
  return { client, sock };
}

const lastRequest = (sock: {
  of: (t: 'request') => { envelope: SignedEnvelope }[];
}) => {
  const reqs = sock.of('request');
  const env = reqs[reqs.length - 1]!.envelope;
  return { env, req: open(env, myKey.publicKey, 'request') as RemoteRequest };
};

describe('answerSecret', () => {
  it('sends the value sealed for the host pin: the hub sees ciphertext only', async () => {
    const logs = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
      vi.spyOn(console, 'debug'),
    ];
    const { client, sock } = await connected();
    const answered = client.answerSecret(SPACE, 'ask_s', VALUE, true);
    await waitFor(() => sock.of('request').length === 1, 'the request');
    const { env, req } = lastRequest(sock);
    const op = req.op;
    expect(op.op).toBe('answer_secret');
    if (op.op !== 'answer_secret') return;
    expect([op.space, op.ask_id, op.save]).toEqual([SPACE, 'ask_s', true]);
    // Bound to the host's pin, never plaintext on the wire.
    expect(req.target_key).toBe(hostKey.publicKey);
    expect(JSON.stringify(sock.sent)).not.toContain(VALUE);
    expect(env.body).not.toContain(VALUE);
    expect(Object.keys(op)).toEqual([
      'op',
      'space',
      'ask_id',
      'save',
      'sealed',
    ]);
    // The host opens it; another device can't.
    expect(openSecret(HOST_SEED, SPACE, 'ask_s', op.sealed)).toBe(VALUE);
    expect(() => openSecret(MY_SEED, SPACE, 'ask_s', op.sealed)).toThrow();
    // The host's ok drops the card.
    sock.deliver({
      type: 'reply',
      envelope: await sealAs(
        {
          req_id: req.req_id,
          origin_device: req.origin_device,
          target_device: HOST,
          outcome: { outcome: 'ok', value: {} },
        },
        HOST,
        hostKey,
        'reply',
      ),
    });
    await answered;
    expect(state().questions).toEqual([]);
    // Nowhere on the phone: not the state, not a log line.
    expect(JSON.stringify(state())).not.toContain(VALUE);
    for (const l of logs)
      expect(JSON.stringify(l.mock.calls)).not.toContain(VALUE);
  });

  it('a refusal or a silent host throws without the value in the error', async () => {
    const { client, sock } = await connected();
    const failing = client.answerSecret(SPACE, 'ask_s', VALUE, false);
    const caught = failing.catch((e: unknown) => e);
    await waitFor(() => sock.of('request').length === 1, 'the request');
    const e = await caught;
    expect(e).toBeInstanceOf(Error);
    expect(String((e as Error).message)).not.toContain(VALUE);
    expect(JSON.stringify(state())).not.toContain(VALUE);
  });

  it('refuses an untrusted host before sealing anything', async () => {
    const { client, sock } = await connected();
    await client.untrust(HOST);
    await expect(
      client.answerSecret(SPACE, 'ask_s', VALUE, true),
    ).rejects.toThrow(/trusted/);
    expect(sock.of('request')).toHaveLength(0);
  });
});

describe('putSecret', () => {
  it('seals a value with no card waiting for the host, bound to its name', async () => {
    const { client, sock } = await connected();
    const put = client.putSecret(SPACE, 'GITHUB_TOKEN', VALUE);
    const caught = put.catch(() => undefined);
    await waitFor(() => sock.of('request').length === 1, 'the request');
    const { env, req } = lastRequest(sock);
    const op = req.op;
    expect(op.op).toBe('put_secret');
    if (op.op !== 'put_secret') return;
    expect(Object.keys(op)).toEqual(['op', 'space', 'name', 'sealed']);
    expect([op.space, op.name]).toEqual([SPACE, 'GITHUB_TOKEN']);
    expect(req.target_key).toBe(hostKey.publicKey);
    expect(env.body).not.toContain(VALUE);
    expect(JSON.stringify(sock.sent)).not.toContain(VALUE);
    // Only the host opens it, and only for this variable.
    expect(openSecret(HOST_SEED, SPACE, 'put:GITHUB_TOKEN', op.sealed)).toBe(
      VALUE,
    );
    expect(() =>
      openSecret(MY_SEED, SPACE, 'put:GITHUB_TOKEN', op.sealed),
    ).toThrow();
    expect(() =>
      openSecret(HOST_SEED, SPACE, 'put:OTHER', op.sealed),
    ).toThrow();
    await caught;
  });
});
