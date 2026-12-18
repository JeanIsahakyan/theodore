import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpaceView } from '../src/fleet/types';
import { initialFleet, useFleetState } from '../src/state/fleet';
import {
  live,
  overlaySpaces,
  resetOptimistic,
  useOptimistic,
} from '../src/state/optimistic';
import { hideToast, useToast } from '../src/state/toast';
import { archiveSpaceFlow, type ArchiveDeps } from '../src/ui/archiveFlow';

const sp = (id: string, over: Partial<SpaceView> = {}): SpaceView => ({
  space: id,
  hostDevice: 'dev',
  hostName: 'mac',
  originDevice: 'me',
  projectName: 'p',
  name: id,
  branch: 'b',
  status: 'idle',
  mode: 'edit',
  lastReply: null,
  question: null,
  startedHere: true,
  error: null,
  ...over,
});

const shown = () =>
  overlaySpaces(
    useFleetState.getState().spaces,
    live(
      useOptimistic.getState().entries,
      useFleetState.getState(),
      Date.now(),
    ),
  ).map((s) => s.space);

const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(archive: () => Promise<unknown>, subs: string[] = []) {
  const fleet = {
    stopSpace: vi.fn(async () => {}),
    archiveSpace: vi.fn(archive),
    unarchiveSpace: vi.fn(async (_s: string) => {}),
  };
  const track = vi.fn();
  const onArchived = vi.fn();
  const deps: ArchiveDeps = {
    fleet,
    row: () => null,
    subs: () => subs,
    confirm: async () => true,
    showToast: (t) => useToast.setState({ toast: { ...t, id: 1 } }),
    track,
    onArchived,
  };
  return { fleet, track, onArchived, deps };
}

beforeEach(() => {
  resetOptimistic();
  hideToast();
  useFleetState.setState({ ...initialFleet, spaces: [sp('a'), sp('b')] });
});

describe('archiveSpaceFlow (optimistic)', () => {
  it('hides the space before the host answers, then settles', async () => {
    let finish!: () => void;
    const { deps, track, onArchived } = setup(
      () => new Promise<void>((r) => (finish = r)),
    );
    const ok = await archiveSpaceFlow(deps, 'row_menu', sp('a'));
    expect(ok).toBe(true);
    expect(shown()).toEqual(['b']);
    expect(useToast.getState().toast?.text).toBe('Archived');
    expect(track).not.toHaveBeenCalled();
    finish();
    await tick();
    expect(track).toHaveBeenCalledWith(
      'space_archived',
      expect.objectContaining({ action: 'archive', outcome: 'ok' }),
    );
    expect(onArchived).toHaveBeenCalledWith('a');
  });

  it('rolls back with a Retry toast when the host refuses', async () => {
    const { deps, track, onArchived } = setup(async () => {
      throw new Error('boom');
    });
    await archiveSpaceFlow(deps, 'row_menu', sp('a'));
    await tick();
    expect(shown()).toEqual(['a', 'b']);
    expect(onArchived).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledWith(
      'space_archived',
      expect.objectContaining({ outcome: 'failed' }),
    );
    expect(useToast.getState().toast?.action?.label).toBe('Retry');
  });

  it('hides the whole subtree and Undo brings it back', async () => {
    const { deps, fleet } = setup(async () => {}, ['s1', 's2']);
    useFleetState.setState({
      spaces: [sp('a'), sp('s1'), sp('s2'), sp('b')],
    });
    await archiveSpaceFlow(deps, 'row_menu', sp('a'));
    expect(shown()).toEqual(['b']);
    await tick();
    // The host archived them: the snapshot drops them.
    useFleetState.setState({ spaces: [sp('b')] });
    useToast.getState().toast?.action?.onPress();
    await tick();
    expect(shown()).toContain('a');
    expect(fleet.unarchiveSpace.mock.calls.map((c) => c[0])).toEqual([
      'a',
      's1',
      's2',
    ]);
  });

  it('stops a running space first, in the background', async () => {
    const { deps, fleet } = setup(async () => {});
    useFleetState.setState({ spaces: [sp('a', { status: 'running' })] });
    await archiveSpaceFlow(deps, 'row_menu', sp('a', { status: 'running' }));
    await tick();
    expect(fleet.stopSpace).toHaveBeenCalledWith('a');
    expect(fleet.archiveSpace).toHaveBeenCalledWith('a');
  });

  it('ignores a second archive while one is pending', async () => {
    const { deps, fleet } = setup(() => new Promise(() => {}));
    expect(await archiveSpaceFlow(deps, 'row_menu', sp('a'))).toBe(true);
    expect(await archiveSpaceFlow(deps, 'row_menu', sp('a'))).toBe(false);
    expect(fleet.archiveSpace).toHaveBeenCalledTimes(1);
  });
});
