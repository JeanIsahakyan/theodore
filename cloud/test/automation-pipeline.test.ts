// The whole automation path on a real hub: trigger ─▶ run ─▶ signed
// start_space (verified with the automation device's key, `source` in
// Rust's order) ─▶ a fake host's signed reply and events ─▶ RunUpdates
// told to the provider; follow-ups, stop, fallback, no target.
import { describe, expect, it } from 'vitest';
import type { RemoteRequest, ServerMessage } from '../src/gen/fleet';
import { verifyEnvelope } from '../src/fleet/wire';
import { fingerprint } from '../src/mcp/crypto';
import type { Device } from './fleet-harness';
import { trigger, wired } from './automation-harness';

type Req = Extract<ServerMessage, { type: 'request' }>;

const ORG = 'org_1';
const USER = 'user_1';

async function eventually<T>(f: () => T | undefined): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const v = f();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out');
}

async function nextRequest(d: Device) {
  const req: Req = await eventually(() => d.take('request')[0]);
  return {
    req,
    body: JSON.parse(req.envelope.body) as RemoteRequest & {
      op: Record<string, unknown>;
    },
  };
}

/** A computer that runs automation: trusted both ways, auto mode Edit. */
async function setup(o: { protocol?: number; auto?: boolean } = {}) {
  const w = wired();
  const { h, d, device } = w;
  const mac = await h.device(USER, 'mac');
  mac.protocol = o.protocol ?? 15;
  await mac.connect();
  const card = await device.card(ORG, USER);
  // The computer trusts the automation device and gives it auto mode Edit.
  mac.infoOver = {
    mcp_auto:
      o.auto === false
        ? []
        : [{ device_id: card.id, auto: 'edit', until_ms: null }],
  };
  await mac.connect();
  await device.trust(ORG, USER, mac.id!, await fingerprint(mac.publicKey));
  await d.saveConnection(ORG, USER, {
    provider: 'github',
    account_id: 'inst_1',
    account_name: 'acme',
    secret: { token: 't' },
  });
  d.recordIdentity('github', '42', ORG, USER, 'octo');
  d.putRepo(ORG, 'acme/app', {
    enabled: true,
    run_on: 'computer_first',
    device_id: mac.id,
  });
  mac.clear();
  return { ...w, mac, card };
}

