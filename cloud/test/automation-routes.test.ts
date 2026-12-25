// The /v1/automation/* routes through `handle`: off without the secret and
// binding, auth and org, CORS for the web app on the user routes only,
// providers 404 without their secrets, connect ─▶ callback, webhooks,
// repos, schedules, runs, trust, status (GitHub identity from WorkOS).
import { describe, expect, it } from 'vitest';
import { verifyAccessToken } from '../src/auth';
import { AutomationError } from '../src/automation/device';
import {
  DIRECTORY_CALLS,
  type DirectoryApi,
} from '../src/automation/directory-do';
import type { HubApi } from '../src/automation/org';
import { providersFor } from '../src/automation/providers';
import type { AutomationDeps } from '../src/automation/route';
import { remote, serve } from '../src/automation/rpc';
import { handle, type Deps } from '../src/index';
import type { Identity } from '../src/workos';
import {
  Entitled,
  FakeHub,
  FakeProvider,
  SECRET,
  directory,
  trigger,
} from './automation-harness';
import { FakeWorkos } from './fake-workos';
import { API, CLIENT, signer } from './keys';

const WEB = 'https://app.theodore.test';

class IdentityWorkos extends FakeWorkos {
  ids: Identity[] = [];
  async identities(userId: string) {
    this.calls.push(`identities ${userId}`);
    return this.ids;
  }
}

class Hub extends FakeHub implements HubApi {
  trusted: string[] = [];
  async card() {
    return { id: 'dev_auto', name: 'Theodore Automation', fingerprint: 'abcd' };
  }
  async trust(_o: string, _u: string, device: string, fp: string) {
    if (fp !== 'good') {
      throw new AutomationError('automation.fingerprint_mismatch', 'mismatch');
    }
    this.trusted.push(device);
    return { device, name: 'mac' };
  }
  async untrust(_o: string, _u: string, device: string) {
    this.trusted = this.trusted.filter((d) => d !== device);
  }
}

async function setup(o: { on?: boolean } = {}) {
  const { keys, sign } = await signer();
  const workos = new IdentityWorkos();
  const github = new FakeProvider('github');
  const hub = new Hub();
  const plan = new Entitled();
  const dir = directory({ providers: [github], hub, entitlements: plan });
  const deferred: Promise<unknown>[] = [];
  const automation: AutomationDeps = {
    secret: SECRET,
    directory: remote<DirectoryApi>(
      { fetch: (r) => serve(dir, DIRECTORY_CALLS, r) },
      '/rpc',
    ),
    hub,
    providers: new Map([['github', github]]),
    providerEnv: {},
    entitlements: plan,
    fetch: () => Promise.reject(new Error('no network')),
    now: () => Date.now(),
  };
  const deps = (): Deps => ({
    workos,
    clientId: CLIENT,
    verify: (t) =>
      verifyAccessToken(t, { apiBase: API, clientId: CLIENT, keys }),
    automation: o.on === false ? undefined : automation,
    defer: (w) => {
      deferred.push(w);
    },
  });
  const token = await sign({ sub: 'user_1', org_id: 'org_1' });
  const call = (
    path: string,
    init: RequestInit & { auth?: string | null } = {},
  ) => {
    const headers = new Headers(init.headers);
    const auth = init.auth === undefined ? token : init.auth;
    if (auth) headers.set('authorization', `Bearer ${auth}`);
    return handle(
      new Request(`https://cloud.test${path}`, { ...init, headers }),
      deps,
      [WEB],
    );
  };
  const settle = async () => {
    while (deferred.length) await deferred.shift();
  };
  return { call, dir, github, hub, workos, plan, sign, settle };
}

const code = async (r: Response) =>
  ((await r.json()) as { error: { code: string } }).error.code;

