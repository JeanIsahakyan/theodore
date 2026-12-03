import { autorun } from 'mobx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppInfo, UpdateInfo } from '../gen/contract';
import { RootStore } from '../stores/RootStore';
import { FakeTransport } from '../test/fakeTransport';
import { setTransport } from './transport';
import { setCommandFailureHandler } from './api';
import { CHECK_KEY, checkFailureText, checkForUpdates } from './updateCheck';

const APP: AppInfo = {
  version: '0.1.6',
  commit: 'abc',
  build_env: 'production',
  built_at: 0,
  channel: 'stable',
  update: null,
};

/** Every line the check's island item showed, in order. */
function record(store: RootStore) {
  const log: { id: number; title: string; kind: string }[] = [];
  const stop = autorun(() => {
    const i = store.island.items.find((n) => n.key === CHECK_KEY);
    if (i) log.push({ id: i.id, title: i.title, kind: i.kind });
  });
  return {
    log,
    stop,
    texts: () => log.map((l) => l.title),
    open: () => store.island.items.some((n) => n.key === CHECK_KEY),
  };
}

let transport: FakeTransport;
let store: RootStore;
let toaster: ReturnType<typeof record>;

beforeEach(() => {
  transport = new FakeTransport();
  setTransport(transport);
  store = new RootStore();
  store.ephemeral.setAppInfo(APP);
  toaster = record(store);
});

afterEach(() => {
  setCommandFailureHandler(() => {});
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => true,
  });
});

const update = (over: Partial<UpdateInfo> = {}): UpdateInfo => ({
  version: '0.1.7',
  notes: '',
  downloaded: true,
  ...over,
});

describe('checkForUpdates', () => {
  it('says checking, then that the running version is up to date', async () => {
    transport.queueResult('check_update', null);
    await checkForUpdates(store);
    expect(toaster.texts()).toEqual([
      'Checking for updates…',
      'Theodore 0.1.6 is up to date',
    ]);
    // One item, replaced in place.
    expect(store.island.items.filter((n) => n.key === CHECK_KEY)).toHaveLength(
      1,
    );
  });

  it('says downloading while the shell downloads, then leaves it to the update item', async () => {
    transport.onCall('check_update', async () => {
      // The shell's `update` event before the download starts.
      store.ephemeral.setUpdate(update({ downloaded: false }));
      await Promise.resolve();
      return update();
    });
    await checkForUpdates(store);
    expect(toaster.texts()).toEqual([
      'Checking for updates…',
      'Downloading Theodore 0.1.7…',
    ]);
    expect(toaster.open()).toBe(false);
  });

  it('gives the reason a check failed, without a second raw notice', async () => {
    const raw: string[] = [];
    setCommandFailureHandler((f) => raw.push(f.message));
    transport.onCall('check_update', () => {
      throw {
        code: 'update',
        message: "couldn't check for updates: no release for darwin-aarch64",
      };
    });
    await checkForUpdates(store);
    expect(toaster.log.at(-1)).toMatchObject({
      title: 'Couldn’t check for updates: no release for darwin-aarch64',
      kind: 'error',
    });
    expect(raw).toEqual([]);
  });

  it('says offline when offline', async () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });
    transport.onCall('check_update', () => {
      throw {
        code: 'update',
        message: "couldn't check for updates: error sending request",
      };
    });
    await checkForUpdates(store);
    expect(toaster.texts().at(-1)).toBe('You’re offline');
  });

  it('adds nothing when an update is already installed: the island says it', async () => {
    store.ephemeral.setUpdate(update());
    await checkForUpdates(store);
    expect(toaster.texts()).toEqual([]);
    expect(transport.calls).toEqual([]);
  });
});

describe('setUpdate', () => {
  it('never hides an installed update behind a found one', () => {
    store.ephemeral.setUpdate(update());
    store.ephemeral.setUpdate(update({ downloaded: false }));
    expect(store.ephemeral.readyUpdate?.version).toBe('0.1.7');
  });
});

describe('checkFailureText', () => {
  it('drops the repeated prefix and keeps the first line', () => {
    expect(
      checkFailureText(
        "couldn't check for updates: bad signature\nmore detail",
        false,
      ),
    ).toBe('Couldn’t check for updates: bad signature');
    expect(checkFailureText('download or signature check failed', false)).toBe(
      'Couldn’t check for updates: download or signature check failed',
    );
  });

  it('names an unreachable server when online, offline when not', () => {
    const msg = "couldn't check for updates: error sending request for url";
    expect(checkFailureText(msg, false)).toBe(
      'Couldn’t check for updates: the update server is unreachable',
    );
    expect(checkFailureText(msg, true)).toBe('You’re offline');
  });
});
