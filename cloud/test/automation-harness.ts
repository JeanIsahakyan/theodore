// The automation core without the Workers runtime: the Directory and the
// automation device over node:sqlite, the real fleet Hub (fleet-harness)
// with fake hosts, a fake provider and fake ports.
import { DatabaseSync } from 'node:sqlite';
import { AutomationDevice } from '../src/automation/device';
import { Directory } from '../src/automation/directory';
import type { AutomationHub } from '../src/automation/ports';
import type {
  CloudSpacesPort,
  EntitlementsPort,
  Provider,
  ProviderId,
  RunUpdate,
  RunView,
  Trigger,
} from '../src/automation/types';
import type { Conn } from '../src/fleet/hub';
import { Harness } from './fleet-harness';

export const SECRET = 'test-only-automation-key-wrap-0123456789';
export const APP = 'https://app.theodore.test';

/** A provider that reads a JSON trigger list and records what it's told. */
export class FakeProvider implements Provider {
  reports: {
    run: RunView;
    update: RunUpdate;
    reply: Record<string, unknown>;
  }[] = [];
  allow = true;
  constructor(readonly id: ProviderId) {}

  async handleWebhook(req: Request) {
    if (req.headers.get('x-fake-signature') !== 'ok') {
      return {
        response: Response.json(
          { error: { code: 'automation.bad_signature' } },
          { status: 401 },
        ),
        triggers: [],
      };
    }
    const triggers = (await req.json()) as Trigger[];
    return { response: new Response(null, { status: 202 }), triggers };
  }
  async authorize() {
    return this.allow;
  }
  async report(
    run: RunView,
    update: RunUpdate,
    reply: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.reports.push({ run, update, reply });
    return { ...reply, n: ((reply.n as number) ?? 0) + 1 };
  }
  connectUrl(state: string) {
    return `https://provider.test/install?state=${encodeURIComponent(state)}`;
  }
  async completeConnect(params: URLSearchParams) {
    return {
      provider: this.id,
      account_id: params.get('installation_id') ?? 'inst_1',
      account_name: 'acme',
      secret: { token: 'tok' },
    };
  }

  kinds(): string[] {
    return this.reports.map((r) =>
      r.update.kind === 'refused' ? `refused:${r.update.code}` : r.update.kind,
    );
  }
}

export class Entitled implements EntitlementsPort {
  allowed = true;
  async automation() {
    return this.allowed
      ? ({ allowed: true } as const)
      : ({
          allowed: false,
          upgrade_url: 'https://theodore.test/pricing',
        } as const);
  }
}

export function trigger(over: Partial<Trigger> = {}): Trigger {
  return {
    provider: 'github',
    delivery_id: `d_${crypto.randomUUID()}`,
    account_id: 'inst_1',
    actor: { external_id: '42', login: 'octo' },
    kind: 'start',
    task: 'fix the login bug',
    thread_key: 'github:acme/app#12',
    repo: 'acme/app',
    source: {
      kind: 'github',
      url: 'https://github.com/acme/app/issues/12',
      title: 'acme/app#12: Fix login',
      repo: 'acme/app',
      branch: null,
      base: null,
    },
    reply: { issue: 12 },
    ...over,
  };
}

/** A hub stand-in: records calls, answers as told. */
export class FakeHub implements AutomationHub {
  calls: string[] = [];
  dispatchResult: Awaited<ReturnType<AutomationHub['dispatch']>> = {
    ok: true,
    space: 'rs_x',
    device: { id: 'dev_cloud', kind: 'cloud', name: 'Cloud' },
  };
  inputs: Parameters<AutomationHub['dispatch']>[0][] = [];
  async dispatch(i: Parameters<AutomationHub['dispatch']>[0]) {
    this.calls.push(`dispatch ${i.run_id}`);
    this.inputs.push(i);
    return this.dispatchResult.ok
      ? { ...this.dispatchResult, space: i.space }
      : this.dispatchResult;
  }
  async send(_o: string, _u: string, run: string, text: string) {
    this.calls.push(`send ${run} ${text}`);
    return { ok: true } as const;
  }
  async stop(_o: string, _u: string, run: string) {
    this.calls.push(`stop ${run}`);
    return { ok: true } as const;
  }
  async poke(org: string) {
    this.calls.push(`poke ${org}`);
  }
}

/** A Directory over node:sqlite with a fake clock. */
export function directory(
  o: {
    providers?: Provider[];
    hub?: AutomationHub;
    entitlements?: EntitlementsPort;
    now?: () => number;
  } = {},
) {
  const db = new DatabaseSync(':memory:');
  return new Directory({
    sql: {
      exec: (q: string, ...b: (string | number | null)[]) =>
        db.prepare(q).all(...b) as Record<string, unknown>[],
    },
    now: o.now ?? (() => Date.now()),
    secret: SECRET,
    providers: new Map((o.providers ?? []).map((p) => [p.id, p])),
    providerEnv: {},
    fetch: () => Promise.reject(new Error('no network in tests')),
    entitlements: o.entitlements ?? new Entitled(),
    hub: o.hub ?? new FakeHub(),
    appUrl: APP,
  });
}

/**
 * The fleet harness's hub with the automation device on it, the
 * directory reporting to a fake provider, everything in process.
 */
export function wired(
  o: { cloud?: CloudSpacesPort; entitlements?: EntitlementsPort } = {},
) {
  const h = new Harness();
  const provider = new FakeProvider('github');
  const deferred: Promise<unknown>[] = [];
  const holder: { d?: Directory } = {};
  const device = new AutomationDevice({
    sql: {
      exec: (q: string, ...b: (string | number | null)[]) =>
        h.db.prepare(q).all(...b) as Record<string, unknown>[],
    },
    now: () => h.now,
    hub: () => h.hub,
    secret: SECRET,
    cloud: o.cloud ?? {
      ensureHost: async () => ({
        ok: false,
        code: 'cloud.unavailable',
        upgrade_url: null,
      }),
    },
    report: (r) => holder.d!.report(r),
    defer: (w) => {
      deferred.push(w);
    },
  });
  // The fleet harness lists the MCP device's connections next to the
  // sockets; the automation device's go there too.
  Object.defineProperty(h, 'mcp', {
    value: { conns: (u?: string): Conn[] => device.conns(u) },
  });
  const hub: AutomationHub = {
    dispatch: (i) => device.dispatch(i),
    send: (org, user, run, text) => device.sendText(org, user, run, text),
    stop: (org, user, run) => device.stop(org, user, run),
    poke: () => device.poke(),
  };
  const d = directory({
    providers: [provider],
    hub,
    entitlements: o.entitlements,
    now: () => h.now,
  });
  holder.d = d;
  /** Waits for every drain the device deferred (and what they bring). */
  const settle = async () => {
    for (let i = 0; i < 50; i++) {
      while (deferred.length) await deferred.shift();
      await new Promise((r) => setTimeout(r, 2));
      if (!deferred.length) return;
    }
  };
  return { h, d, device, provider, settle };
}
