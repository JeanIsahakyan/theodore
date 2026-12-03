/** The automation store: what each change sends, and failures kept in
 *  place as `{code, message}`. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setTransport } from '../core/transport';
import { FakeTransport } from '../test/fakeTransport';
import {
  automationRepo,
  automationRun,
  automationSchedule,
  automationStatus,
} from '../test/automation';
import { AutomationStore } from './AutomationStore';

let transport: FakeTransport;
let opened: string[];
let a: AutomationStore;

const fail =
  (code: string, message = code) =>
  () => {
    throw { code, message };
  };
const calls = (cmd: string) =>
  transport.calls.filter((c) => c.cmd === cmd).map((c) => c.args);

beforeEach(() => {
  transport = new FakeTransport();
  setTransport(transport);
  opened = [];
  a = new AutomationStore((url) => opened.push(url));
});

describe('AutomationStore', () => {
  it('reads the status; a failure is kept with its code', async () => {
    transport.queueResult('automation_status', automationStatus());
    await a.loadStatus();
    expect(a.usable).toBe(true);
    transport.onCall('automation_status', fail('cloud.offline'));
    await a.loadStatus();
    expect(a.statusError).toEqual({
      code: 'cloud.offline',
      message: 'cloud.offline',
    });
    expect(a.usable).toBe(true);
  });

  it('is not usable signed out or off the plan', async () => {
    transport.queueResult(
      'automation_status',
      automationStatus({ signed_in: false }),
      automationStatus({ entitled: false }),
    );
    await a.loadStatus();
    expect(a.signedIn).toBe(false);
    expect(a.usable).toBe(false);
    await a.loadStatus();
    expect(a.signedIn).toBe(true);
    expect(a.usable).toBe(false);
  });

  it('connect opens the page the cloud gives in the browser', async () => {
    transport.onCall('automation_connect', () => 'https://github.com/apps/x');
    expect(await a.connect('github')).toBe(true);
    expect(calls('automation_connect')).toEqual([{ provider: 'github' }]);
    expect(opened).toEqual(['https://github.com/apps/x']);
  });

  it('a failed change lands in actionError and nothing opens', async () => {
    transport.onCall('automation_connect', fail('plan.limit_reached'));
    expect(await a.connect('slack')).toBe(false);
    expect(a.actionError?.code).toBe('plan.limit_reached');
    expect(opened).toEqual([]);
    expect(a.isBusy('connect:slack')).toBe(false);
  });

  it('the toggle sends on/off and takes the status back', async () => {
    const on = automationStatus();
    on.computer = { ...on.computer, runs_automation: true };
    transport.onCall('automation_set_local', () => on);
    await a.setLocal(true);
    expect(calls('automation_set_local')).toEqual([{ on: true }]);
    expect(a.status?.computer.runs_automation).toBe(true);
  });

  it('saving a repo replaces its row', async () => {
    transport.queueResult('automation_repos', [
      automationRepo({ repo: 'acme/zed' }),
      automationRepo(),
    ]);
    await a.loadRepos();
    expect(a.repos?.map((r) => r.repo)).toEqual(['acme/web', 'acme/zed']);
    transport.onCall('automation_set_repo', () =>
      automationRepo({ enabled: true }),
    );
    await a.saveRepo({ ...automationRepo(), enabled: true });
    expect(a.repo('ACME/web')?.enabled).toBe(true);
    expect(a.repos).toHaveLength(2);
  });

  it('schedules are saved, filtered by repo and deleted', async () => {
    transport.queueResult('automation_schedules', [
      automationSchedule(),
      automationSchedule({ id: 'sch_2', repo: 'acme/api' }),
    ]);
    await a.loadSchedules();
    expect(a.schedulesFor('acme/web').map((s) => s.id)).toEqual(['sch_1']);
    transport.onCall('automation_save_schedule', () =>
      automationSchedule({ id: 'sch_3' }),
    );
    await a.saveSchedule({
      id: null,
      repo: 'acme/web',
      cron: '0 9 * * 1',
      timezone: 'UTC',
      task: 't',
      enabled: true,
      run_on: 'cloud_first',
      device_id: null,
    });
    expect(a.schedulesFor('acme/web')).toHaveLength(2);
    transport.onCall('automation_delete_schedule', () => null);
    await a.deleteSchedule('sch_1');
    expect(a.schedulesFor('acme/web').map((s) => s.id)).toEqual(['sch_3']);
  });

  it('stopping a run reads the runs again', async () => {
    const runs = vi
      .fn()
      .mockReturnValueOnce([automationRun()])
      .mockReturnValueOnce([automationRun({ status: 'stopped' })]);
    transport.onCall('automation_runs', runs);
    transport.onCall('automation_stop_run', () => null);
    await a.loadRuns();
    await a.stopRun('run_1');
    expect(calls('automation_stop_run')).toEqual([{ id: 'run_1' }]);
    expect(calls('automation_runs')[0]).toEqual({ limit: 50 });
    expect(a.runs?.[0]?.status).toBe('stopped');
  });
});
