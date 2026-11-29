// Protocol 13: the hub lost its storage (docs/fleet.md "Hub reset"). A host
// announces what it hosts again in its hello, and moves the spaces of an
// origin the hub no longer knows to the device it trusts now (`rehome`).
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '../src/fleet/limits';
import { BadMessage, parseClient } from '../src/fleet/wire';
import { Harness, startOp, startSpace, type Device } from './fleet-harness';

const errors = (d: Device) => d.take('error').map((e) => e.code);

const rows = (h: Harness) =>
  Object.fromEntries(
    (
      h.db
        .prepare(
          'SELECT space, user_id, host_device, origin_device, last_seq FROM spaces ORDER BY space',
        )
        .all() as {
        space: string;
        user_id: string;
        host_device: string;
        origin_device: string;
        last_seq: number;
      }[]
    ).map((r) => [r.space, r]),
  );

/**
 * The phone started rs_1 and rs_2 on the mac; then the hub lost everything.
 * Both come back: new ids, the same keys.
 */
async function setup() {
  const h = new Harness();
  const mac = await h.device('user_1', 'mac');
  const phone = await h.phone();
  await mac.connect();
  await phone.connect();
  await startSpace(phone, mac, 'rs_1');
  await startSpace(phone, mac, 'rs_2');
  await mac.emit('rs_1', 1, { kind: 'status', status: 'running' });
  const oldPhone = phone.id!;
  const oldMac = mac.id!;
  await h.wipe();
  return { h, mac, phone, oldPhone, oldMac };
}

const hosted = (origin: string) => [
  { space: 'rs_1', seq: 4, origin_device: origin },
  { space: 'rs_2', seq: 2, origin_device: origin },
];

