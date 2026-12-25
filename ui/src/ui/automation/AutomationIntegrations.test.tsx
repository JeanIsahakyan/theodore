/** Settings → Integrations (automation) and Automation runs: the gate,
 *  what Connect / the toggle / Stop send, errors said in place. */
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomationStatus } from '../../gen/contract';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { click, mount, settle, type Mounted } from '../../test/dom';
import { FakeTransport } from '../../test/fakeTransport';
import {
  automationRepo,
  automationRun,
  automationStatus,
} from '../../test/automation';
import { AutomationIntegrations } from './AutomationIntegrations';
import { AutomationRunsPage } from './AutomationRunsPage';

let transport: FakeTransport;
let store: RootStore;
let m: Mounted | null = null;
let current: AutomationStatus;
const open = vi.fn();

beforeEach(() => {
  transport = new FakeTransport();
  current = automationStatus();
  transport.onCall('automation_status', () => current);
  transport.onCall('automation_repos', () => [automationRepo()]);
  transport.onCall('automation_runs', () => [automationRun()]);
  setTransport(transport);
  store = new RootStore();
  open.mockReset();
  window.open = open as unknown as typeof window.open;
});

afterEach(() => {
  m?.unmount();
  m = null;
  vi.useRealTimers();
});

async function render(node: React.ReactNode) {
  m = await mount(<RootStoreProvider store={store}>{node}</RootStoreProvider>);
  await settle();
  await settle();
}

const text = () => m!.host.textContent ?? '';
const q = <T extends Element = HTMLElement>(sel: string) =>
  m!.host.querySelector<T>(sel);
const button = (label: string) =>
  [...m!.host.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
const calls = (cmd: string) =>
  transport.calls.filter((c) => c.cmd === cmd).map((c) => c.args);

describe('Integrations', () => {
  it('shows connections, the GitHub identity, both fingerprints and the repos', async () => {
    await render(<AutomationIntegrations />);
    expect(text()).toContain('acme');
    expect(q('.github-identity')?.textContent).toBe('@octo');
    expect(q('.automation-device-fingerprint')?.textContent).toBe(
      'auto aaaa bbbb cccc',
    );
    expect(q('.computer-fingerprint')?.textContent).toBe('mine 1111 2222 3333');
    expect(text()).toContain('acme/web');
    expect(q('.automation-upgrade')).toBeNull();
  });

  it('off the plan: an upgrade card, the rest disabled', async () => {
    current = automationStatus({ entitled: false });
    await render(<AutomationIntegrations />);
    expect(q('.automation-upgrade')).not.toBeNull();
    expect(q('fieldset')?.hasAttribute('disabled')).toBe(true);
    await click(button('Upgrade'));
    expect(open).toHaveBeenCalledWith(
      'https://theodore.cloud/pricing',
      '_blank',
    );
  });

  it('signed out: asks to sign in, reads nothing else', async () => {
    current = automationStatus({ signed_in: false });
    await render(<AutomationIntegrations />);
    expect(q('.automation-signed-out')).not.toBeNull();
    expect(calls('automation_repos')).toEqual([]);
  });

  it('Connect opens the page and the status is read again on focus', async () => {
    transport.onCall('automation_connect', () => 'https://slack.com/oauth');
    await render(<AutomationIntegrations />);
    const slack = q('.provider-slack .connect');
    await click(slack);
    await settle();
    expect(calls('automation_connect')).toEqual([{ provider: 'slack' }]);
    expect(open).toHaveBeenCalledWith('https://slack.com/oauth', '_blank');
    const before = calls('automation_status').length;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await settle();
    expect(calls('automation_status').length).toBe(before + 1);
  });

  it('Disconnect deletes the account', async () => {
    transport.onCall('automation_disconnect', () =>
      automationStatus({ connections: [] }),
    );
    await render(<AutomationIntegrations />);
    await click(q('.provider-github .disconnect'));
    await settle();
    expect(calls('automation_disconnect')).toEqual([
      { req: { provider: 'github', account_id: '123' } },
    ]);
    expect(q('.provider-github .disconnect')).toBeNull();
  });

  it('the toggle runs automation here; a refusal says its code in place', async () => {
    transport.onCall('automation_set_local', () => {
      throw { code: 'plan.limit_reached', message: 'no' };
    });
    await render(<AutomationIntegrations />);
    const toggle = q<HTMLInputElement>(
      'input[aria-label="Run automation on this computer"]',
    );
    await click(toggle);
    await settle();
    expect(calls('automation_set_local')).toEqual([{ on: true }]);
    expect(q('.automation-error-code')?.textContent).toBe('plan.limit_reached');
    expect(text()).toContain('Pro and Team');
  });

  it('a status that fails to load says so with a retry', async () => {
    transport.onCall('automation_status', () => {
      throw { code: 'cloud.offline', message: 'x' };
    });
    await render(<AutomationIntegrations />);
    expect(text()).toContain('can’t reach the cloud');
    expect(q('.automation-error-code')?.textContent).toBe('cloud.offline');
    expect(button('Try again')).toBeDefined();
  });

  it('turning a repo on saves its row', async () => {
    transport.onCall('automation_set_repo', () =>
      automationRepo({ enabled: true }),
    );
    await render(<AutomationIntegrations />);
    await click(q('input[aria-label="Automation on acme/web"]'));
    await settle();
    expect(calls('automation_set_repo')).toEqual([
      {
        req: {
          repo: 'acme/web',
          enabled: true,
          run_on: 'cloud_first',
          device_id: null,
          agent: null,
          model: null,
          linear_team: null,
          slack_channels: [],
        },
      },
    ]);
  });
});

describe('Automation runs', () => {
  it('lists runs with their status and stops a live one', async () => {
    transport.onCall('automation_stop_run', () => null);
    await render(<AutomationRunsPage />);
    expect(text()).toContain('acme/web#3: Fix login');
    expect(q('.run-status')?.textContent).toBe('Running');
    expect(text()).toContain('in the cloud');
    await click(button('Stop'));
    await settle();
    expect(calls('automation_stop_run')).toEqual([{ id: 'run_1' }]);
  });

  it('a refused run says why, with the code; no Stop, no space here', async () => {
    transport.onCall('automation_runs', () => [
      automationRun({
        status: 'refused',
        error: 'automation.not_enabled',
        space: null,
        pr_url: 'https://github.com/acme/web/pull/4',
      }),
    ]);
    await render(<AutomationRunsPage />);
    expect(q('.run-error')?.textContent).toContain(
      'Automation is off for this repo.',
    );
    expect(q('.run-error')?.textContent).toContain('automation.not_enabled');
    expect(button('Stop')).toBeUndefined();
    expect(q('.run-open-space')).toBeNull();
    await click(q('.run-pr'));
    expect(open).toHaveBeenCalledWith(
      'https://github.com/acme/web/pull/4',
      '_blank',
    );
  });

  it('reads the runs again while it stays open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await render(<AutomationRunsPage />);
    const first = calls('automation_runs').length;
    expect(first).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(calls('automation_runs').length).toBeGreaterThan(first);
    m!.unmount();
    m = null;
    const after = calls('automation_runs').length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(calls('automation_runs').length).toBe(after);
  });
});
