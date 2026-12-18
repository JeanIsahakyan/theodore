/** Space actions that change the list before the core answers
 *  (`stores/optimistic.ts`): the row is gone, pinned or stopping at once, and
 *  comes back with an error toast (Retry) if the core refuses. */
import { api } from '../../core/api';
import type { Space } from '../../gen/contract';
import type { UiStore } from '../../stores/UiStore';
import type { RootStore } from '../../stores/RootStore';
import { subtreeOf } from './subspaces';

const status = (id: string, s: Space['status']) => ({
  model: 'space' as const,
  id,
  patch: { status: s },
});

/** Archive the space and, with it, every live sub-space: all of them leave
 *  the list in the same frame. Resolves once the core answered. */
export async function archiveSpaceNow(
  store: RootStore,
  space: Pick<Space, 'id'>,
): Promise<void> {
  const subs = subtreeOf(space.id, store.models.spaces.all(), false);
  await store.optimistic.run({
    key: `archive:${space.id}`,
    patches: [space, ...subs].map((s) => status(s.id, 'archived')),
    call: () => api.archiveSpace(space.id, true),
    failure: 'Couldn’t archive the space',
  });
}

/** Unarchive the space, then the sub-spaces archived under it, nearest
 *  first (a child needs its parent's worktree base). */
export async function unarchiveSpaceNow(
  store: RootStore,
  space: Pick<Space, 'id'>,
  subs: Pick<Space, 'id'>[] = [],
): Promise<void> {
  await store.optimistic.run({
    key: `unarchive:${space.id}`,
    patches: [space, ...subs].map((s) => status(s.id, 'idle')),
    call: async () => {
      await api.unarchiveSpace(space.id, true);
      for (const s of subs) await api.unarchiveSpace(s.id, true);
    },
    failure: 'Couldn’t unarchive the space',
  });
}

export async function pinSpaceNow(
  store: RootStore,
  space: Pick<Space, 'id' | 'pinned'>,
): Promise<void> {
  const pinned = !(space.pinned ?? false);
  await store.optimistic.run({
    key: `pin:${space.id}`,
    patches: [{ model: 'space', id: space.id, patch: { pinned } }],
    call: () => api.setSpacePinned({ space: space.id, pinned }, true),
    failure: pinned ? 'Couldn’t pin the space' : 'Couldn’t unpin the space',
  });
}

/** Stops the running turn; the row says so before the turn has ended. */
export async function stopSpaceNow(
  store: RootStore,
  space: Pick<Space, 'id' | 'run'>,
): Promise<void> {
  const { run } = space;
  await store.optimistic.run({
    key: `stop:${space.id}`,
    apply: () => {
      if (run) store.ephemeral.markStopping(run, true);
      return () => {
        if (run) store.ephemeral.markStopping(run, false);
      };
    },
    call: () => api.spaceStop(space.id, true),
    failure: 'Couldn’t stop the agent',
  });
}

/** Steps back off the page of a space that is being archived, at once: the
 *  space is gone from the list already. */
export function leaveArchived(ui: UiStore, id: string): void {
  if (ui.route.name === 'space' && ui.route.id === id) ui.goBack();
}
