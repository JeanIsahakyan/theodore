import { beforeEach, describe, expect, it } from 'vitest';
import type { SpaceView } from '../src/fleet/types';
import { initialFleet, useFleetState } from '../src/state/fleet';
import {
  live,
  overlayConfirms,
  overlaySpaces,
  reconcile,
  resetOptimistic,
  runOptimistic,
  SETTLE_MS,
  useOptimistic,
} from '../src/state/optimistic';
import { hideToast, useToast } from '../src/state/toast';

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

const deferred = <T>() => {
  let ok!: (v: T) => void;
  let no!: (e: unknown) => void;
  const p = new Promise<T>((a, b) => {
    ok = a;
    no = b;
  });
  return { p, ok, no };
};
const entries = () => Object.values(useOptimistic.getState().entries);
const visible = () =>
  overlaySpaces(
    useFleetState.getState().spaces,
    live(
      useOptimistic.getState().entries,
      useFleetState.getState(),
      Date.now(),
    ),
  ).map((s) => s.space);

beforeEach(() => {
  resetOptimistic();
  hideToast();
  useFleetState.setState({
    ...initialFleet,
    spaces: [sp('a'), sp('b')],
  });
});

describe('runOptimistic', () => {
  it('applies the patch before the call resolves', async () => {
    const d = deferred<void>();
    const run = runOptimistic({
      key: 'space:a',
      patch: { hideSpaces: ['a'] },
      call: () => d.p,
    });
    expect(visible()).toEqual(['b']);
    d.ok();
    expect(await run).toBe('ok');
    expect(visible()).toEqual(['b']);
  });

  it('ignores the same key while pending', async () => {
    const d = deferred<void>();
    let calls = 0;
    const o = {
      key: 'space:a',
      patch: { hideSpaces: ['a'] },
      call: () => {
        calls++;
        return d.p;
      },
    };
    const first = runOptimistic(o);
    expect(await runOptimistic(o)).toBe('ignored');
    expect(calls).toBe(1);
    d.ok();
    await first;
    // Settled: the key is free again.
    const again = runOptimistic({ ...o, call: async () => {} });
    expect(await again).toBe('ok');
  });

  it('rolls back and toasts Retry on failure; Retry runs it again', async () => {
    let fail = true;
    const o = {
      key: 'space:a',
      patch: { hideSpaces: ['a'] },
      call: async () => {
        if (fail) throw new Error('nope');
      },
    };
    expect(await runOptimistic(o)).toBe('failed');
    expect(visible()).toEqual(['a', 'b']);
    expect(entries()).toHaveLength(0);
    const t = useToast.getState().toast;
    expect(t?.text).toBe('nope');
    expect(t?.action?.label).toBe('Retry');
    fail = false;
    t?.action?.onPress();
    expect(visible()).toEqual(['b']);
  });

  it('keeps the patch over incoming snapshots while pending', async () => {
    const d = deferred<void>();
    void runOptimistic({
      key: 'space:a',
      patch: { hideSpaces: ['a'] },
      call: () => d.p,
    });
    useFleetState.setState({ spaces: [sp('a'), sp('b'), sp('c')] });
    expect(visible()).toEqual(['b', 'c']);
    d.ok();
    await Promise.resolve();
  });
});

describe('reconcile', () => {
  it('drops a settled patch once the snapshot reflects it', async () => {
    await runOptimistic({
      key: 'space:a',
      patch: { hideSpaces: ['a'] },
      call: async () => {},
    });
    // Snapshot still lists it: patch stays, no flicker back.
    reconcile(useFleetState.getState());
    expect(entries()).toHaveLength(1);
    expect(visible()).toEqual(['b']);
    useFleetState.setState({ spaces: [sp('b')] });
    reconcile(useFleetState.getState());
    expect(entries()).toHaveLength(0);
  });

  it('expires a settled patch the snapshot never reflects', async () => {
    await runOptimistic({
      key: 'space:a',
      patch: { hideSpaces: ['a'] },
      call: async () => {},
    });
    const at = entries()[0]!.at;
    reconcile(useFleetState.getState(), at + SETTLE_MS + 1);
    expect(entries()).toHaveLength(0);
  });

  it('shows the true state after a rollback', async () => {
    await runOptimistic({
      key: 'space:a',
      patch: { status: { a: 'stopped' } },
      call: async () => {
        throw new Error('x');
      },
    });
    const s = overlaySpaces(useFleetState.getState().spaces, []);
    expect(s.find((x) => x.space === 'a')?.status).toBe('idle');
  });

  it('a stop is reflected once the space no longer runs', async () => {
    useFleetState.setState({ spaces: [sp('a', { status: 'running' })] });
    await runOptimistic({
      key: 'space:a',
      patch: { status: { a: 'stopped' } },
      call: async () => {},
    });
    reconcile(useFleetState.getState());
    expect(entries()).toHaveLength(1);
    useFleetState.setState({ spaces: [sp('a', { status: 'idle' })] });
    reconcile(useFleetState.getState());
    expect(entries()).toHaveLength(0);
  });
});

describe('overlays', () => {
  it('puts an unarchived space back until the snapshot lists it', () => {
    useFleetState.setState({ spaces: [sp('b')] });
    const e = {
      key: 'space:a',
      patch: { showSpaces: [sp('a', { archived: true })] },
      state: 'pending' as const,
      at: 0,
    };
    const out = overlaySpaces(useFleetState.getState().spaces, [e]);
    expect(out.map((s) => s.space)).toEqual(['b', 'a']);
    expect(out[1]!.archived).toBeUndefined();
  });

  it('hides a confirm', () => {
    const e = {
      key: 'confirm:1',
      patch: { hideConfirms: ['1'] },
      state: 'pending' as const,
      at: 0,
    };
    const cs = [{ confirmId: '1' }, { confirmId: '2' }] as never[];
    expect(overlayConfirms(cs, [e])).toHaveLength(1);
  });
});
