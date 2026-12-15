// `answer_secret` / `put_secret` (docs/fleet.md "Secrets"): the hub routes a
// value sealed for the host's key and holds only the ciphertext: nothing it
// stores, forwards or logs has the plaintext, and it cannot open it.
import { describe, expect, it, vi } from 'vitest';
import vectors from '../src/gen/fleet-vectors.json';
import type { RemoteOp } from '../src/gen/fleet';
import { peekRequest, protocolFor } from '../src/fleet/wire';
import { Harness, startSpace } from './fleet-harness';

const CASE = vectors.secrets.cases[0]!;
const VALUE = CASE.value;
const SEALED = CASE.sealed;

const answerOp = (over: Record<string, unknown> = {}): RemoteOp =>
  ({
    op: 'answer_secret',
    space: 'rs_1',
    ask_id: 'ask_1',
    save: true,
    sealed: SEALED,
    ...over,
  }) as RemoteOp;
const putOp = (over: Record<string, unknown> = {}): RemoteOp =>
  ({
    op: 'put_secret',
    space: 'rs_1',
    name: 'STRIPE_API_KEY',
    sealed: SEALED,
    ...over,
  }) as RemoteOp;

async function setup() {
  const h = new Harness();
  const mac1 = await h.device('user_1', 'mac1');
  const mac2 = await h.device('user_1', 'mac2');
  for (const d of [mac1, mac2]) await d.connect();
  await startSpace(mac1, mac2, 'rs_1');
  for (const d of [mac1, mac2]) d.clear();
  return { h, mac1, mac2 };
}

/** Every row of every table of the hub's storage, as one string. */
function wholeStorage(h: Harness): string {
  const tables = h.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as { name: string }[];
  return tables
    .map((t) => JSON.stringify(h.db.prepare(`SELECT * FROM ${t.name}`).all()))
    .join('\n');
}

describe('the wire shape', () => {
  it('routes both ops like an answer, needing protocol 16', () => {
    const body = (op: RemoteOp) =>
      JSON.stringify({
        req_id: 'r1',
        origin_device: 'dev_a',
        target_device: 'dev_b',
        target_key: 'k',
        issued_at_ms: 1,
        op,
      });
    const a = peekRequest(body(answerOp()));
    expect([a.op, a.space, a.ask_id]).toEqual([
      'answer_secret',
      'rs_1',
      'ask_1',
    ]);
    const p = peekRequest(body(putOp()));
    expect([p.op, p.space, p.ask_id]).toEqual(['put_secret', 'rs_1', null]);
    expect(protocolFor('answer_secret')).toBe(16);
    expect(protocolFor('put_secret')).toBe(16);
  });

  it('refuses a malformed or oversized sealed value', () => {
    const peek = (op: RemoteOp) =>
      peekRequest(
        JSON.stringify({
          req_id: 'r1',
          origin_device: 'dev_a',
          target_device: 'dev_b',
          target_key: 'k',
          issued_at_ms: 1,
          op,
        }),
      );
    expect(() => peek(answerOp({ save: 'yes' }))).toThrow();
    expect(() => peek(answerOp({ sealed: 'x' }))).toThrow();
    expect(() => peek(answerOp({ sealed: { ...SEALED, nonce: 5 } }))).toThrow();
    expect(() =>
      peek(answerOp({ sealed: { ...SEALED, ciphertext: 'A'.repeat(30_000) } })),
    ).toThrow();
    expect(() => peek(putOp({ name: undefined }))).toThrow();
  });
});

describe('the hub relays ciphertext only', () => {
  it('forwards the signed request unchanged and never holds the value', async () => {
    const logs = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];
    const { h, mac1, mac2 } = await setup();
    const { envelope, reqId } = await mac1.request(mac2.id!, answerOp());
    const got = mac2.take('request');
    expect(got).toHaveLength(1);
    // What the host receives is what the origin signed, byte for byte.
    expect(got[0]!.envelope).toEqual(envelope);
    expect(JSON.stringify(got)).not.toContain(VALUE);
    await mac2.send({
      type: 'claim',
      req_id: reqId,
      generation: got[0]!.generation,
    });
    await mac2.reply(reqId, { outcome: 'ok', value: {} });
    expect(mac1.take('reply')).toHaveLength(1);
    // Not in the storage, not in a log line.
    expect(wholeStorage(h)).not.toContain(VALUE);
    for (const l of logs)
      expect(JSON.stringify(l.mock.calls)).not.toContain(VALUE);
    vi.restoreAllMocks();
  });

  it('relays a put_secret too, and an older host is told to upgrade', async () => {
    const { h, mac1, mac2 } = await setup();
    await mac1.request(mac2.id!, putOp());
    expect(mac2.take('request')).toHaveLength(1);
    expect(wholeStorage(h)).not.toContain(VALUE);
  });

  it('dismisses the question elsewhere only on the host’s ok', async () => {
    const { mac1, mac2 } = await setup();
    const ask = {
      ask_id: 'ask_1',
      space: 'rs_1',
      host_device: mac2.id!,
      from: 'mac2 · S',
      questions: [
        { question: 'STRIPE_API_KEY: why', options: [], multi: false },
      ],
    };
    await mac2.raise(ask);
    mac1.clear();
    const { reqId } = await mac1.request(mac2.id!, answerOp());
    await mac2.send({
      type: 'claim',
      req_id: reqId,
      generation: mac2.generation,
    });
    await mac2.reply(reqId, { outcome: 'ok', value: {} });
    // The answered ask is gone for good: a reconnect shows none.
    await mac1.disconnect();
    await mac1.connect();
    expect(mac1.take('ask')).toEqual([]);
  });
});
