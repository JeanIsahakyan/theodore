/** The composer keeps its draft per space (docs/fleet.md "Drafts"):
 *  leaving a space and coming back finds the text and the files, a send
 *  clears it, a newer draft from another device lands when the box isn't
 *  focused and waits behind a hint when it is, and a restart keeps it. */
import { act } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Attachment, Space, SpaceRemote } from '../../gen/contract';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { FakeTransport } from '../../test/fakeTransport';
import { mount, settle, typeInto, type Mounted } from '../../test/dom';
import { device, status, thisDevice } from '../../test/fleet';
import { installChatLayout, uninstallChatLayout } from '../../test/chatLayout';
import { useAttachments, type Attachments } from '../attachments';
import { SpacePage } from './SpacePage';

Element.prototype.scrollIntoView ??= function () {};
(globalThis as { CSS?: { escape?: (s: string) => string } }).CSS ??= {};
globalThis.CSS.escape ??= (s: string) =>
  s.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);

const remote = (id: string): SpaceRemote => ({
  space: id,
  host_device: 'd2',
  host_name: 'Studio Mac',
  project_name: 'app',
  started_here: true,
});

const space = (id: string): Space => ({
  id,
  project: 'local:app',
  name: id,
  goal: 'Fix the login',
  branch: `theo/${id}`,
  base: 'main',
  base_sha: 'b',
  head_sha: 'h',
  worktree: '',
  status: 'idle',
  agent: 'claude',
  model: null,
  mode: 'edit',
  review_pr: null,
  pr: null,
  turns: 0,
  run: null,
  error: null,
  created_at: 0,
  updated_at: 0,
  remote: remote(id),
  turn_log: [],
});

beforeAll(installChatLayout);
afterAll(uninstallChatLayout);

let m: Mounted | null = null;
let transport: FakeTransport;
let store: RootStore;

afterEach(() => {
  m?.unmount();
  m = null;
  store?.drafts.dispose();
  document.body.innerHTML = '';
});

function fresh(keepStorage = false) {
  if (!keepStorage) localStorage.clear();
  transport = new FakeTransport();
  transport.onCall('detect_agents', () => []);
  transport.onCall('space_send', () => 'u2');
  transport.onCall('fleet_draft_put', () => true);
  setTransport(transport);
  store = new RootStore();
  store.sync.openPr = async () => {};
  store.fleet.setStatus(
    status({ devices: [thisDevice(), device({ trusted: true })] }),
  );
  store.sync.pool.put('project', 'local:app', {
    id: 'local:app',
    repo: { host: 'local', owner: '', name: 'app' },
    path: '/src/app',
    default_branch: 'main',
    status: 'ready',
    error: null,
  });
  for (const id of ['rs_1', 'rs_2'])
    store.sync.pool.put('space', id, space(id));
}

async function open(id: string) {
  m?.unmount();
  m = await mount(
    <RootStoreProvider store={store}>
      <SpacePage key={id} id={id} />
    </RootStoreProvider>,
  );
  await settle();
}

const box = () =>
  m!.host.querySelector<HTMLTextAreaElement>('.chat-input textarea')!;
const draftPuts = () =>
  transport.calls
    .filter((c) => c.cmd === 'fleet_draft_put')
    .map((c) => c.args!.req as { space: string; text: string | null });

describe('the space composer keeps its draft', () => {
  it('switching spaces keeps each one its own text', async () => {
    fresh();
    await open('rs_1');
    await typeInto(box(), 'half a thought');
    await open('rs_2');
    expect(box().value).toBe('');
    await typeInto(box(), 'another');
    await open('rs_1');
    expect(box().value).toBe('half a thought');
    await open('rs_2');
    expect(box().value).toBe('another');
  });

  it('send clears it, here and on the hub', async () => {
    fresh();
    await open('rs_1');
    await typeInto(box(), 'and the signup');
    await act(async () =>
      m!.host
        .querySelector<HTMLButtonElement>('button[aria-label="Send"]')!
        .click(),
    );
    await settle();
    expect(box().value).toBe('');
    expect(store.drafts.text('rs_1')).toBe('');
    expect(draftPuts()).toEqual([
      expect.objectContaining({ space: 'rs_1', text: null }),
    ]);
  });

  it("a newer draft lands while the box isn't focused", async () => {
    fresh();
    await open('rs_1');
    await typeInto(box(), 'mine');
    const mine = store.drafts.records.get('rs_1')!.updatedMs;
    await act(async () =>
      store.drafts.receive({
        space: 'rs_1',
        text: 'from the phone',
        updated_ms: mine + 1,
        device_id: 'dev_phone',
        device_name: 'iPhone',
      }),
    );
    expect(box().value).toBe('from the phone');
    // An older one changes nothing.
    await act(async () =>
      store.drafts.receive({
        space: 'rs_1',
        text: 'stale',
        updated_ms: mine - 1,
        device_id: 'dev_phone',
        device_name: 'iPhone',
      }),
    );
    expect(box().value).toBe('from the phone');
    expect(m!.host.querySelector('.draft-hint')).toBeNull();
  });

  it('while you type, a newer draft waits behind "Use"', async () => {
    fresh();
    await open('rs_1');
    await typeInto(box(), 'mine');
    await act(async () => box().focus());
    expect(store.drafts.focused).toBe('rs_1');
    const mine = store.drafts.records.get('rs_1')!.updatedMs;
    await act(async () =>
      store.drafts.receive({
        space: 'rs_1',
        text: 'from the phone',
        updated_ms: mine + 1,
        device_id: 'dev_phone',
        device_name: 'iPhone',
      }),
    );
    expect(box().value).toBe('mine');
    const hint = m!.host.querySelector('.draft-hint')!;
    expect(hint.textContent).toContain('Newer draft from iPhone');
    await act(async () => hint.querySelector('button')!.click());
    expect(box().value).toBe('from the phone');
    expect(m!.host.querySelector('.draft-hint')).toBeNull();
  });

  it('a restart finds it again', async () => {
    fresh();
    await open('rs_1');
    await typeInto(box(), 'before the restart');
    m!.unmount();
    m = null;
    store.drafts.dispose();
    fresh(true);
    await open('rs_1');
    expect(box().value).toBe('before the restart');
  });
});

describe('files in a box', () => {
  const file = (name: string): Attachment => ({
    id: name,
    name,
    mime: 'text/plain',
    size: 1,
    path: `/data/attachments/${name}`,
  });

  it('stay with their space when you leave and come back', async () => {
    fresh();
    let at: Attachments | null = null;
    function Box({ id }: { id: string }) {
      at = useAttachments(store.drafts, id);
      return null;
    }
    const show = async (id: string) => {
      m?.unmount();
      m = await mount(<Box key={id} id={id} />);
    };
    await show('a');
    await act(async () => at!.addSaved(file('notes.txt')));
    await show('b');
    expect(at!.items).toEqual([]);
    await show('a');
    expect(at!.items.map((p) => p.name)).toEqual(['notes.txt']);
    await act(async () => at!.clear());
    await show('b');
    await show('a');
    expect(at!.items).toEqual([]);
  });
});
