// A push names the space by its title (the host's cursor, its mirrored
// row), else its started name, its project, or "Theodore": never its id
// (docs/fleet.md "Hub reset", docs/mobile.md "Notifications").
import { describe, expect, it } from 'vitest';
import { Harness, startSpace } from './fleet-harness';

const TOKEN = 'ExponentPushToken[title]';

/** The phone started `space` on the mac and is away. */
async function setup(space = 'rs_t') {
  const h = new Harness();
  const mac = await h.device('user_1', 'mac');
  const phone = await h.phone();
  await mac.connect();
  await phone.connect();
  await phone.send({ type: 'register_push', provider: 'expo', token: TOKEN });
  await startSpace(phone, mac, space);
  await phone.disconnect();
  return { h, mac, phone };
}

const finished = async (
  mac: Awaited<ReturnType<typeof setup>>['mac'],
  space: string,
  seq: number,
) => mac.emit(space, seq, { kind: 'status', status: 'idle' });

const texts = (h: Harness) =>
  h.takePushes().map((p) => [p.title, p.body] as const);

describe('push titles', () => {
  it('use the mirrored row’s title, kept current', async () => {
    const { h, mac } = await setup();
    await mac.emit('rs_t', 1, {
      kind: 'mirror',
      model: 'space',
      id: 'rs_t',
      data: { title: 'Fix the login page.', goal: 'x', name: 'space-3' },
    });
    await finished(mac, 'rs_t', 2);
    await mac.emit('rs_t', 3, { kind: 'status', status: 'running' });
    await mac.emit('rs_t', 4, {
      kind: 'mirror',
      model: 'space',
      id: 'rs_t',
      data: { title: null, goal: 'Port the parser\nmore', name: 'space-3' },
    });
    await finished(mac, 'rs_t', 5);
    expect(texts(h)).toEqual([
      ['mac · Fix the login page', 'Fix the login page finished'],
      ['mac · Port the parser', 'Port the parser finished'],
    ]);
  });

  it('after a hub reset, come from the host’s re-announce', async () => {
    const { h, mac, phone } = await setup();
    const oldPhone = phone.id!;
    await h.wipe();
    await mac.connect({
      spaces: [
        {
          space: 'rs_t',
          seq: 4,
          origin_device: oldPhone,
          title: 'Ship the release',
          project: 'theodore',
        },
        { space: 'rs_u', seq: 2, origin_device: oldPhone, project: 'site' },
      ],
    });
    await phone.connect();
    await phone.send({ type: 'register_push', provider: 'expo', token: TOKEN });
    await mac.send({ type: 'rehome', previous: oldPhone, device: phone.id! });
    await phone.disconnect();
    await finished(mac, 'rs_t', 1);
    await finished(mac, 'rs_u', 1);
    expect(texts(h)).toEqual([
      ['mac · Ship the release', 'Ship the release finished'],
      // No title: its project.
      ['mac · site', 'site finished'],
    ]);
  });

  it('never show an id: no title, no name, no project', async () => {
    const { h, mac } = await setup('rs_0123456789abcdef');
    await finished(mac, 'rs_0123456789abcdef', 1);
    await mac.raise({
      ask_id: 'ask_x',
      space: 'rs_0123456789abcdef',
      host_device: mac.id!,
      from: '',
      questions: [{ question: 'Which?', options: ['a', 'b'], multi: false }],
    });
    const pushes = h.takePushes();
    expect(pushes.map((p) => p.title)).toEqual([
      'mac · Theodore',
      'mac · Theodore',
    ]);
    for (const p of pushes) {
      expect(`${p.title} ${p.body}`).not.toMatch(/rs_|dev_/);
      // The tap still opens the space.
      expect(p.data.space).toBe('rs_0123456789abcdef');
    }
  });

  it('a cursor never names another host’s space', async () => {
    const { h, mac } = await setup();
    const mini = await h.device('user_1', 'mini');
    await mini.connect({
      spaces: [{ space: 'rs_t', seq: 1, title: 'Not yours' }],
    });
    await finished(mac, 'rs_t', 1);
    expect(texts(h)).toEqual([['mac · Theodore', 'Theodore finished']]);
  });
});
