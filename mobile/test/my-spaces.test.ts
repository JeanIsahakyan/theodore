// Protocol 12: the list comes from the cloud (docs/fleet.md "The list comes
// from the cloud"); the saved set is only a fast cache.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REFRESH_OFFLINE_TEXT,
  REFRESH_TIMEOUT_TEXT,
  createFleetClient,
} from '../src/fleet/client';
import { computerSubTree } from '../src/fleet/computers';
import { open } from '../src/fleet/crypto';
import { computerSubSummary } from '../src/ui/drawer';
import type { FleetClient } from '../src/fleet/types';
import type { MySpace, RemoteRequest } from '../src/gen/fleet';
import { seedKey } from '../src/keys/ed25519';
import { initialFleet, useFleetState } from '../src/state/fleet';
import {
  CLOUD,
  HOST,
  ME,
  NONCE,
  OTHER,
  TIMING,
  device,
  fakeAuth,
  fakePlatform,
  handshake,
  hostKey,
  sealAs,
  sleep,
  strangerKey,
  waitFor,
} from './fake-hub';

const myKey = seedKey(new Uint8Array(32).fill(1));
const keys = { deviceKey: async () => myKey, forget: async () => {} };
const state = () => useFleetState.getState();
let clients: FleetClient[] = [];

function setup(platform?: Parameters<typeof fakePlatform>[0]) {
  const hub = fakePlatform(platform);
  const client = createFleetClient(fakeAuth().auth, keys, {
    platform: hub.platform,
    cloudUrl: CLOUD,
    timing: TIMING,
    random: () => 0.5,
  });
  clients.push(client);
  return { hub, client };
}

const row = (space: string, over: Partial<MySpace> = {}): MySpace => ({
  space,
  host_device: HOST,
  origin_device: ME,
  name: null,
  mode: null,
  status: null,
  last_seq: 3,
  last_ms: 1_700_000_000_000,
  ...over,
});

const event = (space: string, seq: number, ev: object) =>
  sealAs({ space, seq, host_device: HOST, event: ev }, HOST, hostKey, 'event');

/** The request the client sent last, opened with this device's key. */
function lastRequest(
  sock: ReturnType<ReturnType<typeof fakePlatform>['last']>,
) {
  const reqs = sock.of('request');
  return open(
    reqs.at(-1)!.envelope,
    myKey.publicKey,
    'request',
  ) as RemoteRequest;
}

async function connected() {
  const t = setup();
  await t.client.start();
  const sock = await handshake(t.hub, [device(HOST, hostKey)]);
  await waitFor(() => state().devices.length === 1, 'devices');
  await t.client.trust(HOST, hostKey.publicKey);
  return { ...t, sock };
}

beforeEach(() => useFleetState.setState(initialFleet, true));
afterEach(() => {
  clients.forEach((c) => c.stop());
  clients = [];
});

