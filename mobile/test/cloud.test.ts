/**
 * Theodore Cloud's wording and rules on the phone (docs/cloud-spaces.md
 * "Desktop and phone"): the picker's cloud entry, sizes per plan, the hours
 * hint, Settings → Cloud's rows and its vault client, refusals.
 */
import { describe, expect, it } from 'vitest';
import {
  CloudSecretsError,
  createCloudSecrets,
  secretsErrorText,
  type CloudFetch,
} from '../src/cloud/secrets';
import type { FleetDeviceView } from '../src/fleet/types';
import {
  cloudEntry,
  cloudHint,
  cloudUsage,
  defaultMachine,
  machineOptions,
  resolveMachine,
  secretRows,
  uiCloudOffer,
} from '../src/ui/cloud';
import { deviceRows } from '../src/ui/homeDraft';
import { errorText, startableDevices } from '../src/ui/logic';
import { trustPrompt } from '../src/ui/deviceView';

const offer = uiCloudOffer({
  machines: [
    {
      size: 'small',
      cpu_millis: 500,
      memory_mib: 4096,
      disk_gib: 8,
      allowed: true,
    },
    {
      size: 'standard',
      cpu_millis: 1000,
      memory_mib: 6144,
      disk_gib: 12,
      allowed: false,
    },
    {
      size: 'large',
      cpu_millis: 4000,
      memory_mib: 12288,
      disk_gib: 20,
      allowed: false,
    },
  ],
  plan: 'free',
  minutes_used: 126,
  minutes_included: 180,
  parallel_limit: 1,
  running: 0,
  agents_connected: ['claude'],
})!;

const cloud = (over: Partial<FleetDeviceView> = {}): FleetDeviceView => ({
  deviceId: 'cloud',
  name: 'Theodore Cloud',
  kind: 'cloud',
  os: 'linux',
  online: true,
  acceptsRemote: true,
  maxMode: 'run',
  projects: [{ id: 'github:acme/app', name: 'acme/app' }],
  agents: [],
  publicKey: 'pk',
  fingerprint: 'fp',
  trusted: true,
  thisDevice: false,
  mcpAuto: [],
  cloud: offer,
  ...over,
});

describe('the picker', () => {
  it('offers the cloud once trusted, "Set up" before', () => {
    expect(cloudEntry([cloud({ trusted: false })])).toMatchObject({
      kind: 'setup',
    });
    expect(cloudEntry([cloud()])).toMatchObject({
      kind: 'cloud',
      detail: '1 repository',
    });
    expect(cloudEntry([])).toBeNull();
    expect(startableDevices([cloud({ trusted: false })])).toEqual([]);
    expect(startableDevices([cloud()]).map((d) => d.deviceId)).toEqual([
      'cloud',
    ]);
    const rows = deviceRows([cloud()], startableDevices([cloud()]));
    expect(rows).toEqual([
      expect.objectContaining({ enabled: true, detail: '1 repository' }),
    ]);
    expect(deviceRows([cloud({ trusted: false })], [])).toEqual([]);
  });

  it('shows every size, disabled with the plan that unlocks it', () => {
    expect(
      machineOptions(offer, null).map((o) => [
        o.label,
        o.enabled,
        o.unlock,
        o.selected,
      ]),
    ).toEqual([
      ['Small', true, null, true],
      ['Standard', false, 'Pro', false],
      ['Large', false, 'Team', false],
    ]);
    expect(machineOptions(offer, null)[0]!.specs).toBe(
      '0.5 vCPU · 4 GiB memory · 8 GB disk',
    );
    expect(defaultMachine(offer)).toBe('small');
    // A size the plan doesn't allow never goes.
    expect(resolveMachine(offer, 'large')).toBe('small');
  });

  it('says the hours with one decimal, without "of" when none are known', () => {
    expect(cloudHint(offer)).toBe(
      'Uses cloud hours · 2.1 of 3 h used this month · 0 of 1 running',
    );
    expect(cloudHint({ ...offer, minutesIncluded: 0 })).toBe(
      'Uses cloud hours · 2.1 h used this month · 0 of 1 running',
    );
    expect(cloudUsage([cloud()])).toEqual({
      plan: 'Free',
      usage: '2.1 of 3 h used this month',
      running: '0 of 1 running',
    });
  });

  it('warns what trusting the cloud means', () => {
    expect(trustPrompt({ ...cloud(), kind: 'cloud' }).message).toContain(
      'Its key is held by the Theodore cloud.',
    );
  });

  it('says what to do about the two cloud refusals', () => {
    expect(
      errorText(new Error('refused by the cloud: fleet.quota_exceeded')),
    ).toBe(
      'Out of cloud hours, or too many cloud spaces running. See Settings → Cloud.',
    );
    expect(
      errorText(new Error('the other device refused: fleet.cloud_unavailable')),
    ).toBe("The cloud couldn't start this space.");
  });
});

