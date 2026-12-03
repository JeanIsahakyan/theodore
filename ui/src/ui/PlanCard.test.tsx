/** Settings → Account → Plan (docs/plans.md): the plan and usage from
 *  `account_plan`, Upgrade / Manage billing / Compare plans opening the
 *  web, and the upgrade prompt for a `plan.limit_reached`. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, mount, settle, type Mounted } from '../test/dom';
import { setTransport } from '../core/transport';
import type { AccountPlan, AccountStatus } from '../gen/contract';
import { RootStore } from '../stores/RootStore';
import { RootStoreProvider } from '../stores/context';
import { FakeTransport } from '../test/fakeTransport';
import { AccountCard } from './AccountCard';
import { ErrorOrUpgrade, hours, resetLine, usageLine } from './PlanCard';

const opened: string[] = [];
vi.mock('../core/openExternal', () => ({
  openExternal: (url: string) => opened.push(url),
}));

let m: Mounted | null = null;
afterEach(() => {
  m?.unmount();
  m = null;
  opened.length = 0;
});

const button = (host: ParentNode, label: string) =>
  [...host.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label,
  );

const status: AccountStatus = {
  available: true,
  required: true,
  session_ended: false,
  accounts: [],
  user: {
    id: 'user_01',
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    avatar_url: null,
  },
  organization: { id: 'org_me', role: 'admin' },
};

const free: AccountPlan = {
  org_id: 'org_me',
  plan: 'free',
  status: 'none',
  seats: 1,
  devices: 3,
  cloud_minutes_included: 180,
  cloud_minutes_used: 90,
  parallel_cloud_spaces: 1,
  running_cloud_spaces: 0,
  overage: false,
  period_start_ms: Date.UTC(2026, 11, 1),
  period_end_ms: Date.UTC(2027, 0, 1),
  can_manage_billing: true,
  upgrade_url: 'https://theodore.cloud/pricing',
};

const team: AccountPlan = {
  ...free,
  plan: 'team',
  status: 'active',
  seats: 4,
  devices: 10,
  cloud_minutes_included: 4 * 3600,
  cloud_minutes_used: 12 * 60,
};

describe('Settings → Account → Plan', () => {
  let transport: FakeTransport;
  let store: RootStore;

  beforeEach(() => {
    transport = new FakeTransport();
    setTransport(transport);
    store = new RootStore();
    transport.onCall('account_organizations', () => []);
  });

  async function render() {
    store.ephemeral.setAccount(status);
    transport.onCall('account_status', () => status);
    m = await mount(
      <RootStoreProvider store={store}>
        <AccountCard />
      </RootStoreProvider>,
    );
    await settle();
  }
  const card = () => m!.host.querySelector('.account-plan');
  const called = (cmd: string) => transport.calls.filter((c) => c.cmd === cmd);

  it('shows Free with its usage, reset date and devices, and Upgrade', async () => {
    transport.onCall('account_plan', () => free);
    await render();
    expect(card()?.textContent).toContain('Free plan');
    expect(card()?.textContent).toContain('1.5 h of 3 cloud hours used');
    expect(card()?.textContent).toContain('Resets on Jan 1');
    expect(card()?.textContent).toContain('Up to 3 devices');
    const bar = card()?.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('90');
    expect(button(card()!, 'Manage billing')).toBeUndefined();
    await click(button(card()!, 'Upgrade'));
    expect(opened).toEqual(['https://app.theodore.cloud/upgrade?plan=pro']);
  });

  it('shows Team with seats; an admin gets Manage billing', async () => {
    transport.onCall('account_plan', () => team);
    transport.onCall(
      'account_billing_portal',
      () => 'https://billing.stripe.com/p/session/test_1',
    );
    await render();
    expect(card()?.textContent).toContain('Team plan');
    expect(card()?.textContent).toContain('12 h of 240 cloud hours used');
    expect(card()?.textContent).toContain('4 seats');
    expect(button(card()!, 'Upgrade')).toBeUndefined();
    await click(button(card()!, 'Manage billing'));
    await settle();
    expect(called('account_billing_portal')).toHaveLength(1);
    expect(opened).toEqual(['https://billing.stripe.com/p/session/test_1']);
  });

  it('a member of a paid org gets no Manage billing', async () => {
    transport.onCall('account_plan', () => ({
      ...team,
      can_manage_billing: false,
    }));
    await render();
    expect(button(card()!, 'Manage billing')).toBeUndefined();
  });

  it('Compare plans opens the plan page', async () => {
    transport.onCall('account_plan', () => free);
    await render();
    await click(
      [...card()!.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Compare plans'),
      ),
    );
    expect(opened).toEqual(['https://theodore.cloud/pricing']);
  });

  it('is hidden without a plan (an older cloud) or when the read fails', async () => {
    transport.onCall('account_plan', () => null);
    await render();
    expect(card()).toBeNull();
    m!.unmount();
    transport.onCall('account_plan', () => {
      throw Object.assign(new Error('x'), {
        code: 'account.network',
        message: 'account: network: timed out',
      });
    });
    await render();
    expect(card()).toBeNull();
  });

  it('a plan refusal from billing is said with Upgrade', async () => {
    transport.onCall('account_plan', () => team);
    transport.onCall('account_billing_portal', () => {
      throw Object.assign(new Error('x'), {
        code: 'plan.limit_reached',
        message:
          'account: team: Billing needs an admin. https://theodore.cloud/pricing',
      });
    });
    await render();
    await click(button(card()!, 'Manage billing'));
    await settle();
    expect(card()?.querySelector('.plan-limit')?.textContent).toContain(
      'Billing needs an admin.',
    );
    await click(button(card()!, 'Upgrade'));
    expect(opened).toEqual(['https://theodore.cloud/pricing']);
  });
});

describe('ErrorOrUpgrade', () => {
  it('turns a fleet plan refusal into an upgrade prompt', async () => {
    m = await mount(
      <div>
        <ErrorOrUpgrade text="devices: Free includes 3 devices. https://theodore.cloud/pricing (plan.limit_reached)" />
      </div>,
    );
    expect(m.host.textContent).toContain('Free includes 3 devices. —');
    expect(m.host.textContent).not.toContain('plan.limit_reached');
    await click(button(m.host, 'Upgrade'));
    expect(opened).toEqual(['https://theodore.cloud/pricing']);
  });

  it('leaves any other error as it is', async () => {
    m = await mount(
      <div>
        <ErrorOrUpgrade text="refused by the cloud: fleet.offline" />
      </div>,
    );
    expect(m.host.textContent).toBe('refused by the cloud: fleet.offline');
    expect(button(m.host, 'Upgrade')).toBeUndefined();
  });
});

describe('plan words', () => {
  it('says hours plainly', () => {
    expect(hours(0)).toBe('0 h');
    expect(hours(90)).toBe('1.5 h');
    expect(hours(720)).toBe('12 h');
    expect(hours(605)).toBe('10 h');
    expect(usageLine({ ...free, cloud_minutes_used: 0 })).toBe(
      '0 h of 3 cloud hours used',
    );
    expect(resetLine(Date.UTC(2027, 1, 1))).toBe('Resets on Feb 1');
  });
});
