/**
 * Archiving a space from the phone, the flow itself (rules: `./archive.ts`;
 * docs/mobile.md "Archive"). Its dependencies come in, so the tests run it
 * without the app; `useArchive` binds the real ones.
 *
 * ```text
 * Archive ─▶ confirm(archiveConfirm, counts its sub-spaces)  Cancel ─▶ nothing
 *   ok ─▶ the space and its whole subtree leave the lists NOW (optimistic
 *         overlay, `src/state/optimistic.ts`) ─▶ toast "Archived · Undo"
 *         ─▶ in the background: running ─▶ fleet.stopSpace ─▶ fleet.archiveSpace
 *                               else                      ─▶ fleet.archiveSpace
 *     host ok    ─▶ track ok, onArchived (its draft goes)
 *     host error ─▶ rolled back, toast archiveErrorText · Retry
 *   Undo ─▶ the space is back NOW ─▶ fleet.unarchiveSpace(space, then its
 *           sub-spaces); an error rolls back with a Retry toast
 *   each ─▶ track space_archived {action, surface, stopped_first, outcome, code}
 */
import type { Space } from '../fleet/contract';
import type { SpaceView } from '../fleet/types';
import type { Toast } from '../state/toast';
import type { ConfirmOptions } from './native/types';
import {
  archiveConfirm,
  archiveErrorText,
  hasUnshippedChanges,
} from './archive';
import { refusalCode } from './logic';
import { isPending, runOptimistic, supersede } from '../state/optimistic';

/**
 * Where Archive was chosen, for telemetry: the drawer row's long-press menu,
 * or the space screen's "Merged #N" chip (src/ui/merged.ts).
 */
export type ArchiveSurface = 'row_menu' | 'merged_chip';

export interface ArchiveTelemetry {
  action: 'archive' | 'unarchive';
  surface: ArchiveSurface;
  stopped_first: boolean;
  outcome: 'ok' | 'failed';
  code: string | null;
}

export interface ArchiveDeps {
  fleet: {
    stopSpace: (space: string) => Promise<unknown>;
    archiveSpace: (space: string) => Promise<unknown>;
    unarchiveSpace: (space: string) => Promise<unknown>;
  };
  /** The space's mirrored row, for the unshipped-changes warning. */
  row: (
    space: string,
  ) => Pick<Space, 'pr' | 'shipped' | 'head_sha' | 'base_sha'> | null;
  /**
   * Its live sub-spaces on that computer (any depth, parents first): the
   * host archives them with it, so the confirm counts them and Undo brings
   * them back with it.
   */
  subs?: (space: string) => string[];
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  showToast: (t: Omit<Toast, 'id'>) => void;
  track: (event: 'space_archived', props: ArchiveTelemetry) => void;
  /** The host took the archive (not before): e.g. clears the space's draft. */
  onArchived?: (space: string) => void;
}

/** The optimistic key of any action on one space (one at a time). */
export const spaceKey = (space: string): string => `space:${space}`;

/** Confirms, then archives `space` at once; `true` once started. */
export async function archiveSpaceFlow(
  deps: ArchiveDeps,
  surface: ArchiveSurface,
  space: SpaceView,
): Promise<boolean> {
  const { fleet, confirm, showToast, track } = deps;
  const id = space.space;
  // Read before: once archived, the host drops their rows.
  const subs = deps.subs?.(id) ?? [];
  const ask = archiveConfirm(space, {
    unshipped: hasUnshippedChanges(deps.row(id)),
    subs: subs.length,
  });
  const sure = await confirm({
    title: ask.title,
    message: ask.message,
    confirmLabel: ask.confirmLabel,
    destructive: true,
  });
  if (!sure) return false;
  const key = spaceKey(id);
  // Another action on this space is still on its way: not twice.
  if (isPending(key)) return false;
  const archive = () =>
    runOptimistic({
      key,
      // The whole subtree leaves the lists at once.
      patch: {
        hideSpaces: [id, ...subs],
        status: ask.stopFirst ? { [id]: 'stopped' } : undefined,
      },
      call: async () => {
        if (ask.stopFirst) await fleet.stopSpace(id);
        await fleet.archiveSpace(id);
      },
      toast: showToast,
      failText: (e) => archiveErrorText(e, space.hostName),
      onFail: (e) =>
        track('space_archived', {
          action: 'archive',
          surface,
          stopped_first: ask.stopFirst,
          outcome: 'failed',
          code: refusalCode(e),
        }),
      onOk: () => {
        track('space_archived', {
          action: 'archive',
          surface,
          stopped_first: ask.stopFirst,
          outcome: 'ok',
          code: null,
        });
        deps.onArchived?.(id);
      },
    });
  const done = archive();
  showToast({
    text: 'Archived',
    action: {
      label: 'Undo',
      onPress: () => {
        // The space first: a sub-space is cut from its worktree.
        const back = () =>
          runOptimistic({
            key,
            patch: { showSpaces: [space] },
            call: async () => {
              await fleet.unarchiveSpace(id);
              for (const s of subs) await fleet.unarchiveSpace(s);
            },
            toast: showToast,
            failText: (e) => archiveErrorText(e, space.hostName),
            onOk: () =>
              track('space_archived', {
                action: 'unarchive',
                surface,
                stopped_first: false,
                outcome: 'ok',
                code: null,
              }),
            onFail: (e) =>
              track('space_archived', {
                action: 'unarchive',
                surface,
                stopped_first: false,
                outcome: 'failed',
                code: refusalCode(e),
              }),
          });
        // Undone while the archive still runs: after it, then back.
        void done.then((r) => {
          if (r === 'ok') {
            supersede(key);
            void back();
          }
        });
      },
    },
  });
  return true;
}