describe('automation pipeline', () => {
  it('runs a GitHub trigger on the computer and reports every milestone', async () => {
    const { h, d, provider, mac, card, settle } = await setup();
    const out = await d.trigger(trigger());
    expect(out.kind).toBe('started');
    const runId = (out as { run: string }).run;

    // A start_space signed by the automation device, `source` last.
    const { req, body } = await nextRequest(mac);
    const autoKey = h.hub
      .listDevices(USER)
      .find((x) => x.device_id === card.id)!.public_key;
    expect(await verifyEnvelope(autoKey, req.envelope, 'request')).toBe(true);
    expect(req.envelope.device_id).toBe(card.id);
    expect(Object.keys(body.op)).toEqual([
      'op',
      'space',
      'project_id',
      'goal',
      'mode',
      'agent',
      'model',
      'effort',
      'parent',
      'depth',
      'attachments',
      'machine',
      'source',
    ]);
    expect(body.op.project_id).toBe('github:acme/app');
    expect(body.op.mode).toBe('edit');
    expect(body.op.goal).toBe('fix the login bug');
    const source = body.op.source as Record<string, unknown>;
    expect(Object.keys(source)).toEqual([
      'kind',
      'url',
      'title',
      'repo',
      'branch',
      'base',
      'ship',
      'run_id',
    ]);
    expect(source).toEqual({
      kind: 'github',
      url: 'https://github.com/acme/app/issues/12',
      title: 'acme/app#12: Fix login',
      repo: 'acme/app',
      branch: null,
      base: null,
      ship: 'draft_pr',
      run_id: runId,
    });
    const space = body.op.space as string;
    expect(d.runs(ORG, USER)[0]).toMatchObject({
      status: 'starting',
      space,
      device: { id: mac.id, kind: 'computer', name: 'mac' },
    });

    // The host takes it and runs.
    await mac.send({
      type: 'claim',
      req_id: body.req_id,
      generation: req.generation,
    });
    await mac.reply(body.req_id, {
      outcome: 'ok',
      value: { space, name: 'Fix login', branch: 'fix-login' },
    });
    await settle();
    expect(provider.kinds()).toEqual(['accepted', 'started']);
    expect(provider.reports[1]!.update).toEqual({
      kind: 'started',
      device_name: 'mac',
      space_url: `https://app.theodore.test/s/${space}`,
    });
    // The reply state the provider returned is handed back next time.
    expect(provider.reports[1]!.reply).toEqual({ issue: 12, n: 1 });

    await mac.emit(space, 1, {
      kind: 'started',
      host_device: mac.id!,
      origin_device: card.id,
      project_id: 'github:acme/app',
      project_name: 'app',
      name: 'Fix login',
      branch: 'fix-login',
      mode: 'edit',
      depth: 0,
    });
    await mac.emit(space, 2, {
      kind: 'question',
      ask_id: 'a1',
      questions: [{ question: 'Which login?', options: [], multi: false }],
    });
    await settle();
    expect(provider.reports.at(-1)!.update).toEqual({
      kind: 'question',
      text: 'Which login?',
      space_url: `https://app.theodore.test/s/${space}`,
    });
    expect(d.runs(ORG, USER)[0]!.status).toBe('waiting');

    await mac.emit(space, 3, {
      kind: 'reply',
      turn: 1,
      text: 'Fixed the token check.',
    });
    await mac.emit(space, 4, { kind: 'turn_ended', turn: 1, outcome: 'done' });
    await mac.emit(space, 5, {
      kind: 'mirror',
      model: 'space',
      id: space,
      data: { pr_url: 'https://github.com/acme/app/pull/13' },
    });
    // A replayed or forged event changes nothing.
    await mac.emit(space, 5, {
      kind: 'turn_ended',
      turn: 1,
      outcome: 'failed',
    });
    await settle();
    expect(provider.kinds()).toEqual([
      'accepted',
      'started',
      'question',
      'finished',
      'pr',
    ]);
    expect(provider.reports[3]!.update).toEqual({
      kind: 'finished',
      summary: 'Fixed the token check.',
      pr_url: null,
    });
    expect(d.runs(ORG, USER)[0]).toMatchObject({
      status: 'done',
      pr_url: 'https://github.com/acme/app/pull/13',
    });

    // Another mention on the thread: a follow-up into the same space.
    const f = await d.trigger(trigger({ task: 'also add a test' }));
    expect(f).toEqual({ kind: 'followup', run: runId, ok: true });
    const send = await nextRequest(mac);
    expect(send.body.op).toMatchObject({
      op: 'send',
      space,
      text: 'also add a test',
    });
    expect(await verifyEnvelope(autoKey, send.req.envelope, 'request')).toBe(
      true,
    );

    // And stop.
    const s = await d.trigger(trigger({ kind: 'stop', task: '' }));
    expect(s).toEqual({ kind: 'stopped', run: runId });
    const stop = await nextRequest(mac);
    expect(stop.body.op).toEqual({ op: 'stop', space });
    await mac.emit(space, 6, {
      kind: 'turn_ended',
      turn: 2,
      outcome: 'stopped',
    });
    await settle();
    expect(provider.kinds().at(-1)).toBe('stopped');
    expect(d.runs(ORG, USER)[0]!.status).toBe('stopped');
  });

  it('drops a redelivery: one run, one start', async () => {
    const { d, mac } = await setup();
    const t = trigger();
    expect((await d.trigger(t)).kind).toBe('started');
    expect(await d.trigger(t)).toEqual({ kind: 'dropped', why: 'duplicate' });
    await nextRequest(mac);
    await new Promise((r) => setTimeout(r, 20));
    expect(mac.take('request')).toEqual([]);
    expect(d.runs(ORG, USER)).toHaveLength(1);
  });

  it('ignores events not signed by the pinned host', async () => {
    const { h, d, provider, mac, settle } = await setup();
    await d.trigger(trigger());
    const { req, body } = await nextRequest(mac);
    const space = body.op.space as string;
    await mac.send({
      type: 'claim',
      req_id: body.req_id,
      generation: req.generation,
    });
    await mac.reply(body.req_id, {
      outcome: 'ok',
      value: { space, name: 'x', branch: 'b' },
    });
    await settle();
    // Another device of the user claims to be the host: the hub refuses it,
    // and even a forwarded one would not verify against mac's pinned key.
    const other = await h.device(USER, 'other');
    await other.connect();
    await other.emit(space, 9, {
      kind: 'turn_ended',
      turn: 1,
      outcome: 'done',
    });
    await settle();
    expect(provider.kinds()).toEqual(['accepted', 'started']);
  });

  it('refuses with no_target when no computer can take it and no cloud', async () => {
    const { d, provider, mac } = await setup({ auto: false });
    const out = await d.trigger(trigger());
    expect(out.kind).toBe('refused');
    expect(provider.kinds()).toEqual([
      'accepted',
      'refused:automation.no_target',
    ]);
    expect(provider.reports[1]!.update).toMatchObject({
      link: 'https://app.theodore.test/automation',
    });
    expect(mac.take('request')).toEqual([]);
    expect(d.runs(ORG, USER)[0]!.status).toBe('refused');
  });

  it('stops using a computer once it is untrusted', async () => {
    const { d, provider, mac, device } = await setup();
    await device.untrust(USER, mac.id!);
    await d.trigger(trigger());
    expect(provider.kinds()).toEqual([
      'accepted',
      'refused:automation.no_target',
    ]);
    expect(mac.take('request')).toEqual([]);
  });

  it('skips a computer below protocol 15', async () => {
    const { d, provider } = await setup({ protocol: 14 });
    await d.trigger(trigger());
    expect(provider.kinds()).toEqual([
      'accepted',
      'refused:automation.no_target',
    ]);
  });

  it('cloud_first: the cloud host first, the computer when the cloud says no', async () => {
    const { h, d, device, mac, settle, provider } = await setup();
    d.putRepo(ORG, 'acme/app', {
      enabled: true,
      run_on: 'cloud_first',
      device_id: mac.id,
    });
    // A cloud host: another fleet device of the user, trusting the
    // automation device (CloudSpacesPort.ensureHost hands its key over).
    const cloud = await h.device(USER, 'cloud-host');
    cloud.infoOver = { kind: 'daemon', os: 'linux' };
    await cloud.connect();
    const asked: unknown[] = [];
    (device as unknown as { env: { cloud: unknown } }).env.cloud = {
      ensureHost: async (i: unknown) => {
        asked.push(i);
        return {
          ok: true,
          device_id: cloud.id!,
          public_key: cloud.publicKey,
          name: 'Theodore Cloud',
        };
      },
    };
    await d.trigger(trigger());
    expect(asked).toHaveLength(1);
    const first = await nextRequest(cloud);
    expect(first.body.op.project_id).toBe('github:acme/app');
    // The cloud host doesn't have the project: the run falls back to mac.
    await cloud.send({
      type: 'claim',
      req_id: first.body.req_id,
      generation: first.req.generation,
    });
    await cloud.reply(first.body.req_id, {
      outcome: 'err',
      code: 'fleet.invalid',
      message: 'unknown project',
    });
    await settle();
    const second = await nextRequest(mac);
    const space = second.body.op.space as string;
    expect(space).not.toBe(first.body.op.space);
    await mac.send({
      type: 'claim',
      req_id: second.body.req_id,
      generation: second.req.generation,
    });
    await mac.reply(second.body.req_id, {
      outcome: 'ok',
      value: { space, name: 'x', branch: 'b' },
    });
    await settle();
    expect(provider.kinds()).toEqual(['accepted', 'started']);
    expect(d.runs(ORG, USER)[0]).toMatchObject({
      status: 'running',
      space,
      device: { id: mac.id, kind: 'computer' },
    });
  });
});