describe('my_spaces', () => {
  it('lists and subscribes what the cloud says when nothing was saved', async () => {
    const { sock } = await connected();
    expect(state().spaces).toEqual([]);
    sock.deliver({
      type: 'my_spaces',
      list: [
        row('rs_1', { name: 'Fix login', mode: 'edit', status: 'running' }),
        row('rs_2'),
        // Not a space a host issues, or no device ids: dropped.
        row('../etc'),
        { space: 'rs_3', host_device: 'mac' },
      ],
    });
    await waitFor(() => state().spaces.length === 2, 'listed');
    expect(
      state()
        .spaces.map((s) => s.space)
        .sort(),
    ).toEqual(['rs_1', 'rs_2']);
    const one = state().spaces.find((s) => s.space === 'rs_1')!;
    expect(one).toMatchObject({
      hostDevice: HOST,
      originDevice: ME,
      name: 'Fix login',
      mode: 'edit',
      status: 'running',
      startedHere: true,
    });
    // No title from the cloud: a placeholder until the host's rows arrive.
    expect(state().spaces.find((s) => s.space === 'rs_2')!.name).toBe('');
    expect(sock.of('subscribe')).toEqual([
      { type: 'subscribe', space: 'rs_1', since: 0 },
      { type: 'subscribe', space: 'rs_2', since: 0 },
    ]);
    // The host's signed `started` replaces the cloud's word.
    sock.deliver({
      type: 'space_event',
      envelope: await event('rs_2', 1, {
        kind: 'started',
        host_device: HOST,
        origin_device: ME,
        project_id: 'p1',
        project_name: 'Theodore',
        name: 'Port the parser',
        branch: 'th/port',
        mode: 'plan',
        depth: 0,
      }),
    });
    await waitFor(
      () => state().spaces.find((s) => s.space === 'rs_2')!.name !== '',
      'named',
    );
    expect(state().spaces.find((s) => s.space === 'rs_2')).toMatchObject({
      name: 'Port the parser',
      projectName: 'Theodore',
      mode: 'plan',
    });
  });

  it('merges without duplicates and never drops a space for missing', async () => {
    const { sock } = await connected();
    sock.deliver({ type: 'my_spaces', list: [row('rs_1')] });
    await waitFor(() => state().spaces.length === 1, 'one');
    sock.deliver({ type: 'my_spaces', list: [row('rs_1'), row('rs_2')] });
    await waitFor(() => state().spaces.length === 2, 'two');
    sock.deliver({ type: 'my_spaces', list: [row('rs_2')] });
    await sleep(10);
    expect(
      state()
        .spaces.map((s) => s.space)
        .sort(),
    ).toEqual(['rs_1', 'rs_2']);
    // Each subscribed once.
    expect(sock.of('subscribe').map((s) => s.space)).toEqual(['rs_1', 'rs_2']);
  });

  it('lists a delegator’s space as followed', async () => {
    const { sock } = await connected();
    sock.deliver({
      type: 'my_spaces',
      list: [row('rs_far', { origin_device: OTHER })],
    });
    await waitFor(() => state().spaces.length === 1, 'listed');
    expect(state().spaces[0]).toMatchObject({
      originDevice: OTHER,
      startedHere: false,
    });
  });

  it('is saved, so the next launch lists it before the socket', async () => {
    const { hub, sock } = await connected();
    sock.deliver({ type: 'my_spaces', list: [row('rs_1', { name: 'Kept' })] });
    await waitFor(() => state().spaces.length === 1, 'listed');
    hub.setActive(false);
    await waitFor(() => true);
    await sleep(20);
    clients.forEach((c) => c.stop());
    useFleetState.setState(initialFleet, true);
    const r = setup({ storage: hub.storage, data: hub.data });
    await r.client.start();
    expect(state().spaces.map((s) => [s.space, s.name])).toEqual([
      ['rs_1', 'Kept'],
    ]);
  });

  it('asks again after an adopt: the welcome’s list predates the move', async () => {
    const NEW = 'dev_00000000-0000-4000-8000-0000000000d4';
    const { hub, client } = setup();
    await hub.storage.set('theodore.fleet.device_id.org_test', ME);
    await client.start();
    await waitFor(() => hub.sockets.length >= 1, 'a socket');
    const s = hub.last();
    s.deliver({ type: 'challenge', nonce: NONCE });
    await waitFor(() => s.of('hello').length === 1, 'hello');
    s.deliver({ type: 'welcome', device_id: NEW, generation: 1, resume: {} });
    await waitFor(() => s.of('list_my_spaces').length === 1, 'asked again');
    const types = s.sent.map((m) => m.type);
    expect(types.indexOf('adopt')).toBeLessThan(
      types.indexOf('list_my_spaces'),
    );
  });
});

