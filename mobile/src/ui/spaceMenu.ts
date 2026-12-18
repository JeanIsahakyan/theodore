/**
 * The space menu (docs/mobile.md "Archive"): what a long press on a drawer
 * row offers. Pure, so the tests read it; the per-platform menu is
 * `src/components/space-menu{.ios,.android,}.tsx`.
 *
 * ```text
 * long press a row (iOS / Android), right-click or ⋯ (web)
 *   ─▶ ╭ ⌸ Archive ╮   only when canArchive (src/ui/archive.ts); no item ─▶ no menu
 * ```
 */
import type { SymbolName } from '../components/symbol-image';
import type { FleetDeviceView, SpaceView } from '../fleet/types';
import type { Space } from '../fleet/contract';
import { canArchive } from './archive';
import { canCompactNow } from './contextMeter';

export type SpaceMenuItemId = 'archive' | 'compact';

export interface SpaceMenuItem {
  id: SpaceMenuItemId;
  label: string;
  icon: SymbolName;
  /** Drawn in the danger color, iOS `destructive` role. */
  destructive: boolean;
}

const ARCHIVE: SpaceMenuItem = {
  id: 'archive',
  label: 'Archive',
  icon: 'archive',
  destructive: true,
};

const COMPACT: SpaceMenuItem = {
  id: 'compact',
  label: 'Compact now',
  icon: 'compact',
  destructive: false,
};

/**
 * Whether "Compact now" is offered: the host takes this phone's messages
 * (same rule as Archive), the agent is Claude and the space isn't running,
 * archived or starting. `row` is the mirrored space row (its agent); none
 * yet: not offered.
 */
export function canCompactSpace(
  space: SpaceView,
  devices: readonly FleetDeviceView[],
  row: Pick<Space, 'agent' | 'status'> | null | undefined,
): boolean {
  if (!row || !canArchive(space, devices)) return false;
  return canCompactNow({
    agent: row.agent,
    status: space.status,
    archived: space.archived || row.status === 'archived',
  });
}

/** The menu's items for `space`; empty when nothing can be done to it here. */
export function spaceMenuItems(
  space: SpaceView,
  devices: readonly FleetDeviceView[],
  row?: Pick<Space, 'agent' | 'status'> | null,
): SpaceMenuItem[] {
  const items: SpaceMenuItem[] = [];
  if (canCompactSpace(space, devices, row)) items.push(COMPACT);
  if (canArchive(space, devices)) items.push(ARCHIVE);
  return items;
}

/** What each item runs; `archive` is `useArchive`'s flow. */
export interface SpaceMenuActions {
  archive: (space: SpaceView) => Promise<boolean>;
  /** Sends `/compact` through the normal send path. */
  compact: (space: SpaceView) => Promise<boolean>;
}

/** Runs the chosen item on `space`; `true` when it went through. */
export function runSpaceMenuItem(
  id: SpaceMenuItemId,
  space: SpaceView,
  actions: SpaceMenuActions,
): Promise<boolean> {
  switch (id) {
    case 'archive':
      return actions.archive(space);
    case 'compact':
      return actions.compact(space);
    default:
      return Promise.resolve(false);
  }
}
