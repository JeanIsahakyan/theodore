/** New space on Theodore Cloud (docs/cloud-spaces.md "Desktop and
 *  phone"): offered once trusted, "Set up" before, sizes per plan, the
 *  hours hint, and the machine sent with the start. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { click, mount, settle, typeInto, type Mounted } from '../../test/dom';
import { FakeTransport } from '../../test/fakeTransport';
import {
  device,
  offer,
  remoteSpace,
  status,
  thisDevice,
} from '../../test/fleet';
import type { FleetDevice } from '../../gen/contract';
import { resetAgentModels } from '../useAgentModels';
import { NewSpaceModal } from './SpacePage';
import { RUN_ELSEWHERE } from './spaces';

(globalThis as { CSS?: { escape?: (s: string) => string } }).CSS ??= {};
globalThis.CSS.escape ??= (s: string) =>
  s.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);

const claude = {
  id: 'claude' as const,
  label: 'Claude',
  default_model: null,
  default_effort: null,
  models: [],
};

const cloud = (over: Partial<FleetDevice> = {}) =>
  device({
    device_id: 'cloud',
    name: 'Theodore Cloud',
    kind: 'cloud',
    os: 'linux',
    online: true,
    trusted: true,
    projects: [{ id: 'github:acme/app', name: 'acme/app' }],
    agents: [claude],
    cloud: offer({
      plan: 'pro',
      minutes_included: 2400,
      parallel_limit: 5,
      running: 1,
    }),
    ...over,
  });

let transport: FakeTransport;
let store: RootStore;
let m: Mounted | null = null;

beforeEach(() => {
  resetAgentModels();
  transport = new FakeTransport();
  transport.onCall('detect_agents', () => []);
  transport.onCall('agent_models', () => []);
  transport.onCall('project_skills', () => []);
  transport.onCall('fleet_start_space', () =>
    remoteSpace({ space: 'rs_new', status: 'starting' }),
  );
  setTransport(transport);
  store = new RootStore();
});

afterEach(() => {
  m?.unmount();
  m = null;
  document.body.innerHTML = '';
});

async function open(devices: FleetDevice[]) {
  m?.unmount();
  store.fleet.setStatus(status({ devices }));
  store.ui.openModal('new-space', [RUN_ELSEWHERE]);
  m = await mount(
    <RootStoreProvider store={store}>
      <NewSpaceModal />
    </RootStoreProvider>,
  );
  await settle();
  await settle();
}

const chip = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const menuItems = async () => {
  await click(chip('Run on'));
  await settle();
  return [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].map(
    (e) => e.textContent ?? '',
  );
};
const sizeButton = (name: RegExp) =>
  [
    ...document.querySelectorAll<HTMLButtonElement>('.cloud-machine button'),
  ].find((b) => name.test(b.getAttribute('aria-label') ?? ''))!;

describe('Run in the cloud', () => {
  it('offers "Set up Theodore Cloud" until the cloud is trusted', async () => {
    await open([thisDevice(), cloud({ trusted: false })]);
    const items = await menuItems();
    expect(items.some((t) => t.includes('Set up Theodore Cloud'))).toBe(true);
    expect(items.some((t) => t.includes('Run in the cloud'))).toBe(false);
    const setup = [...document.querySelectorAll('[role^="menuitem"]')].find(
      (e) => e.textContent?.includes('Set up Theodore Cloud'),
    );
    await click(setup);
    await settle();
    expect(store.ui.route).toMatchObject({ name: 'settings', page: 'devices' });
  });

  it('lists the trusted cloud, with sizes per plan and the hours hint', async () => {
    await open([thisDevice(), cloud()]);
    expect(chip('Run on')!.textContent).toContain('Theodore Cloud');
    expect(document.querySelector('.cloud-hint')!.textContent).toBe(
      'Uses cloud hours · 2.1 of 40.0 h used this month · 1 of 5 running',
    );
    expect(sizeButton(/^Small/).disabled).toBe(false);
    expect(sizeButton(/^Standard: needs Pro/).disabled).toBe(true);
    expect(sizeButton(/^Large: needs Team/).disabled).toBe(true);
    expect(document.querySelector('.cloud-machine-specs')!.textContent).toBe(
      '½ vCPU · 4 GiB memory · 8 GB disk',
    );
  });

  it('sends the machine picked with the start', async () => {
    const pro = offer({ plan: 'pro' });
    pro.machines[1]!.allowed = true;
    await open([thisDevice(), cloud({ cloud: pro })]);
    await click(sizeButton(/^Standard/));
    await settle();
    await typeInto(document.querySelector('textarea')!, 'Fix the login');
    const create = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.trim().startsWith('Create'),
    )!;
    await click(create);
    await settle();
    const call = transport.calls.find((c) => c.cmd === 'fleet_start_space')!;
    expect(call.args).toMatchObject({
      req: { device_id: 'cloud', project_id: 'github:acme/app' },
      machine: 'standard',
    });
  });

  it('asks to connect an agent when the cloud runs none', async () => {
    await open([thisDevice(), cloud({ agents: [] })]);
    const connect = document.querySelector<HTMLButtonElement>(
      '.cloud-connect-agent',
    )!;
    expect(connect.textContent).toBe('Connect an agent');
    await click(connect);
    await settle();
    expect(store.ui.route).toMatchObject({ name: 'settings', page: 'cloud' });
  });
});
