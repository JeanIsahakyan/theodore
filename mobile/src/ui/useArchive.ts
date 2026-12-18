/**
 * Archiving a space from the drawer row's long-press menu: `archiveSpaceFlow`
 * (`./archiveFlow.ts`) bound to the app's fleet client, store, alert, toast
 * and telemetry.
 *
 * The request goes over the fleet link of the active account (the client is
 * redialed as it on a switch): a space of another account isn't listed here.
 */
import { useCallback } from 'react';
import { spaceDraftKey } from '../fleet/drafts';
import type { SpaceView } from '../fleet/types';
import { useServices } from '../services';
import { clearDraft } from '../state/drafts';
import { useFleetState } from '../state/fleet';
import { showToast } from '../state/toast';
import { track } from '../telemetry/log';
import { archiveSpaceFlow, type ArchiveSurface } from './archiveFlow';
import { confirm } from './native';
import { subSpaceRows } from './subSpaceTree';

export type { ArchiveSurface } from './archiveFlow';

/** Confirms, then archives `space` at once (the host follows); `true` once started. */
export function useArchive(
  surface: ArchiveSurface,
): (space: SpaceView) => Promise<boolean> {
  const { fleet } = useServices();
  return useCallback(
    (space: SpaceView) =>
      archiveSpaceFlow(
        {
          fleet,
          row: (id) => useFleetState.getState().mirrors[id]?.space ?? null,
          subs: (id) =>
            subSpaceRows(
              id,
              useFleetState.getState().mirrors[id]?.subSpaces ?? {},
            ).map((r) => r.sub.space),
          confirm,
          showToast,
          track,
          // Archived from here: its draft goes, here and on your other
          // devices (once the host took it, not before).
          onArchived: (id) => clearDraft(spaceDraftKey(id)),
        },
        surface,
        space,
      ),
    [fleet, surface],
  );
}
