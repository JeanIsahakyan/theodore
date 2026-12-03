// The Durable Object shells: OrgHub serves the automation device over
// /automation/rpc (off without the secret), AutomationDirectory serves the
// directory, the cron handler ticks it.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  AutomationDirectory,
  DIRECTORY_PATH,
  type DirectoryApi,
} from '../src/automation/directory-do';
import { AUTOMATION_HUB_PATH, type HubApi } from '../src/automation/org';
import { remote, type FetchTarget } from '../src/automation/rpc';
import { CALLER_HEADER, OrgHub } from '../src/fleet/org-hub';
import worker, { type Env } from '../src/index';
import { SECRET } from './automation-harness';
import { doState } from './workers-fakes';

const caller = (org: string, user: string) => ({
  [CALLER_HEADER]: JSON.stringify({ userId: user, orgId: org, expMs: 0 }),
});

/** A namespace whose stubs are the given objects, by name. */
function namespace(
  make: (name: string) => FetchTarget,
): DurableObjectNamespace {
  const objs = new Map<string, FetchTarget>();
  return {
    idFromName: (name: string) => name,
    get: (id: string) => {
      let o = objs.get(id);
      if (!o) objs.set(id, (o = make(id)));
      return o;
    },
  } as unknown as DurableObjectNamespace;
}

describe('automation Durable Objects', () => {
  it('OrgHub: the automation device over /automation/rpc, for its caller', async () => {
    const reports: unknown[] = [];
    const directory = namespace(() => ({
      fetch: async (r) => {
        reports.push(await r.json());
        return Response.json({ value: null });
      },
    }));
    const hub = new OrgHub(doState(new DatabaseSync(':memory:')), {
      WORKOS_CLIENT_ID: 'client_01APP',
      AUTOMATION_KEY_WRAP: SECRET,
      AUTOMATION_ENABLED: '1',
      AUTOMATION: directory,
    });
    const api = remote<HubApi>(
      hub,
      AUTOMATION_HUB_PATH,
      caller('org_1', 'user_1'),
    );
    const card = await api.card('org_1', 'user_1');
    expect(card.name).toBe('Theodore Automation');
    expect(card.fingerprint).toMatch(/^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
    // The same device next time.
    expect((await api.card('org_1', 'user_1')).id).toBe(card.id);
    await expect(api.card('org_2', 'user_1')).rejects.toThrow(/caller/);
    // No computer, no cloud: nowhere to run.
    expect(
      await api.dispatch({
        run_id: 'run_1',
        org_id: 'org_1',
        user_id: 'user_1',
        space: 'rs_1',
        repo: 'acme/app',
        task: 't',
        run_on: 'cloud_first',
        device_id: null,
        agent: null,
        model: null,
        source: {
          kind: 'github',
          url: 'https://github.com/acme/app/issues/1',
          title: 't',
          repo: 'acme/app',
          branch: null,
          base: null,
          ship: 'draft_pr',
          run_id: 'run_1',
        },
      }),
    ).toEqual({ ok: false, code: 'automation.no_target' });

    const off = new OrgHub(doState(new DatabaseSync(':memory:')), {
      WORKOS_CLIENT_ID: 'client_01APP',
    });
    const r = await off.fetch(
      new Request(`https://hub${AUTOMATION_HUB_PATH}`, {
        method: 'POST',
        headers: caller('org_1', 'user_1'),
        body: JSON.stringify({ method: 'card', args: ['org_1', 'user_1'] }),
      }),
    );
    expect(r.status).toBe(404);
  });

  it('AutomationDirectory serves the directory; the cron handler ticks it', async () => {
    const hubs = namespace(() => ({
      fetch: async () => Response.json({ value: null }),
    }));
    const env = {
      AUTOMATION_KEY_WRAP: SECRET,
      AUTOMATION_ENABLED: '1',
      ORG_HUB: hubs,
      WEB_ORIGINS: 'https://app.theodore.test',
    };
    const dirs = new Map<string, AutomationDirectory>();
    const ns = namespace((name) => {
      const d = new AutomationDirectory(
        doState(new DatabaseSync(':memory:')),
        env,
      );
      dirs.set(name, d);
      return d;
    });
    const api = remote<DirectoryApi>(
      ns.get(ns.idFromName('global')),
      DIRECTORY_PATH,
    );
    const repo = await api.putRepo('org_1', 'acme/app', { enabled: true });
    expect(repo.enabled).toBe(true);
    await expect(
      api.putRepo('org_1', 'bad', { enabled: true }),
    ).rejects.toThrow(/owner\/repo/);
    expect(await api.tick(Date.now())).toEqual({ started: [] });

    // Off without the secret.
    const off = new AutomationDirectory(
      doState(new DatabaseSync(':memory:')),
      {},
    );
    const r = await off.fetch(
      new Request(`https://d${DIRECTORY_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ method: 'repos', args: ['org_1'] }),
      }),
    );
    expect(r.status).toBe(404);

    // The cron handler: a tick through the binding, kept alive by waitUntil.
    const waits: Promise<unknown>[] = [];
    await worker.scheduled!(
      {} as ScheduledController,
      { ...env, AUTOMATION: ns } as unknown as Env,
      {
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      } as unknown as ExecutionContext,
    );
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
    expect(dirs.size).toBe(1);
  });
});
