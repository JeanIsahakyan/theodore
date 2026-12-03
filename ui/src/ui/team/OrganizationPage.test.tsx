/** Settings → Organization and the team store, over the fake transport. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, settle, type Mounted } from '../../test/dom';
import { setTransport } from '../../core/transport';
import type { TeamMembers, TeamState, TeamView } from '../../gen/contract';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { FakeTransport } from '../../test/fakeTransport';
import { OrganizationPage } from './OrganizationPage';

let m: Mounted | null = null;
let transport: FakeTransport;
let store: RootStore;

afterEach(() => {
  m?.unmount();
  m = null;
});

beforeEach(() => {
  transport = new FakeTransport();
  setTransport(transport);
  store = new RootStore();
});

const state = (over: Partial<TeamState> = {}): TeamState => ({
  org_id: 'org_acme',
  role: 'owner',
  repos: ['github:acme/api'],
  assignments: [],
  skills: [],
  config_yaml: null,
  policy: {},
  ...over,
});

const view = (over: Partial<TeamView> = {}): TeamView => ({
  status: 'team',
  org_id: 'org_acme',
  org_name: 'Acme',
  me: 'u1',
  state: state(),
  synced_at: 1,
  stale: false,
  upgrade_url: null,
  ...over,
});

const members: TeamMembers = {
  members: [
    { user_id: 'u1', email: 'ada@acme.dev', role: 'owner' },
    { user_id: 'u2', email: 'bob@acme.dev', role: 'member' },
  ],
  invites: [{ id: 'i1', email: 'cy@acme.dev', role: 'member' }],
  seats: { used: 7, purchased: 10 },
};

async function render(v: TeamView) {
  store.team.setView(v);
  transport.onCall('team_refresh', () => v);
  transport.onCall('team_members', () => members);
  m = await mount(
    <RootStoreProvider store={store}>
      <OrganizationPage />
    </RootStoreProvider>,
  );
  await settle();
}

const buttonNamed = (label: string) =>
  [...m!.host.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label,
  );

describe('Settings → Organization', () => {
  it('heads the page with the org, the plan and the seats', async () => {
    await render(view());
    expect(m!.host.querySelector('.org-header')?.textContent).toBe(
      'Acme · Team · 7 of 10 seats',
    );
    expect(transport.calls.some((c) => c.cmd === 'team_refresh')).toBe(true);
  });

  it('lets an owner invite, change roles and remove', async () => {
    await render(view());
    expect(m!.host.querySelector('input[type="email"]')).toBeTruthy();
    expect(buttonNamed('Remove')).toBeTruthy();
    expect(buttonNamed('Revoke')).toBeTruthy();
  });

  it('shows a member everything read-only', async () => {
    await render(view({ state: state({ role: 'member' }) }));
    expect(m!.host.textContent).toContain('read-only');
    expect(m!.host.textContent).toContain('bob@acme.dev');
    expect(m!.host.querySelector('input[type="email"]')).toBeNull();
    expect(buttonNamed('Remove')).toBeUndefined();
    expect(buttonNamed('Revoke')).toBeUndefined();
    // Anyone may leave.
    expect(m!.host.querySelector('.org-leave')).toBeTruthy();
  });

  it('offers only Create a team in a personal org, with the upgrade link', async () => {
    await render(
      view({
        status: 'personal',
        state: null,
        upgrade_url: 'https://theodore.cloud/pricing',
      }),
    );
    expect(m!.host.querySelector('.team-create')).toBeTruthy();
    expect(m!.host.querySelector('.team-upgrade')).toBeTruthy();
    expect(m!.host.querySelector('.org-header')).toBeNull();
  });

  it('turns into Create a team when the plan is missing', async () => {
    store.team.setView(view());
    transport.onCall('team_refresh', () => view());
    transport.onCall('team_view', () => view());
    transport.onCall('team_members', () => {
      throw { code: 'team.plan_required', message: 'needs the Team plan' };
    });
    m = await mount(
      <RootStoreProvider store={store}>
        <OrganizationPage />
      </RootStoreProvider>,
    );
    await settle();
    expect(m.host.querySelector('.team-create')).toBeTruthy();
  });
});

describe('TeamStore', () => {
  it('takes every team_state event', () => {
    expect(store.team.visible).toBe(false);
    expect(store.team.handle({ type: 'team_state', view: view() })).toBe(true);
    expect(store.team.isTeam).toBe(true);
    expect(store.team.state?.repos).toEqual(['github:acme/api']);
    store.team.handle({
      type: 'team_state',
      view: view({ status: 'off', state: null }),
    });
    expect(store.team.visible).toBe(false);
    expect(store.team.policy).toBe(null);
  });

  it('refreshes on window focus, not while off', async () => {
    const target = new EventTarget();
    const stop = store.team.watchFocus(
      target as unknown as Pick<
        Window,
        'addEventListener' | 'removeEventListener'
      >,
    );
    transport.onCall('team_refresh', () => view({ org_name: 'Acme 2' }));
    target.dispatchEvent(new Event('focus'));
    await settle();
    expect(
      transport.calls.filter((c) => c.cmd === 'team_refresh'),
    ).toHaveLength(0);
    store.team.setView(view());
    target.dispatchEvent(new Event('focus'));
    await settle();
    expect(store.team.orgName).toBe('Acme 2');
    stop();
  });
});