describe('automation routes', () => {
  it('are off without AUTOMATION_KEY_WRAP and the binding', async () => {
    const { call } = await setup({ on: false });
    for (const p of [
      '/v1/automation/status',
      '/v1/automation/webhooks/github',
    ]) {
      const r = await call(p, {
        method: p.includes('webhooks') ? 'POST' : 'GET',
      });
      expect(r.status).toBe(404);
      expect(await code(r)).toBe('cloud.not_found');
    }
  });

  it('need a token with an org', async () => {
    const { call, sign } = await setup();
    const r = await call('/v1/automation/status', { auth: null });
    expect(r.status).toBe(401);
    const noOrg = await sign({ sub: 'user_1' });
    const r2 = await call('/v1/automation/status', { auth: noOrg });
    expect(r2.status).toBe(403);
    expect(await code(r2)).toBe('automation.no_org');
  });

  it('CORS for the web app on user routes, never on webhooks or the callback', async () => {
    const { call } = await setup();
    const r = await call('/v1/automation/runs', { headers: { origin: WEB } });
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe(WEB);
    const other = await call('/v1/automation/runs', {
      headers: { origin: 'https://evil.test' },
    });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await call('/v1/automation/repos/a/b', {
      method: 'OPTIONS',
      auth: null,
      headers: { origin: WEB },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toContain('PUT');
    const hook = await call('/v1/automation/webhooks/github', {
      method: 'OPTIONS',
      auth: null,
      headers: { origin: WEB },
    });
    expect(hook.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('status: entitlement, device, connections, and the GitHub identity recorded', async () => {
    const { call, workos, dir, plan } = await setup();
    workos.ids = [
      { idp_id: '42', type: 'OAuth', provider: 'GitHubOAuth' },
      { idp_id: 'g-1', type: 'OAuth', provider: 'GoogleOAuth' },
    ];
    plan.allowed = false;
    const r = await call('/v1/automation/status');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      entitled: false,
      upgrade_url: 'https://theodore.test/pricing',
      device: {
        id: 'dev_auto',
        name: 'Theodore Automation',
        fingerprint: 'abcd',
      },
      connections: [],
      identities: [{ provider: 'github', login: '' }],
    });
    expect(dir.store.identity('github', '42', 'org_1')?.user_id).toBe('user_1');
    expect(dir.store.identity('github', 'g-1', 'org_1')).toBeUndefined();
  });

  it('connect ─▶ callback with the signed state stores the connection', async () => {
    const { call, dir } = await setup();
    const r = await call('/v1/automation/connect/github', { method: 'POST' });
    const { url } = (await r.json()) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    const bad = await call(
      `/v1/automation/callback/github?state=${encodeURIComponent(state)}x&installation_id=9`,
      { auth: null },
    );
    expect(bad.status).toBe(400);
    expect(bad.headers.get('content-type')).toContain('text/html');
    const ok = await call(
      `/v1/automation/callback/github?state=${encodeURIComponent(state)}&installation_id=9`,
      { auth: null },
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('Connected');
    const conn = await dir.connection('github', '9');
    expect(conn).toMatchObject({
      org_id: 'org_1',
      user_id: 'user_1',
      secret: { token: 'tok' },
    });
    // Listed, and disconnected by the org.
    const s = (await (await call('/v1/automation/status')).json()) as {
      connections: unknown[];
    };
    expect(s.connections).toHaveLength(1);
    expect(
      (await call('/v1/automation/connections/github/9', { method: 'DELETE' }))
        .status,
    ).toBe(204);
    expect(
      (await call('/v1/automation/connections/github/9', { method: 'DELETE' }))
        .status,
    ).toBe(404);
  });

  it('a provider without its secrets is 404 on its routes', async () => {
    const { call } = await setup();
    expect(
      (await call('/v1/automation/connect/slack', { method: 'POST' })).status,
    ).toBe(404);
    expect(
      (
        await call('/v1/automation/webhooks/linear', {
          method: 'POST',
          auth: null,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call('/v1/automation/webhooks/slack/command', {
          method: 'POST',
          auth: null,
        })
      ).status,
    ).toBe(404);
    // The registry turns a provider on only with all its secrets.
    const make = { github: () => new FakeProvider('github') };
    expect(providersFor({ GITHUB_APP_ID: '1' }, make).size).toBe(0);
    expect(
      providersFor(
        {
          GITHUB_APP_ID: '1',
          GITHUB_APP_SLUG: 's',
          GITHUB_APP_PRIVATE_KEY: 'k',
          GITHUB_WEBHOOK_SECRET: 'w',
        },
        make,
      ).has('github'),
    ).toBe(true);
  });

  it('webhooks: the provider’s answer at once, the triggers after', async () => {
    const { call, dir, hub, settle } = await setup();
    await dir.saveConnection('org_1', 'user_1', {
      provider: 'github',
      account_id: 'inst_1',
      account_name: 'acme',
      secret: {},
    });
    dir.recordIdentity('github', '42', 'org_1', 'user_1', 'octo');
    dir.putRepo('org_1', 'acme/app', { enabled: true });
    const unsigned = await call('/v1/automation/webhooks/github', {
      method: 'POST',
      auth: null,
      body: JSON.stringify([trigger()]),
    });
    expect(unsigned.status).toBe(401);
    const r = await call('/v1/automation/webhooks/github', {
      method: 'POST',
      auth: null,
      headers: { 'x-fake-signature': 'ok' },
      body: JSON.stringify([trigger(), trigger({ provider: 'slack' })]),
    });
    expect(r.status).toBe(202);
    await settle();
    // Only the github trigger counts on the github route.
    expect(hub.calls.filter((c) => c.startsWith('dispatch'))).toHaveLength(1);
    const runs = (await (
      await call('/v1/automation/runs?limit=10')
    ).json()) as {
      status: string;
    }[];
    expect(runs.map((x) => x.status)).toEqual(['starting']);
  });

  it('repos, schedules, runs and stop, trust', async () => {
    const { call, hub } = await setup();
    const put = await call('/v1/automation/repos/acme/app', {
      method: 'PUT',
      body: JSON.stringify({
        enabled: true,
        run_on: 'computer_first',
        device_id: 'dev_1',
      }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ repo: 'acme/app', enabled: true });
    const bad = await call('/v1/automation/repos/acme/app', {
      method: 'PUT',
      body: JSON.stringify({ enabled: 'yes' }),
    });
    expect(bad.status).toBe(400);
    expect(
      (await (await call('/v1/automation/repos')).json()) as unknown[],
    ).toHaveLength(1);

    const created = await call('/v1/automation/schedules', {
      method: 'POST',
      body: JSON.stringify({
        repo: 'acme/app',
        cron: '0 9 * * 1',
        timezone: 'Europe/Berlin',
        task: 'update deps',
      }),
    });
    expect(created.status).toBe(201);
    const s = (await created.json()) as { id: string; next_run_ms: number };
    expect(s.next_run_ms).toBeGreaterThan(Date.now());
    const tooOften = await call('/v1/automation/schedules', {
      method: 'POST',
      body: JSON.stringify({
        repo: 'acme/app',
        cron: '*/5 * * * *',
        task: 'x',
      }),
    });
    expect(tooOften.status).toBe(400);
    const upd = await call(`/v1/automation/schedules/${s.id}`, {
      method: 'PUT',
      body: JSON.stringify({ task: 'update all deps' }),
    });
    expect(await upd.json()).toMatchObject({ task: 'update all deps' });
    expect(
      (await call(`/v1/automation/schedules/${s.id}`, { method: 'DELETE' }))
        .status,
    ).toBe(204);
    expect(
      (await call(`/v1/automation/schedules/${s.id}`, { method: 'DELETE' }))
        .status,
    ).toBe(404);

    expect(
      (await call('/v1/automation/runs/run_nope/stop', { method: 'POST' }))
        .status,
    ).toBe(404);

    const t = await call('/v1/automation/trust', {
      method: 'POST',
      body: JSON.stringify({ device_id: 'dev_mac', fingerprint: 'good' }),
    });
    expect(await t.json()).toEqual({ device: 'dev_mac', name: 'mac' });
    const t2 = await call('/v1/automation/trust', {
      method: 'POST',
      body: JSON.stringify({ device_id: 'dev_mac', fingerprint: 'bad' }),
    });
    expect(t2.status).toBe(409);
    expect(await code(t2)).toBe('automation.fingerprint_mismatch');
    expect(hub.trusted).toEqual(['dev_mac']);
    const t3 = await call('/v1/automation/trust/dev_mac', { method: 'DELETE' });
    expect(t3.status).toBe(204);
    expect(hub.trusted).toEqual([]);

    expect((await call('/v1/automation/nope')).status).toBe(404);
    expect(
      (await call('/v1/automation/status', { method: 'POST' })).status,
    ).toBe(405);
  });
});
