import { describe, expect, it, vi } from 'vitest';
import type { RootStore } from '../../stores/RootStore';
import { openSpaceFile } from './openFile';

function store(space: unknown) {
  const notify = vi.fn();
  const openSpaceChanges = vi.fn();
  const s = {
    models: { spaces: new Map([['s1', space]]) },
    notify,
    ephemeral: { openSpaceChanges },
  } as unknown as RootStore;
  return { s, notify, openSpaceChanges };
}

describe('a changed file clicked in a space chat', () => {
  it('opens the changes pane of a space on this device', () => {
    const { s, notify, openSpaceChanges } = store({ remote: null });
    openSpaceFile(s, 's1', 'a.rs');
    expect(openSpaceChanges).toHaveBeenCalledWith('s1', 'a.rs');
    expect(notify).not.toHaveBeenCalled();
  });

  it('says where the file is when the space runs on another device', () => {
    const { s, notify, openSpaceChanges } = store({
      remote: { host_name: 'Zhan-mac' },
    });
    openSpaceFile(s, 's1', 'a.rs');
    expect(openSpaceChanges).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('Zhan-mac') }),
    );
  });
});