describe('refresh and the computers’ own spaces', () => {
  const listing = (spaces: object[]) => ({
    note: 'other spaces',
    truncated: false,
    spaces,
  });
  const item = (space: string, over: object = {}) => ({
    space,
    name: space,
    title: `Title ${space}`,
    project: 'theodore',
    status: 'idle',
    mode: 'edit',
    agent: 'claude',
    turns: 1,
    remote: false,
    done: false,
    updated_at: 10,
    ...over,
  });

  async function answerList(
    sock: ReturnType<ReturnType<typeof fakePlatform>['last']>,
    value: object,
  ) {
    await waitFor(
      () =>
        sock.of('request').some((r) => r.envelope.body.includes('list_spaces')),
      'list_spaces',
    );
    const req = lastRequest(sock);
    expect(req.op).toEqual({ op: 'list_spaces', project: null });
    sock.deliver({
      type: 'reply',
      envelope: await sealAs(
        {
          req_id: req.req_id,
          origin_device: req.origin_device,
          target_device: HOST,
          outcome: { outcome: 'ok', value },
        },
        HOST,
        hostKey,
        'reply',
      ),
    });
  }

  it('lists a trusted computer’s other spaces, without those followed here', async () => {
    const { client, sock } = await connected();
    sock.deliver({ type: 'my_spaces', list: [row('rs_1')] });
    sock.deliver({
      type: 'space_event',
      envelope: await event('rs_1', 1, {
        kind: 'started',
        host_device: HOST,
        origin_device: ME,
        project_id: 'p1',
        project_name: 'Theodore',
        name: 'mine',
        branch: 'th/mine',
        mode: 'edit',
        depth: 0,
      }),
    });
    await waitFor(() => state().spaces[0]?.name === 'mine', 'named');
    sock.sent = [];
    const done = client.refreshSpaces();
    expect(state().refreshing).toBe(true);
    expect(sock.of('list_my_spaces')).toHaveLength(1);
    await answerList(
      sock,
      listing([
        item('a1b2c3d4e5f6', { updated_at: 20 }),
        item('mine'),
        item('0000000000aa', { remote: true }),
        item('0000000000bb', { done: true }),
        item('0000000000ee', { status: 'archived' }),
        item('../bad'),
        item('0000000000dd', { status: 'running', updated_at: 30 }),
      ]),
    );
    await done;
    expect(state().refreshing).toBe(false);
    expect(
      state().computerSpaces.map((c) => [c.space, c.hostDevice, c.status]),
    ).toEqual([
      ['0000000000dd', HOST, 'running'],
      ['a1b2c3d4e5f6', HOST, 'idle'],
    ]);
    expect(state().computerSpaces[0]!.online).toBe(true);
    expect(state().computerSpaces[1]!.title).toBe('Title a1b2c3d4e5f6');
  });

  it('follows next_cursor: every top-level space of a busy computer, the list stable meanwhile', async () => {
    const { client, sock } = await connected();
    // 120 top-level spaces (a busy Mac), 100 then 20; the first counts
    // its two sub-spaces (a paging host lists those only as counts).
    const id = (i: number) => `00000000${String(i).padStart(4, '0')}`;
    const rows = Array.from({ length: 120 }, (_, i) =>
      item(id(i), { updated_at: 10_000 - i }),
    );
    (rows[0] as Record<string, unknown>).sub_spaces = {
      total: 2,
      running: 1,
      waiting: 0,
    };
    const reply = async (req: RemoteRequest, value: object) =>
      sock.deliver({
        type: 'reply',
        envelope: await sealAs(
          {
            req_id: req.req_id,
            origin_device: req.origin_device,
            target_device: HOST,
            outcome: { outcome: 'ok', value },
          },
          HOST,
          hostKey,
          'reply',
        ),
      });
    sock.sent = [];
    const done = client.refreshSpaces();
    await waitFor(() => sock.of('request').length === 1, 'page 1');
    const first = lastRequest(sock);
    // The first page is what an older host always read.
    expect(first.op).toEqual({ op: 'list_spaces', project: null });
    await reply(first, {
      ...listing(rows.slice(0, 100)),
      truncated: true,
      next_cursor: `9901:${id(99)}`,
    });
    await waitFor(() => sock.of('request').length === 2, 'page 2');
    // Nothing shows until every page is in.
    expect(state().computerSpaces).toEqual([]);
    const second = lastRequest(sock);
    expect(second.op).toEqual({
      op: 'list_spaces',
      project: null,
      cursor: `9901:${id(99)}`,
    });
    await reply(second, listing(rows.slice(100)));
    await done;
    const listed = state().computerSpaces;
    expect(listed.map((c) => c.space)).toEqual(rows.map((r) => r.space));
    expect(computerSubSummary(listed[0]!)).toBe('2 sub-spaces, 1 running');

    // Opened, its read names the sub-spaces: its screen's tree.
    const read = client.readSpace(HOST, id(0));
    await waitFor(() => sock.of('request').length === 3, 'read');
    await reply(lastRequest(sock), {
      note: 'n',
      space: item(id(0)),
      goal: 'g',
      branch: 'b',
      base: 'main',
      messages: [],
      sub_spaces: [
        item('0000000000k1', { parent: { space: id(0), depth: 1 } }),
        item('0000000000k2', {
          parent: { space: '0000000000k1', depth: 2 },
          status: 'running',
        }),
      ],
    });
    await read;
    const tree = computerSubTree(state().computerSpaces, HOST, id(0));
    expect(Object.keys(tree).sort()).toEqual(['0000000000k1', '0000000000k2']);
    expect(state().computerSpaces).toHaveLength(120);
  });

  it('asks the computers once the devices are listed, and only trusted ones', async () => {
    const t = setup();
    await t.client.start();
    const sock = await handshake(t.hub, [device(HOST, hostKey)]);
    await sleep(20);
    // Not trusted here: nothing asked.
    expect(sock.of('request')).toEqual([]);
    await t.client.trust(HOST, hostKey.publicKey);
    await t.client.refreshSpaces();
    // The reply never comes: it times out, the list stays empty.
    expect(state().computerSpaces).toEqual([]);
    // (asked once more after the wait)
    expect(sock.of('request')).toHaveLength(2);
  });

  it('dedupes by the fleet id the computer names, and lists top-level spaces only', async () => {
    const { client, sock } = await connected();
    // Tracked here under its fleet id; the computer calls it otherwise.
    sock.deliver({ type: 'my_spaces', list: [row('rs_1'), row('rs_2')] });
    await waitFor(() => state().spaces.length === 2, 'tracked');
    const done = client.refreshSpaces();
    await answerList(
      sock,
      listing([
        item('aaaaaaaaaaaa', { fleet_space: 'rs_1', name: 'other-name' }),
        // Its sub-space: in the followed space's own tree, not here.
        item('aaaaaaaaaaa1', { parent: { space: 'aaaaaaaaaaaa', depth: 1 } }),
        item('bbbbbbbbbbbb', { updated_at: 5 }),
        item('bbbbbbbbbbb1', {
          status: 'running',
          parent: { space: 'bbbbbbbbbbbb', depth: 1 },
        }),
        item('bbbbbbbbbbb2', { parent: { space: 'bbbbbbbbbbb1', depth: 2 } }),
        // Its parent isn't listed (done, archived): no row either.
        item('cccccccccccc', { parent: { space: 'gone', depth: 1 } }),
        // Followed here as rs_2, and a sub-space on its computer: browsed
        // in its parent's screen, not a row of the list.
        item('dddddddddddd', {
          fleet_space: 'rs_2',
          parent: { space: 'bbbbbbbbbbbb', depth: 1 },
        }),
      ]),
    );
    await done;
    const rows = state().computerSpaces;
    expect(rows.map((c) => c.space)).toEqual(['bbbbbbbbbbbb']);
    expect(
      rows[0]!.subSpaces.map((c) => [c.space, c.parent, c.status]),
    ).toEqual([
      ['bbbbbbbbbbb1', 'bbbbbbbbbbbb', 'running'],
      ['bbbbbbbbbbb2', 'bbbbbbbbbbb1', 'idle'],
      ['dddddddddddd', 'bbbbbbbbbbbb', 'idle'],
    ]);
    expect(state().spaces.map((s) => [s.space, s.nested === true])).toEqual([
      ['rs_1', false],
      ['rs_2', true],
    ]);
  });

  it('keeps an offline computer’s rows, dimmed, across a restart', async () => {
    const { client, sock, hub } = await connected();
    const done = client.refreshSpaces();
    await answerList(sock, listing([item('a1b2c3d4e5f6')]));
    await done;
    expect(state().computerSpaces.map((c) => c.online)).toEqual([true]);
    // The computer goes offline: its rows stay, dimmed.
    sock.deliver({
      type: 'devices',
      devices: [{ ...device(HOST, hostKey), online: false }],
    });
    await waitFor(() => state().computerSpaces[0]?.online === false, 'dim');
    expect(state().computerSpaces.map((c) => c.space)).toEqual([
      'a1b2c3d4e5f6',
    ]);
    // Asked again while it is away: nothing sent to it, its rows stay.
    const before = sock.of('request').length;
    await client.refreshSpaces({ quiet: true });
    expect(sock.of('request')).toHaveLength(before);
    expect(state().computerSpaces).toHaveLength(1);

    // A restart lists them before the socket says anything.
    await sleep(10);
    clients.forEach((c) => c.stop());
    useFleetState.setState(initialFleet, true);
    const r = setup({ storage: hub.storage, data: hub.data });
    await r.client.start();
    expect(state().computerSpaces.map((c) => [c.space, c.online])).toEqual([
      ['a1b2c3d4e5f6', false],
    ]);
  });

  it('a quiet refresh asks the computers only, without the spinner', async () => {
    const { client, sock } = await connected();
    sock.sent = [];
    const done = client.refreshSpaces({ quiet: true });
    expect(state().refreshing).toBe(false);
    await answerList(sock, listing([item('a1b2c3d4e5f6')]));
    await done;
    expect(sock.of('list_my_spaces')).toEqual([]);
    expect(state().computerSpaces).toHaveLength(1);
  });

  it('asks the computers again back in the foreground', async () => {
    const { hub, sock } = await connected();
    await sleep(TIMING.replyWaitMs + 20);
    const before = sock.of('request').length;
    hub.setActive(false);
    hub.setActive(true);
    await waitFor(
      () => sock.of('request').length === before + 1,
      'asked again',
    );
    expect(lastRequest(sock).op).toEqual({ op: 'list_spaces', project: null });
  });

  it('says so without a welcomed link, and sends nothing', async () => {
    const { client, hub } = setup();
    await client.refreshSpaces();
    expect(hub.sockets.flatMap((s) => s.sent)).toEqual([]);
    expect(state().refreshing).toBe(false);
    expect(state().refreshError).toBe(REFRESH_OFFLINE_TEXT);
  });

  it('a pull while the link is down waits for it, then refreshes', async () => {
    const t = setup();
    await t.client.start();
    const first = await handshake(t.hub, [device(HOST, hostKey)]);
    await waitFor(() => state().devices.length === 1, 'devices');
    await t.client.trust(HOST, hostKey.publicKey);
    await sleep(TIMING.replyWaitMs + 20);
    const before = t.hub.sockets.length;
    // The cloud drops the link; the user pulls before it is back.
    first.drop(1006);
    const done = t.client.refreshSpaces();
    expect(state().refreshing).toBe(true);
    const sock = await handshake(t.hub, [device(HOST, hostKey)], before + 1);
    await answerList(sock, listing([item('a1b2c3d4e5f6')]));
    await done;
    expect(state().refreshError).toBeNull();
    expect(state().computerSpaces.map((c) => c.space)).toEqual([
      'a1b2c3d4e5f6',
    ]);
  });

  it('clears "not connected" once the link is welcomed again', async () => {
    const t = setup();
    await t.client.start();
    const first = await handshake(t.hub, [device(HOST, hostKey)]);
    await waitFor(() => state().connection === 'connected', 'connected');
    useFleetState.setState({ refreshError: REFRESH_OFFLINE_TEXT });
    // The cloud drops the socket; the redial is welcomed.
    first.drop(1006);
    await handshake(t.hub, [device(HOST, hostKey)], 2);
    await waitFor(() => state().refreshError === null, 'cleared');
  });

  it('says which computer didn’t answer, and clears it on the next pull', async () => {
    const { client, sock } = await connected();
    await client.refreshSpaces();
    expect(state().refreshError).toMatch(/^Couldn't list the spaces on .+\.$/);
    sock.sent = [];
    const done = client.refreshSpaces();
    expect(state().refreshError).toBeNull();
    await answerList(sock, listing([item('a1b2c3d4e5f6')]));
    await done;
    expect(state().refreshError).toBeNull();
  });
});

// Protocol 13: the hub lost its storage (docs/fleet.md "Hub reset"): a
// subscription it refuses is tried again, not dropped.
describe('after a hub reset', () => {
  const refused = (space: string) => ({
    type: 'error' as const,
    code: 'fleet.not_yours',
    message: 'no such space',
    space,
  });

  it('tries a refused subscription again with backoff', async () => {
    const { sock } = await connected();
    sock.deliver({ type: 'my_spaces', list: [row('rs_1')] });
    await waitFor(() => sock.of('subscribe').length === 1, 'subscribed');
    sock.deliver(refused('rs_1'));
    await waitFor(() => sock.of('subscribe').length === 2, 'again');
    expect(sock.of('subscribe')[1]).toEqual({
      type: 'subscribe',
      space: 'rs_1',
      since: 0,
    });
    // Refused again: later (the delay doubles), still not dropped.
    sock.deliver(refused('rs_1'));
    await sleep(40);
    expect(sock.of('subscribe')).toHaveLength(2);
    await waitFor(() => sock.of('subscribe').length === 3, 'later');
    expect(state().spaces.map((s) => s.space)).toEqual(['rs_1']);
    // Its events flow: no more retries.
    sock.deliver({
      type: 'space_event',
      envelope: await event('rs_1', 1, { kind: 'status', status: 'idle' }),
    });
    await sleep(150);
    expect(sock.of('subscribe')).toHaveLength(3);
    // A space not followed here: nothing.
    sock.deliver(refused('rs_9'));
    await sleep(60);
    expect(sock.of('subscribe').map((s) => s.space)).not.toContain('rs_9');
  });

  it('subscribes at once when my_spaces lists it, or on pull-to-refresh', async () => {
    const t = setup();
    await t.client.start();
    const sock = await handshake(t.hub, [device(HOST, hostKey)]);
    await waitFor(() => state().devices.length === 1, 'devices');
    sock.deliver({ type: 'my_spaces', list: [row('rs_1'), row('rs_2')] });
    await waitFor(() => sock.of('subscribe').length === 2, 'subscribed');
    // Refused: the retry would come much later than this test waits.
    sock.deliver(refused('rs_1'));
    sock.deliver(refused('rs_2'));
    await sleep(5);
    // The host moved rs_1 here: the cloud lists it again.
    sock.deliver({ type: 'my_spaces', list: [row('rs_1')] });
    await waitFor(
      () => sock.of('subscribe').filter((s) => s.space === 'rs_1').length === 2,
      'rs_1 again',
    );
    // Pull-to-refresh: list_my_spaces, and rs_2 tried again now.
    sock.sent = [];
    void t.client.refreshSpaces();
    expect(sock.of('list_my_spaces')).toHaveLength(1);
    expect(sock.of('subscribe').map((s) => s.space)).toContain('rs_2');
  });
});

describe('a pinned computer under a new id', () => {
  const NEW_HOST = 'dev_00000000-0000-4000-8000-0000000000e5';

  it('moves the pin when the key is the same, and lists its spaces', async () => {
    const { client, sock } = await connected();
    sock.deliver({ type: 'my_spaces', list: [row('rs_1')] });
    await waitFor(() => state().spaces.length === 1, 'tracked');
    // The cloud lost the Mac's id: the same key under another one.
    sock.deliver({ type: 'devices', devices: [device(NEW_HOST, hostKey)] });
    await waitFor(
      () => state().devices.some((d) => d.deviceId === NEW_HOST && d.trusted),
      'pin moved',
    );
    expect(state().spaces[0]!.hostDevice).toBe(NEW_HOST);
    sock.sent = [];
    void client.refreshSpaces();
    await waitFor(() => sock.of('request').length === 1, 'list_spaces');
    expect(lastRequest(sock)).toMatchObject({
      target_device: NEW_HOST,
      op: { op: 'list_spaces', project: null },
    });
    // Its events (signed by the new id) are taken.
    sock.deliver({
      type: 'space_event',
      envelope: await sealAs(
        {
          space: 'rs_1',
          seq: 1,
          host_device: NEW_HOST,
          event: { kind: 'status', status: 'idle' },
        },
        NEW_HOST,
        hostKey,
        'event',
      ),
    });
    await waitFor(() => state().spaces[0]!.status === 'idle', 'event');
  });

  it('never moves a pin to another key', async () => {
    const { sock } = await connected();
    sock.deliver({ type: 'devices', devices: [device(NEW_HOST, strangerKey)] });
    await waitFor(
      () => state().devices.some((d) => d.deviceId === NEW_HOST),
      'listed',
    );
    await sleep(10);
    expect(state().devices.find((d) => d.deviceId === NEW_HOST)!.trusted).toBe(
      false,
    );
  });
});

// A host that re-announced its archived spaces (0.1.45): the phone listed
// them as "Untitled". They go once the host or the cloud says archived.
describe('archived spaces after a hub reset', () => {
  const archivedIds = Array.from(
    { length: 14 },
    (_, i) => `rs_arch${String(i).padStart(2, '0')}`,
  );
  const started = (space: string, name: string) =>
    event(space, 1, {
      kind: 'started',
      host_device: HOST,
      origin_device: ME,
      project_id: 'p1',
      project_name: 'Theodore',
      name,
      branch: 'th/x',
      mode: 'edit',
      depth: 0,
    });

  it('drops the 14 untitled ones when the host says stopped, keeps the rest', async () => {
    const { sock } = await connected();
    // Exactly the state on the phone: 14 untitled rows and live ones.
    sock.deliver({
      type: 'my_spaces',
      list: [
        ...archivedIds.map((s) => row(s, { status: null })),
        row('rs_live'),
        row('rs_done'),
      ],
    });
    await waitFor(() => state().spaces.length === 16, 'listed');
    sock.deliver({
      type: 'space_event',
      envelope: await started('rs_live', 'Live'),
    });
    sock.deliver({
      type: 'space_event',
      envelope: await started('rs_done', 'Done'),
    });
    await waitFor(
      () => state().spaces.filter((s) => s.name !== '').length === 2,
      'named',
    );
    // The updated host: a fresh `stopped` for each archived one (and a
    // titled space archived the normal way stays, archived).
    for (const s of archivedIds) {
      sock.deliver({
        type: 'space_event',
        envelope: await event(s, 4, { kind: 'status', status: 'stopped' }),
      });
    }
    sock.deliver({
      type: 'space_event',
      envelope: await event('rs_done', 2, {
        kind: 'status',
        status: 'stopped',
      }),
    });
    await waitFor(() => state().spaces.length === 2, 'dropped');
    expect(
      state()
        .spaces.map((s) => [s.space, s.name, s.status])
        .sort(),
    ).toEqual([
      ['rs_done', 'Done', 'stopped'],
      ['rs_live', 'Live', 'idle'],
    ]);
    expect(
      sock
        .of('unsubscribe')
        .map((u) => u.space)
        .sort(),
    ).toEqual(archivedIds);
  });

  it('never lists a stopped space from my_spaces; drops one tracked untitled', async () => {
    const { sock } = await connected();
    sock.deliver({
      type: 'my_spaces',
      list: [row('rs_old', { status: null })],
    });
    await waitFor(() => state().spaces.length === 1, 'tracked');
    // A cloud (before 13) lists it stopped, with a new archived one.
    sock.deliver({
      type: 'my_spaces',
      list: [
        row('rs_old', { status: 'stopped' }),
        row('rs_new', { status: 'stopped' }),
        row('rs_ok', { status: 'idle' }),
      ],
    });
    await waitFor(
      () =>
        state()
          .spaces.map((s) => s.space)
          .join() === 'rs_ok',
      'filtered',
    );
  });
});

describe('pull-to-refresh is bounded', () => {
  it('ends in time when a computer never answers, and says so', async () => {
    const hub = fakePlatform();
    const client = createFleetClient(fakeAuth().auth, keys, {
      platform: hub.platform,
      cloudUrl: CLOUD,
      // The computer's answer would be waited for far longer than the bound.
      timing: { ...TIMING, replyWaitMs: 5_000, refreshMaxMs: 80 },
      random: () => 0.5,
    });
    clients.push(client);
    await client.start();
    const sock = await handshake(hub, [device(HOST, hostKey)]);
    await waitFor(() => state().devices.length === 1, 'devices');
    await client.trust(HOST, hostKey.publicKey);
    // Untitled rows (no title, no mirror ever) don't hold it either.
    sock.deliver({ type: 'my_spaces', list: [row('rs_1'), row('rs_2')] });
    await waitFor(() => state().spaces.length === 2, 'listed');
    for (let i = 0; i < 2; i++) {
      const at = Date.now();
      const done = client.refreshSpaces();
      expect(state().refreshing).toBe(true);
      await done;
      expect(Date.now() - at).toBeLessThan(1_000);
      expect(state().refreshing).toBe(false);
      expect(state().refreshError).toBe(REFRESH_TIMEOUT_TEXT);
    }
    expect(sock.of('list_my_spaces').length).toBeGreaterThanOrEqual(2);
  });
});
