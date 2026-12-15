/** A changed-file chip in a space's chat, clicked: the space's Changes pane
 *  opens on it. A space that runs on another device has no worktree here
 *  and nothing is fetched from its host, so the click says where the file
 *  is instead of doing nothing. */
import type { RootStore } from '../../stores/RootStore';
import { remoteFilesNote, remoteOf } from './spaces';

export function openSpaceFile(
  store: RootStore,
  spaceId: string,
  path: string | null,
): void {
  const remote = store.models.spaces.get(spaceId);
  const host = remote ? remoteOf(remote) : null;
  if (host) {
    store.notify({ kind: 'info', warn: true, title: remoteFilesNote(host) });
    return;
  }
  store.ephemeral.openSpaceChanges(spaceId, path);
}
