/** Theodore Cloud's rules for the pickers: the hint, sizes, setup entry. */
import { describe, expect, it } from 'vitest';
import { device, offer } from '../../test/fleet';
import {
  cloudErrorText,
  cloudHint,
  cloudToSetUp,
  defaultMachine,
  machineSpecs,
} from './cloud';
import { kindLabel, startableDevices } from './fleet';

const cloud = (over = {}) =>
  device({
    device_id: 'cloud',
    name: 'Theodore Cloud',
    kind: 'cloud',
    os: 'linux',
    online: false,
    accepts_remote: true,
    projects: [{ id: 'github:acme/app', name: 'acme/app' }],
    cloud: offer(),
    ...over,
  });

describe('cloud hint', () => {
  it('says hours with one decimal, and running of parallel', () => {
    expect(cloudHint(offer())).toBe(
      'Uses cloud hours · 2.1 of 3.0 h used this month · 0 of 1 running',
    );
    expect(
      cloudHint(
        offer({
          minutes_used: 0,
          minutes_included: 2400,
          running: 1,
          parallel_limit: 5,
        }),
      ),
    ).toBe('Uses cloud hours · 0.0 of 40.0 h used this month · 1 of 5 running');
  });

  it('drops "of" when the plan includes nothing known', () => {
    expect(cloudHint(offer({ minutes_included: 0 }))).toBe(
      'Uses cloud hours · 2.1 h used this month · 0 of 1 running',
    );
  });
});

describe('sizes', () => {
  it('defaults to the first size the plan allows', () => {
    expect(defaultMachine(offer())).toBe('small');
    const proOnly = offer();
    proOnly.machines[0]!.allowed = false;
    proOnly.machines[1]!.allowed = true;
    expect(defaultMachine(proOnly)).toBe('standard');
    expect(defaultMachine(null)).toBeNull();
  });

  it('describes each size', () => {
    const [small, standard, large] = offer().machines;
    expect(machineSpecs(small!)).toBe('½ vCPU · 4 GiB memory · 8 GB disk');
    expect(machineSpecs(standard!)).toBe('1 vCPU · 6 GiB memory · 12 GB disk');
    expect(machineSpecs(large!)).toBe('4 vCPU · 12 GiB memory · 20 GB disk');
  });
});

describe('the cloud device', () => {
  it('is startable once trusted, never offline', () => {
    expect(startableDevices([cloud()])).toEqual([]);
    expect(startableDevices([cloud({ trusted: true })])).toHaveLength(1);
    expect(cloudToSetUp([cloud()])?.device_id).toBe('cloud');
    expect(cloudToSetUp([cloud({ trusted: true })])).toBeNull();
    expect(kindLabel(cloud())).toBe('Theodore Cloud');
  });

  it("puts the vault's errors plainly", () => {
    expect(cloudErrorText('account: protocol: cloud.bad_request: bad')).toMatch(
      /didn’t accept that key/,
    );
    expect(cloudErrorText('cloud.unauthorized: no')).toMatch(/Sign in again/);
    expect(cloudErrorText('cloud.config: off')).toMatch(/aren’t set up/);
  });
});
