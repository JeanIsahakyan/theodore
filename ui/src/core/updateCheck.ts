/** "Check for Updates…" (app menu): one island item that says what's
 *  happening — checking, downloading, up to date, or why the check failed.
 *  The shell's `check_update` downloads and installs before it answers;
 *  the `update` event it sends first (`downloaded: false`) is what flips
 *  the item to "Downloading…". Once an update is installed the item goes:
 *  the island's update item ("Restart to update") says it, once. */
import { reaction } from 'mobx';
import type { RootStore } from '../stores/RootStore';
import type { NotifyInput } from '../stores/IslandStore';
import { api, CommandFailure } from './api';

/** The island key of the check's item: each step replaces the last. */
export const CHECK_KEY = 'update-check';

const NETWORK =
  /offline|dns|network|connect|timed? ?out|sending request|unreachable/i;

/** Why a check failed, as one line. Offline (the browser says so, or
 *  the host is unreachable) is just "You're offline"; otherwise the shell's
 *  first line, minus the "couldn't check for updates:" it already starts
 *  with. */
export function checkFailureText(message: string, offline: boolean): string {
  if (offline) return 'You’re offline';
  const line =
    message
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? '';
  const reason = line.replace(/^couldn['’]t check for updates:\s*/i, '');
  if (NETWORK.test(reason)) {
    return 'Couldn’t check for updates: the update server is unreachable';
  }
  return reason
    ? `Couldn’t check for updates: ${reason}`
    : 'Couldn’t check for updates';
}

export function isOffline(store: RootStore): boolean {
  return (
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    !store.ephemeral.hostStatus.online
  );
}

let running: Promise<void> | null = null;

/** Runs a check with island feedback; a second call while one runs joins it. */
export function checkForUpdates(store: RootStore): Promise<void> {
  running ??= run(store).finally(() => (running = null));
  return running;
}

async function run(store: RootStore): Promise<void> {
  // Already installed: the island says it, nothing to add.
  if (store.ephemeral.readyUpdate) return;
  const say = (n: Omit<NotifyInput, 'key'>) =>
    store.notify({ ...n, key: CHECK_KEY });
  say({
    kind: 'info',
    title: 'Checking for updates…',
    busy: true,
    sticky: true,
  });
  // The shell announces an update before downloading it.
  const stop = reaction(
    () => store.ephemeral.appInfo?.update,
    (u) => {
      if (u && !u.downloaded) {
        say({
          kind: 'info',
          title: `Downloading Theodore ${u.version}…`,
          busy: true,
          sticky: true,
        });
      }
    },
  );
  try {
    const info = await api.checkUpdate(true);
    if (info) {
      // The update item takes over from here.
      store.island.dismissKey(CHECK_KEY);
    } else {
      const v = store.ephemeral.appInfo?.version;
      say({
        kind: 'done',
        title: v ? `Theodore ${v} is up to date` : 'Theodore is up to date',
      });
    }
  } catch (e) {
    const message = e instanceof CommandFailure ? e.message : String(e);
    say({ kind: 'error', title: checkFailureText(message, isOffline(store)) });
  } finally {
    stop();
  }
}
