// The hub's rows written (docs/cloud.md "Write budget"): a realistic day
// and reconnect storms, counted the way Durable Objects bill them
// (`meteredSql`: each row and each index entry it touches). The free
// plan's cap is 100k a day for the whole account.
import { describe, expect, it, vi } from 'vitest';
import type { RemoteSpaceEvent } from '../src/gen/fleet';
import { WRITE_WARN_PER_HOUR } from '../src/fleet/meter';
import { Logger, REMOTE_INFO, type LogRecord } from '../src/telemetry/log';
import { Harness, startSpace, type Device } from './fleet-harness';

/** A host as the app is one: a journal per space, replayed after a welcome. */
class Host {
  journal = new Map<string, Map<number, RemoteSpaceEvent>>();
  seq = new Map<string, number>();
  constructor(
    readonly h: Harness,
    readonly d: Device,
  ) {}

  /** The next event of `space`: journaled unless a turn step, then sent. */
  async emit(space: string, event: RemoteSpaceEvent, online = true) {
    const seq = (this.seq.get(space) ?? 0) + 1;
    this.seq.set(space, seq);
    const step = event.kind === 'mirror' && event.model === 'turn_step';
    if (!step) {
      let j = this.journal.get(space);
      if (!j) this.journal.set(space, (j = new Map()));
      j.set(seq, event);
    }
    this.h.now += 50;
    if (online) await this.d.emit(space, seq, event);
  }

  /** Connects with its cursors, then replays what the cloud lacks. */
  async connect() {
    const spaces = [...this.seq.keys()].map((space) => ({
      space,
      seq: this.seq.get(space)!,
      origin_device: null,
      title: `Space ${space}`,
      project: 'theodore',
    }));
    const welcome = await this.d.connect({ spaces });
    this.d.clear();
    let replayed = 0;
    for (const [space, j] of this.journal) {
      const since = welcome.resume[space];
      if (since === undefined) continue;
      for (const [seq, ev] of j) {
        if (seq <= since) continue;
        this.h.now += 5;
        await this.d.emit(space, seq, ev);
        replayed++;
      }
    }
    return replayed;
  }
}

/** A phone that follows `spaces`: resubscribes each from its last seq. */
async function phoneConnect(phone: Device, spaces: string[]) {
  await phone.connect();
  for (const space of spaces) {
    await phone.send({ type: 'subscribe', space, since: 1_000_000 });
  }
  phone.clear();
}

/** One turn as the app reports it, with `steps` live turn steps. */
async function turn(host: Host, space: string, n: number, steps = 20) {
  const run = `run_${space}_${n}`;
  await host.emit(space, { kind: 'status', status: 'running' });
  await host.emit(space, { kind: 'turn_started', turn: n, text: 'do it' });
  await host.emit(space, {
    kind: 'mirror',
    model: 'chat_message',
    id: `m_${run}_user`,
    data: { text: 'do it' },
  });
  for (let i = 0; i < steps; i++) {
    await host.emit(space, {
      kind: 'mirror',
      model: 'turn_step',
      id: `${run}:${i}`,
      data: { i },
    });
  }
  for (let i = 0; i < 3; i++) {
    await host.emit(space, {
      kind: 'tool',
      turn: n,
      name: 'Edit',
      summary: `file ${i}`,
    });
  }
  await host.emit(space, { kind: 'reply', turn: n, text: 'done' });
  await host.emit(space, {
    kind: 'mirror',
    model: 'chat_message',
    id: `m_${run}_reply`,
    data: { text: 'done' },
  });
  await host.emit(space, { kind: 'turn_ended', turn: n, outcome: 'done' });
  await host.emit(space, {
    kind: 'mirror',
    model: 'space',
    id: space,
    data: { title: `Space ${space}`, status: 'idle', turns: n },
  });
  await host.emit(space, { kind: 'status', status: 'idle' });
}

/** Rows written per op over `fn`. */
async function measure(h: Harness, fn: () => Promise<void>) {
  const byOp: Record<string, number> = {};
  const spy = vi.spyOn(h.hub.meter, 'add');
  spy.mockImplementation((op: string, rows: number) => {
    byOp[op] = (byOp[op] ?? 0) + rows;
  });
  const before = h.written();
  await fn();
  spy.mockRestore();
  return { total: h.written() - before, byOp };
}

async function fleet(spaces: number) {
  const h = new Harness();
  const mac = await h.device('user_1', 'mac');
  const phone = await h.phone();
  await mac.connect();
  await phone.connect();
  const host = new Host(h, mac);
  const ids: string[] = [];
  for (let i = 0; i < spaces; i++) {
    const space = `rs_${String(i).padStart(32, '0')}`;
    ids.push(space);
    await startSpace(phone, mac, space);
    await host.emit(space, {
      kind: 'started',
      host_device: mac.id!,
      origin_device: phone.id!,
      project_id: 'p1',
      project_name: 'theodore',
      name: `Space ${i}`,
      branch: 'b',
      mode: 'edit',
      depth: 0,
    });
    await phone.send({ type: 'subscribe', space, since: 0 });
  }
  phone.clear();
  mac.clear();
  return { h, mac, phone, host, ids };
}