describe('hub reset', () => {
  it('makes the host’s spaces again from its hello, replayed from 0', async () => {
    const { h, mac, phone, oldPhone, oldMac } = await setup();
    const welcome = await mac.connect({ spaces: hosted(oldPhone) });
    expect(mac.id).not.toBe(oldMac);
    expect(welcome.resume).toEqual({ rs_1: 0, rs_2: 0 });
    expect(rows(h)).toEqual({
      rs_1: {
        space: 'rs_1',
        user_id: 'user_1',
        host_device: mac.id,
        origin_device: oldPhone,
        last_seq: 0,
      },
      rs_2: {
        space: 'rs_2',
        user_id: 'user_1',
        host_device: mac.id,
        origin_device: oldPhone,
        last_seq: 0,
      },
    });
    // Its events are taken again.
    await mac.emit('rs_1', 1, { kind: 'status', status: 'running' });
    expect(errors(mac)).toEqual([]);

    // The phone (a new id) can't follow them until the host rehomes them.
    await phone.connect();
    expect(phone.id).not.toBe(oldPhone);
    await phone.send({ type: 'subscribe', space: 'rs_1', since: 0 });
    expect(phone.take('error')).toEqual([
      {
        type: 'error',
        code: 'fleet.not_yours',
        message: 'no such space',
        space: 'rs_1',
      },
    ]);
    phone.clear();
    await mac.send({ type: 'rehome', previous: oldPhone, device: phone.id! });
    expect(errors(mac)).toEqual([]);
    expect(rows(h).rs_1!.origin_device).toBe(phone.id);
    expect(rows(h).rs_2!.origin_device).toBe(phone.id);
    // Told at once, so it subscribes.
    expect(
      phone
        .take('my_spaces')[0]!
        .list.map((s) => s.space)
        .sort(),
    ).toEqual(['rs_1', 'rs_2']);
    await phone.send({ type: 'subscribe', space: 'rs_1', since: 0 });
    expect(errors(phone)).toEqual([]);
    expect(phone.stream()).toEqual([1]);
    await mac.emit('rs_1', 2, { kind: 'status', status: 'idle' });
    expect(phone.stream()).toEqual([2]);
  });

  it('says which space an event was refused for', async () => {
    const { mac } = await setup();
    await mac.connect();
    await mac.emit('rs_1', 5, { kind: 'status', status: 'running' });
    expect(mac.take('error')).toEqual([
      {
        type: 'error',
        code: 'fleet.not_yours',
        message: 'not a space this device hosts',
        space: 'rs_1',
      },
    ]);
  });

  it('never touches a row the hub has, another host’s or another user’s', async () => {
    const h = new Harness();
    const mac = await h.device('user_1', 'mac');
    const mini = await h.device('user_1', 'mini');
    const phone = await h.phone();
    const theirs = await h.device('user_2', 'theirs');
    for (const d of [mac, mini, phone, theirs]) await d.connect();
    await startSpace(phone, mac, 'rs_1');
    await mini.disconnect();
    // Another host of the same user claims rs_1: left as it is.
    await mini.connect({
      spaces: [{ space: 'rs_1', seq: 9, origin_device: mini.id! }],
    });
    expect(rows(h).rs_1!.host_device).toBe(mac.id);
    expect(rows(h).rs_1!.origin_device).toBe(phone.id);
    // Another user's host: the same, and a space naming one of user_1's
    // devices as its origin makes no row.
    await theirs.disconnect();
    await theirs.connect({
      spaces: [
        { space: 'rs_1', seq: 9, origin_device: theirs.id! },
        { space: 'rs_9', seq: 1, origin_device: phone.id! },
      ],
    });
    expect(Object.keys(rows(h))).toEqual(['rs_1']);
    expect(rows(h).rs_1!.user_id).toBe('user_1');
    // Its events for rs_1 stay refused.
    await theirs.emit('rs_1', 10, { kind: 'status', status: 'running' });
    expect(errors(theirs)).toEqual(['fleet.not_yours']);
  });

  it('makes nothing for a phone, a host below 13, or a cursor without an origin', async () => {
    const { h, mac, phone, oldPhone } = await setup();
    await phone.connect({ spaces: hosted(oldPhone) });
    mac.protocol = 12;
    await mac.connect({
      spaces: [{ space: 'rs_1', seq: 4, origin_device: oldPhone }],
    });
    expect(rows(h)).toEqual({});
    mac.protocol = PROTOCOL_VERSION;
    await mac.disconnect();
    await mac.connect({ spaces: [{ space: 'rs_1', seq: 4 }] });
    expect(rows(h)).toEqual({});
  });

  it('rehomes only from an id the hub doesn’t know, to the same user’s device', async () => {
    const { h, mac, phone, oldPhone } = await setup();
    await mac.connect({ spaces: hosted(oldPhone) });
    await phone.connect();
    const theirs = await h.phone('user_2', 'intruder');
    await theirs.connect();
    // To another user's device: refused.
    await mac.send({ type: 'rehome', previous: oldPhone, device: theirs.id! });
    expect(errors(mac)).toEqual(['fleet.invalid']);
    expect(rows(h).rs_1!.origin_device).toBe(oldPhone);
    // Away from a device the hub knows: refused.
    await mac.send({ type: 'rehome', previous: phone.id!, device: oldPhone });
    expect(errors(mac)).toEqual(['fleet.invalid']);
    // A phone can't rehome (it hosts nothing).
    await phone.send({ type: 'rehome', previous: oldPhone, device: phone.id! });
    expect(errors(phone)).toEqual(['fleet.invalid']);
    expect(rows(h).rs_1!.origin_device).toBe(oldPhone);
    // Another host moves only its own rows.
    const mini = await h.device('user_1', 'mini');
    await mini.connect({
      spaces: [{ space: 'rs_3', seq: 1, origin_device: oldPhone }],
    });
    await mac.send({ type: 'rehome', previous: oldPhone, device: phone.id! });
    expect(errors(mac)).toEqual([]);
    expect(rows(h).rs_1!.origin_device).toBe(phone.id);
    expect(rows(h).rs_3!.origin_device).toBe(oldPhone);
  });

  it('doesn’t make again a space the hub dropped on purpose', async () => {
    const h = new Harness();
    const mac = await h.device('user_1', 'mac');
    const phone = await h.phone();
    await mac.connect();
    await phone.connect();
    // A start the host refuses: the row that request made is forgotten.
    const { reqId } = await phone.request(mac.id!, startOp('rs_x'));
    const req = mac.take('request')[0]!;
    await mac.send({
      type: 'claim',
      req_id: reqId,
      generation: req.generation,
    });
    await mac.reply(reqId, {
      outcome: 'err',
      code: 'fleet.unknown_project',
      message: 'no such project',
    });
    expect(rows(h)).toEqual({});
    await mac.disconnect();
    const welcome = await mac.connect({
      spaces: [{ space: 'rs_x', seq: 1, origin_device: phone.id! }],
    });
    expect(welcome.resume).toEqual({});
    expect(rows(h)).toEqual({});
    // After a reset (the tombstones go with everything else) it would be.
  });

  it('lists no archived space: what 0.1.45 made again goes once told', async () => {
    const { mac, phone, oldPhone } = await setup();
    // 0.1.45 re-announced an archived space along with a live one.
    await mac.connect({ spaces: hosted(oldPhone) });
    await phone.connect();
    phone.clear();
    await mac.send({ type: 'rehome', previous: oldPhone, device: phone.id! });
    expect(
      phone
        .take('my_spaces')[0]!
        .list.map((s) => s.space)
        .sort(),
    ).toEqual(['rs_1', 'rs_2']);
    // The host (0.1.46) says rs_2 is archived: a fresh `stopped`.
    await mac.emit('rs_2', 3, { kind: 'status', status: 'stopped' });
    await phone.send({ type: 'list_my_spaces' });
    expect(
      phone
        .take('my_spaces')
        .at(-1)!
        .list.map((s) => s.space),
    ).toEqual(['rs_1']);
  });

  it('keeps the user’s space cap', async () => {
    const { h, mac, oldPhone } = await setup();
    const many = Array.from({ length: 205 }, (_, i) => ({
      space: `rs_${i}`,
      seq: 1,
      origin_device: oldPhone,
    }));
    await mac.connect({ spaces: many });
    expect(Object.keys(rows(h))).toHaveLength(200);
  });

  it('reads rehome and cursors strictly', () => {
    const id = 'dev_00000000-0000-4000-8000-000000000001';
    const other = 'dev_00000000-0000-4000-8000-000000000002';
    const parse = (v: unknown, p = PROTOCOL_VERSION) =>
      parseClient(JSON.stringify(v), p);
    expect(parse({ type: 'rehome', previous: id, device: other })).toEqual({
      type: 'rehome',
      previous: id,
      device: other,
    });
    expect(() =>
      parse({ type: 'rehome', previous: 'x', device: other }),
    ).toThrow(BadMessage);
    expect(() =>
      parse({ type: 'rehome', previous: id, device: other }, 12),
    ).toThrow(BadMessage);
  });
});