describe('Settings → Cloud', () => {
  it('lists each agent connected or not', () => {
    const rows = secretRows([
      {
        agent: 'claude',
        kind: 'oauth_token',
        updatedMs: Date.UTC(2026, 11, 1, 12),
      },
    ]);
    expect(rows.map((r) => [r.label, r.connected, r.kind])).toEqual([
      ['Claude', true, 'oauth_token'],
      ['Codex', false, null],
      ['Gemini', false, null],
    ]);
    expect(rows[0]!.status).toMatch(/^Connected · updated Dec 1, 2026$/);
    expect(rows[1]!.status).toBe('Not connected');
  });

  function fake(answers: Record<string, { status: number; body?: string }>) {
    const calls: {
      url: string;
      method: string;
      body?: string;
      auth?: string;
    }[] = [];
    const fetch: CloudFetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        body: init.body,
        auth: init.headers.authorization,
      });
      const a = answers[`${init.method} ${url}`] ?? { status: 404 };
      return { status: a.status, text: async () => a.body ?? '' };
    };
    const client = createCloudSecrets({
      cloudUrl: 'https://cloud.example/',
      accessToken: async () => 'at_1',
      fetch,
    });
    return { client, calls };
  }

  it('connects, replaces and removes through the vault routes', async () => {
    const base = 'https://cloud.example/v1/cloud/secrets';
    const { client, calls } = fake({
      [`GET ${base}`]: {
        status: 200,
        body: JSON.stringify({
          agents: [
            { agent: 'claude', kind: 'api_key', updated_ms: 5 },
            { agent: 'cursor', kind: 'api_key', updated_ms: 5 },
          ],
        }),
      },
      [`PUT ${base}/claude`]: { status: 204 },
      [`DELETE ${base}/claude`]: { status: 204 },
    });
    expect(await client.list()).toEqual([
      { agent: 'claude', kind: 'api_key', updatedMs: 5 },
    ]);
    await client.put('claude', 'api_key', ' sk-ant-api-1 ');
    await client.put('claude', 'oauth_token', 'sk-ant-oat-2');
    await client.remove('claude');
    expect(calls.map((c) => [c.method, c.url, c.body ?? null])).toEqual([
      ['GET', base, null],
      ['PUT', `${base}/claude`, '{"kind":"api_key","value":"sk-ant-api-1"}'],
      [
        'PUT',
        `${base}/claude`,
        '{"kind":"oauth_token","value":"sk-ant-oat-2"}',
      ],
      ['DELETE', `${base}/claude`, null],
    ]);
    expect(calls.every((c) => c.auth === 'Bearer at_1')).toBe(true);
  });

  it("maps the cloud's errors by code, never carrying the value", async () => {
    const base = 'https://cloud.example/v1/cloud/secrets';
    const { client } = fake({
      [`PUT ${base}/codex`]: {
        status: 400,
        body: JSON.stringify({
          error: { code: 'cloud.bad_request', message: 'not a key' },
        }),
      },
      [`GET ${base}`]: {
        status: 401,
        body: JSON.stringify({
          error: { code: 'cloud.unauthorized', message: 'x' },
        }),
      },
    });
    const e = await client.put('codex', 'api_key', 'sk-secret').catch((x) => x);
    expect(e).toBeInstanceOf(CloudSecretsError);
    expect((e as CloudSecretsError).code).toBe('cloud.bad_request');
    expect(String(e)).not.toContain('sk-secret');
    expect(secretsErrorText(e)).toMatch(/didn’t accept that key/);
    const u = await client.list().catch((x) => x);
    expect(secretsErrorText(u)).toMatch(/Sign in again/);
    // Codex has no subscription token: refused before any call.
    await expect(client.put('codex', 'oauth_token', 'x')).rejects.toThrow();
  });
});
