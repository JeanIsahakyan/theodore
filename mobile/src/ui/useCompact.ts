/**
 * "Compact now" from the drawer row's menu: the plain message `/compact`
 * through the fleet's normal send (the host queues it behind a running turn,
 * docs/fleet.md "Sends queue"). `true` once the host took it.
 */
import { useCallback } from 'react';
import type { SpaceView } from '../fleet/types';
import { useServices } from '../services';
import { showToast } from '../state/toast';
import { COMPACT_MESSAGE } from './contextMeter';
import { errorText } from './logic';

export function useCompact(): (space: SpaceView) => Promise<boolean> {
  const { fleet } = useServices();
  return useCallback(
    (space: SpaceView) =>
      fleet
        .send(space.space, COMPACT_MESSAGE)
        .then(() => {
          showToast({ text: 'Compacting the context…' });
          return true;
        })
        .catch((e: unknown) => {
          showToast({ text: `Couldn't compact: ${errorText(e)}` });
          return false;
        }),
    [fleet],
  );
}
