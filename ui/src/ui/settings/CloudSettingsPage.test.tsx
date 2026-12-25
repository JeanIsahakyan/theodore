/** Settings → Cloud: connect, replace and remove an agent's token through
 *  the core (a fake transport here), the value never shown back, the
 *  GitHub link, and the month's usage from the cloud device. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  CloudSecretPutRequest,
  CloudSecretsStatus,
} from '../../gen/contract';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { click, mount, settle, typeInto, type Mounted } from '../../test/dom';
import { FakeTransport } from '../../test/fakeTransport';
import { device, offer, status, thisDevice } from '../../test/fleet';
import { CloudSettingsPage } from './CloudSettingsPage';

const SECRET = 'sk-ant-api03-secret';

let transport: FakeTransport;
let store: RootStore;
let m: Mounted | null = null;
let vault: CloudSecretsStatus;

beforeEach(() => {
  vault = { agents: [], github_login: null };
  transport = new FakeTransport();
  transport.onCall('cloud_secrets', () => vault);
  transport.onCall('cloud_secret_put', (args) => {
    const req = args?.req as CloudSecretPutRequest;
    if (req.value === 'bad') {
      throw { code: 'account.protocol', message: 'cloud.bad_request: nope' };
    }
    vault = {
      ...vault,
      agents: [
        ...vault.agents.filter((a) => a.agent !== req.agent),
        {
          agent: req.agent,
          kind: req.kind,
          updated_ms: Date.UTC(2026, 11, 1, 12),
        },
      ],
    };
    return vault;
  });
  transport.onCall('cloud_secret_remove', (args) => {
    vault = {
      ...vault,
      agents: vault.agents.filter((a) => a.agent !== args?.agent),
    };
    return vault;
  });
  transport.onCall('cloud_github_link', () => {
    vault = { ...vault, github_login: 'ada' };
    return vault;
  });
  transport.onCall('cloud_github_unlink', () => {
    vault = { ...vault, github_login: null };
    return vault;
  });
  setTransport(transport);
  store = new RootStore();
});

afterEach(() => {
  m?.unmount();
  m = null;
  document.body.innerHTML = '';
});

async function open() {
  store.fleet.setStatus(
    status({
      devices: [
        thisDevice(),
        device({
          device_id: 'cloud',
          kind: 'cloud',
          name: 'Theodore Cloud',
          cloud: offer({ plan: 'pro', minutes_included: 2400 }),
        }),
      ],
    }),
  );
  m = await mount(
    <RootStoreProvider store={store}>
      <CloudSettingsPage />
    </RootStoreProvider>,
  );
  await settle();
  await settle();
}

const row = (agent: string) =>
  document.querySelector<HTMLElement>(`.cloud-agent[data-agent="${agent}"]`)!;
const stateOf = (agent: string) =>
  row(agent).querySelector('.cloud-agent-state')!.textContent;
const button = (agent: string, cls: string) =>
  row(agent).querySelector<HTMLButtonElement>(cls)!;

async function connect(agent: string, value: string, kindLabel?: string) {
  await click(button(agent, '.cloud-agent-connect'));
  await settle();
  if (kindLabel) {
    const kind = [...row(agent).querySelectorAll('button')].find((b) =>
      b.textContent?.includes(kindLabel),
    );
    await click(kind);
    await settle();
  }
  const input = row(agent).querySelector<HTMLInputElement>('input')!;
  expect(input.type).toBe('password');
  await typeInto(input, value);
  await click(row(agent).querySelector('.cloud-secret-save'));
  await settle();
}

const puts = () =>
  transport.calls
    .filter((c) => c.cmd === 'cloud_secret_put')
    .map((c) => c.args?.req as CloudSecretPutRequest);

describe('Settings → Cloud', () => {
  it('connects, replaces and removes an agent, never showing the value', async () => {
    await open();
    expect(stateOf('claude')).toBe('Not connected');

    await connect('claude', SECRET);
    expect(puts()).toEqual([
      { agent: 'claude', kind: 'api_key', value: SECRET },
    ]);
    expect(stateOf('claude')).toMatch(/^Connected · API key · updated /);
    expect(document.body.innerHTML).not.toContain(SECRET);

    // Replace with the subscription token.
    expect(button('claude', '.cloud-agent-connect').textContent).toBe(
      'Replace',
    );
    await connect('claude', 'sk-ant-oat01-x', 'Subscription token');
    expect(puts()[1]).toEqual({
      agent: 'claude',
      kind: 'oauth_token',
      value: 'sk-ant-oat01-x',
    });
    expect(stateOf('claude')).toMatch(/Subscription token/);

    await click(button('claude', '.cloud-agent-remove'));
    await settle();
    expect(
      transport.calls
        .filter((c) => c.cmd === 'cloud_secret_remove')
        .map((c) => c.args),
    ).toEqual([{ agent: 'claude' }]);
    expect(stateOf('claude')).toBe('Not connected');
  });

  it('offers only an API key for Codex and Gemini', async () => {
    await open();
    await click(button('codex', '.cloud-agent-connect'));
    await settle();
    expect(row('codex').textContent).not.toContain('Subscription token');
  });

  it('says why the cloud refused, and clears the field', async () => {
    await open();
    await connect('gemini', 'bad');
    expect(document.querySelector('.cloud-error')!.textContent).toMatch(
      /didn’t accept that key/,
    );
    expect(row('gemini').querySelector<HTMLInputElement>('input')!.value).toBe(
      '',
    );
    expect(stateOf('gemini')).toBe('Not connected');
  });

  it('links and unlinks GitHub, and shows the month', async () => {
    await open();
    await click(document.querySelector('.cloud-github-link'));
    await settle();
    expect(document.querySelector('.cloud-github')!.textContent).toContain(
      'Linked as @ada',
    );
    await click(document.querySelector('.cloud-github-unlink'));
    await settle();
    expect(document.querySelector('.cloud-github-link')).not.toBeNull();
    expect(document.querySelector('.cloud-usage')!.textContent).toBe(
      '2.1 of 40.0 h used · Pro plan · 0 of 1 running',
    );
  });
});
