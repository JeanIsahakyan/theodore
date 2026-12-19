// What the hub logs about a reply: how long the target took, whether the
// origin was there for it, and a reply that matches no request.
import { describe, expect, it } from 'vitest';
import { Logger, type LogRecord } from '../src/telemetry/log';
import { Harness, replies, startOp } from './fleet-harness';

async function setup() {
  const logs: LogRecord[] = [];
  const log = new Logger({ local: (r) => logs.push(r), remote: () => {} });
  const h = new Harness(undefined, { log });
  const phone = await h.device('user_1', 'phone');
  const mac = await h.device('user_1', 'mac');
  await phone.connect();
  await mac.connect();
  phone.clear();
  mac.clear();
  const msgs = (m: string) => logs.filter((r) => r.msg === m);
  return { h, phone, mac, msgs };
}

const ok = { outcome: 'ok' as const, value: null };

describe('hub reply telemetry', () => {
  it('logs a prompt reply at info with its latency', async () => {
    const { h, phone, mac, msgs } = await setup();
    const { reqId } = await phone.request(mac.id!, startOp('rs_1'));
    await h.tick(200);
    await mac.send({
      type: 'claim',
      req_id: reqId,
      generation: mac.generation,
    });
    await mac.reply(reqId, ok);
    expect(replies(phone)).toEqual(['ok']);
    const [r] = msgs('fleet reply');
    expect(r?.level).toBe('info');
    expect(r?.attrs).toMatchObject({
      op: 'start_space',
      outcome: 'ok',
      delivered: true,
    });
    expect(r?.attrs.ms).toBe(200);
    expect(msgs('fleet reply slow or undelivered')).toEqual([]);
  });

  it('warns when the target took longer than the phone waits', async () => {
    const { h, phone, mac, msgs } = await setup();
    const { reqId } = await phone.request(mac.id!, startOp('rs_1'));
    await mac.send({
      type: 'claim',
      req_id: reqId,
      generation: mac.generation,
    });
    await h.tick(20_000);
    await mac.reply(reqId, ok);
    const [r] = msgs('fleet reply slow or undelivered');
    expect(r?.level).toBe('warn');
    expect(r?.attrs).toMatchObject({
      code: 'fleet.slow_reply',
      delivered: true,
    });
    expect(Number(r?.attrs.ms)).toBeGreaterThanOrEqual(20_000);
  });

  it('warns when the origin is gone, and keeps the reply for its return', async () => {
    const { phone, mac, msgs } = await setup();
    const { reqId } = await phone.request(mac.id!, startOp('rs_1'));
    await mac.send({
      type: 'claim',
      req_id: reqId,
      generation: mac.generation,
    });
    await phone.disconnect();
    await mac.reply(reqId, ok);
    const [r] = msgs('fleet reply slow or undelivered');
    expect(r?.attrs).toMatchObject({
      code: 'fleet.reply_undelivered',
      delivered: false,
    });
    phone.clear();
    await phone.connect();
    expect(replies(phone)).toEqual(['ok']);
  });

  it('logs a reply that matches no request', async () => {
    const { mac, msgs } = await setup();
    await mac.reply('req_unknown', ok, { origin_device: 'dev_nobody' });
    expect(mac.take('error')[0]?.code).toBe('fleet.not_yours');
    const [r] = msgs('fleet reply not routed');
    expect(r?.level).toBe('warn');
    expect(r?.attrs).toMatchObject({
      code: 'fleet.reply_unmatched',
      reason: 'no such request',
    });
  });
});