const report = (name: string, m: { total: number; byOp: object }) =>
  console.log(`${name}: ${m.total} rows`, JSON.stringify(m.byOp));

describe('fleet write budget', () => {
  it('a realistic day stays under 20k rows written', async () => {
    // 10 spaces, 96 turns of 200 live steps each, both devices reconnecting every hour, one hub
    // error (the host's socket lost mid-turn, its events journaled).
    const { h, mac, phone, host, ids } = await fleet(10);
    const m = await measure(h, async () => {
      for (let hour = 0; hour < 24; hour++) {
        h.now += 3_600_000 / 2;
        await h.hub.alarm();
        if (hour >= 8 && hour < 20) {
          for (let k = 0; k < 8; k++) {
            const space = ids[(hour * 8 + k) % ids.length]!;
            const offline = hour === 12 && k === 2;
            if (offline) await mac.disconnect();
            const n = hour * 8 + k;
            if (offline) {
              // Journaled while the hub answered 5xx.
              await host.emit(
                space,
                { kind: 'status', status: 'running' },
                false,
              );
              await host.emit(
                space,
                { kind: 'reply', turn: n, text: 'x' },
                false,
              );
              await host.emit(space, { kind: 'status', status: 'idle' }, false);
              await host.connect();
            } else {
              await turn(host, space, n, 200);
            }
          }
        }
        h.now += 3_600_000 / 2;
        await mac.disconnect();
        await host.connect();
        await phone.disconnect();
        await phoneConnect(phone, ids);
        await h.hub.alarm();
      }
    });
    report('day', m);
    expect(m.total).toBeLessThan(20_000);
  }, 120_000);

  it('after the daily limit resets: one replay of what the hub lacks', async () => {
    const { h, mac, phone, host, ids } = await fleet(10);
    for (const space of ids) await turn(host, space, 1, 5);
    // The limit is hit: every write throws, the devices are dropped.
    h.sql.failWrites = true;
    await mac.disconnect();
    await phone.disconnect();
    // The host keeps working (journaled), and redials in vain.
    let journaled = 0;
    for (let k = 0; k < 20; k++) {
      const space = ids[k % ids.length]!;
      await host.emit(space, { kind: 'status', status: 'running' }, false);
      await host.emit(space, { kind: 'reply', turn: 2 + k, text: 'x' }, false);
      await host.emit(space, { kind: 'status', status: 'idle' }, false);
      journaled += 3;
      await expect(mac.connect()).rejects.toThrow('no welcome');
      // The hello that never got its welcome: closed once due, no write.
      await h.tick(60_000);
      expect(mac.conn.open).toBe(false);
    }
    // 00:00 UTC: writes work again; each device connects once.
    h.sql.failWrites = false;
    h.now += 3_600_000;
    const m = await measure(h, async () => {
      expect(await host.connect()).toBe(journaled);
      await phoneConnect(phone, ids);
      // And the next reconnect replays nothing.
      await mac.disconnect();
      expect(await host.connect()).toBe(0);
    });
    report('limit reset', m);
    // Each replayed event: its row and its key, the space's row; little else.
    expect(m.total).toBeLessThan(journaled * 3 + 30);
  }, 120_000);

  it('a reconnect storm writes next to nothing', async () => {
    const { h, mac, phone, host, ids } = await fleet(20);
    for (const space of ids) await turn(host, space, 1, 5);
    const m = await measure(h, async () => {
      for (let i = 0; i < 100; i++) {
        h.now += 1_000;
        await mac.disconnect();
        expect(await host.connect()).toBe(0);
        await phone.disconnect();
        await phoneConnect(phone, ids);
      }
    });
    report('storm', m);
    // Each reconnect: the device's generation (fencing), little else.
    expect(m.total / 100).toBeLessThan(20);
  }, 120_000);
});

describe('fleet rows written telemetry', () => {
  it('logs rows written per op once an hour, and warns past the hourly budget', async () => {
    const records: LogRecord[] = [];
    const log = new Logger({
      local: (r) => records.push(r),
      remote: () => {},
    });
    const h = new Harness(undefined, { log });
    h.now = Date.UTC(2026, 11, 5, 10, 30);
    const mac = await h.device('user_1', 'mac');
    await mac.connect();
    await mac.disconnect();
    await mac.connect();
    expect(records.filter((r) => r.msg === 'fleet rows written')).toEqual([]);
    // The next hour's first op logs the last one's.
    h.now += 3_600_000;
    await h.hub.alarm();
    const line = records.find((r) => r.msg === 'fleet rows written');
    expect(line?.attrs).toMatchObject({
      hour: '2026-12-05T10:00:00.000Z',
      top_op: 'hello',
    });
    expect(String(line?.attrs?.ops)).toMatch(/^hello:\d+/);
    expect(REMOTE_INFO.has('fleet rows written')).toBe(true);
    // Past WRITE_WARN_PER_HOUR in an hour: one warn.
    h.hub.meter.add('space_event', WRITE_WARN_PER_HOUR + 1);
    h.hub.meter.add('space_event', 10);
    const warns = records.filter((r) => r.msg === 'fleet rows written high');
    expect(warns).toHaveLength(1);
    expect(warns[0]!.level).toBe('warn');
    expect(warns[0]!.attrs).toMatchObject({ top_op: 'space_event' });
  });
});
