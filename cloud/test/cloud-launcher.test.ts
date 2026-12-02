import { describe, expect, it } from 'vitest';
import type { MachineSize } from '../src/cloud/contract';
import {
  createLauncher,
  type SpaceNamespace,
  type SpaceNamespaces,
  type SpaceStub,
} from '../src/cloud/launcher';
import { space, spec, type Space } from './cloud-harness';

/** A DO namespace whose stubs are SpaceLifecycles with fakes, by name. */
class FakeSpaceNamespace implements SpaceNamespace {
  spaces = new Map<string, Space>();
  peeks = 0;
  constructor(readonly machine: MachineSize) {}
  idFromName(name: string) {
    return { name } as unknown as DurableObjectId;
  }
  get(id: DurableObjectId) {
    const name = (id as unknown as { name: string }).name;
    let s = this.spaces.get(name);
    if (!s) {
      s = space();
      this.spaces.set(name, s);
    }
    const lc = s.lc;
    const stub: SpaceStub = {
      launchSpace: (x) => lc.launch(x),
      stopSpace: (why) => lc.stop(why),
      activity: (st) => lc.activity(st),
      peek: async () => {
        this.peeks += 1;
        return lc.peek();
      },
    };
    return stub as unknown as DurableObjectStub;
  }
}

function fleet() {
  const ns = {
    small: new FakeSpaceNamespace('small'),
    standard: new FakeSpaceNamespace('standard'),
    large: new FakeSpaceNamespace('large'),
  };
  const launcher = createLauncher({}, { namespaces: ns as SpaceNamespaces });
  return { ns, launcher };
}

describe('createLauncher', () => {
  it.each(['small', 'standard', 'large'] as const)(
    'launches a %s space in its own class',
    async (machine) => {
      const { ns, launcher } = fleet();
      expect(await launcher.launch(spec({ machine }))).toEqual({ ok: true });
      for (const m of ['small', 'standard', 'large'] as const) {
        const s = ns[m].spaces.get('rs_abc123');
        expect(s?.rt.starts.length ?? 0).toBe(m === machine ? 1 : 0);
      }
      expect(ns[machine].spaces.get('rs_abc123')!.rt.env.THEODORE_MACHINE).toBe(
        machine,
      );
    },
  );

  it('is idempotent while running', async () => {
    const { ns, launcher } = fleet();
    await launcher.launch(spec());
    await launcher.launch(spec());
    expect(ns.small.spaces.get('rs_abc123')!.rt.starts).toHaveLength(1);
  });

  it('routes stop and activity to the space’s class', async () => {
    const { ns, launcher } = fleet();
    await launcher.launch(spec({ machine: 'large' }));
    const s = ns.large.spaces.get('rs_abc123')!;
    await launcher.activity('rs_abc123', 'idle');
    expect(s.ticker.at).not.toBeNull();
    await launcher.stop('rs_abc123', 'archived');
    expect(s.rt.signals).toEqual(['SIGTERM']);
    // Found from the isolate's cache: no probing of the other classes.
    expect(ns.small.peeks + ns.standard.peeks).toBe(0);
  });

  it('probes the classes when the cache has nothing', async () => {
    const a = fleet();
    await a.launcher.launch(spec({ machine: 'standard' }));
    // A fresh launcher over the same DOs (another isolate).
    const b = createLauncher(
      {},
      {
        namespaces: { ...a.ns } as SpaceNamespaces,
      },
    );
    await b.stop('rs_abc123', 'idle');
    expect(a.ns.standard.spaces.get('rs_abc123')!.rt.signals).toEqual([
      'SIGTERM',
    ]);
    expect(await b.directory.locate('rs_unknown')).toBeNull();
  });

  it('refuses a size with no binding', async () => {
    const launcher = createLauncher({}, { namespaces: {} });
    expect(await launcher.launch(spec())).toMatchObject({
      ok: false,
      code: 'fleet.cloud_unavailable',
    });
  });

  it('answers unavailable when the DO throws', async () => {
    const broken: SpaceNamespace = {
      idFromName: (n: string) => ({ name: n }) as unknown as DurableObjectId,
      get: () =>
        ({
          launchSpace: async () => {
            throw new Error('DO overloaded');
          },
        }) as unknown as DurableObjectStub,
    };
    const launcher = createLauncher({}, { namespaces: { small: broken } });
    expect(await launcher.launch(spec())).toMatchObject({
      ok: false,
      code: 'fleet.cloud_unavailable',
    });
  });
});
