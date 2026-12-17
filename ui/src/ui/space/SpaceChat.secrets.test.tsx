/** Secrets in a space's chat (docs/spaces.md "Secrets"): the agent's secure
 *  card, and the warning when you paste a key into the composer. */
import { act, createRef } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mount, settle, typeInto, type Mounted } from '../../test/dom';
import type { Space } from '../../gen/contract';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { FakeTransport } from '../../test/fakeTransport';
import { SpaceChat } from './SpacePage';
import { installChatLayout, uninstallChatLayout } from '../../test/chatLayout';
import { resetAgentModels } from '../useAgentModels';

Element.prototype.scrollIntoView ??= function () {};

const KEY = 'ghp_' + 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5';

const space = (over: Partial<Space> = {}): Space => ({
  id: 's1',
  project: 'github:acme/app',
  name: 's1',
  goal: '',
  branch: 'theo/s1',
  base: 'main',
  base_sha: 'b',
  head_sha: 'h',
  worktree: '/tmp/s1',
  status: 'idle',
  agent: 'claude',
  model: null,
  mode: 'edit',
  review_pr: null,
  pr: null,
  turns: 1,
  run: null,
  error: null,
  created_at: 0,
  updated_at: 0,
  ...over,
});

const asking = (over: Partial<Space> = {}) =>
  space({
    status: 'running',
    run: 'space:s1:u2',
    question: {
      id: 'q1',
      run: 'space:s1:u2',
      asked_at: 0,
      questions: [
        {
          question: 'STRIPE_API_KEY: to call Stripe',
          options: ['Save to project', 'Use once'],
        },
      ],
      secret: { name: 'STRIPE_API_KEY', reason: 'to call Stripe' },
    },
    ...over,
  });

beforeAll(installChatLayout);
afterAll(uninstallChatLayout);

let m: Mounted | null = null;
let transport: FakeTransport;

afterEach(() => {
  m?.unmount();
  m = null;
  resetAgentModels();
});

async function render(s: Space) {
  transport = new FakeTransport();
  transport.onCall('detect_agents', () => []);
  transport.onCall('space_skills', () => []);
  transport.onCall('space_send', () => 'stored');
  transport.onCall('answer_space_secret', () => null);
  transport.onCall('set_secret', () => null);
  transport.onCall('space_send_raw', () => 'stored-raw');
  transport.onCall('put_space_secret', () => null);
  setTransport(transport);
  const store = new RootStore();
  store.sync.pool.put('space', s.id, s);
  m = await mount(
    <RootStoreProvider store={store}>
      <SpaceChat space={s} config={null} handle={createRef()} />
    </RootStoreProvider>,
  );
  await settle();
  return store;
}

const q = (sel: string) => m!.host.querySelector<HTMLElement>(sel);
const box = () => q('.chat-input textarea');
const sends = () => transport.calls.filter((c) => c.cmd === 'space_send');

describe('the secure card', () => {
  it('a masked field; Save to project sends the value once and clears it', async () => {
    await render(asking());
    const card = q('.space-secret')!;
    expect(card.textContent).toContain('STRIPE_API_KEY');
    expect(card.textContent).toContain('to call Stripe');
    // Not a question card: no options to click through.
    expect(q('.space-question')).toBeNull();
    const input = card.querySelector<HTMLInputElement>('input')!;
    expect(input.type).toBe('password');
    const save = card.querySelector<HTMLButtonElement>('.secret-save')!;
    expect(save.disabled || save.getAttribute('aria-disabled') === 'true').toBe(
      true,
    );
    await typeInto(input, 'hunter2-the-value');
    await act(async () =>
      card.querySelector<HTMLButtonElement>('.secret-save')!.click(),
    );
    await settle();
    expect(
      transport.calls.find((c) => c.cmd === 'answer_space_secret'),
    ).toMatchObject({
      args: {
        req: {
          space: 's1',
          question: 'q1',
          value: 'hunter2-the-value',
          save: true,
        },
      },
    });
    // The field doesn't keep it, and it isn't a question answer.
    expect(q('.space-secret input')!.getAttribute('value') ?? '').toBe('');
    expect(transport.calls.some((c) => c.cmd === 'answer_space_question')).toBe(
      false,
    );
  });

  it('Use once answers without saving', async () => {
    await render(asking());
    const input = q('.space-secret input')!;
    await typeInto(input, 'once-value');
    await act(async () => q('.secret-once')!.click());
    await settle();
    expect(
      transport.calls.find((c) => c.cmd === 'answer_space_secret'),
    ).toMatchObject({ args: { req: { value: 'once-value', save: false } } });
  });

  it('a space on another device takes it too, sealed for that computer', async () => {
    await render(
      asking({
        remote: {
          host: 'h1',
          host_name: 'Studio Mac',
          id: 'r1',
        } as unknown as Space['remote'],
      }),
    );
    const card = q('.space-secret')!;
    expect(card.textContent).toContain('Sealed for Studio Mac');
    const input = card.querySelector<HTMLInputElement>('input')!;
    expect(input.type).toBe('password');
    await typeInto(input, 'remote-value');
    await act(async () => q('.secret-once')!.click());
    await settle();
    expect(
      transport.calls.find((c) => c.cmd === 'answer_space_secret'),
    ).toMatchObject({
      args: {
        req: {
          space: 's1',
          question: 'q1',
          value: 'remote-value',
          save: false,
        },
      },
    });
  });
});

describe('pasting a key into the composer', () => {
  it('warns, holds the message, and offers to store it as a secret instead', async () => {
    await render(space());
    await typeInto(box(), `deploy with ${KEY} please`);
    const warn = q('.secret-warning')!;
    expect(warn.textContent).toContain('looks like a secret');
    expect(warn.textContent).toContain('GitHub token');
    // Sending is held.
    await act(async () => q('.chat-input button[aria-label="Send"]')!.click());
    await settle();
    expect(sends()).toHaveLength(0);

    await act(async () => q('.secret-store')!.click());
    await settle();
    const name = q('.secret-name')!;
    expect((name as HTMLInputElement).value).toBe('GITHUB_TOKEN');
    await act(async () => q('.secret-store')!.click());
    await settle();
    expect(transport.calls.find((c) => c.cmd === 'set_secret')).toMatchObject({
      args: {
        scope: 'project',
        project: 'github:acme/app',
        name: 'GITHUB_TOKEN',
        value: KEY,
      },
    });
    // The message holds a reference, the key is gone from it.
    expect((box() as HTMLTextAreaElement).value).toBe(
      'deploy with $GITHUB_TOKEN please',
    );
    expect(q('.secret-warning')).toBeNull();
    await act(async () => q('.chat-input button[aria-label="Send"]')!.click());
    await settle();
    expect(sends()).toHaveLength(1);
    expect(JSON.stringify(sends()[0])).not.toContain(KEY);
  });

  it('"Send with the key redacted" sends the message; the bubble shows $NAME', async () => {
    await render(space());
    await typeInto(box(), `key ${KEY}`);
    expect(q('.secret-send-anyway')).toBeNull();
    await act(async () => q('.secret-send-redacted')!.click());
    await settle();
    expect(q('.secret-warning')).toBeNull();
    await act(async () => q('.chat-input button[aria-label="Send"]')!.click());
    await settle();
    expect(sends()).toHaveLength(1);
    // Through the plain send: the core redacts, never the raw command.
    expect(transport.calls.some((c) => c.cmd === 'space_send_raw')).toBe(false);
    // What the chat shows meanwhile has no key in it.
    expect(document.body.textContent).not.toContain(KEY);
    expect(document.body.textContent).toContain('key $GITHUB_TOKEN');
  });

  it('"Send raw" needs a second confirmation, then sends it as typed once', async () => {
    await render(space());
    await typeInto(box(), `key ${KEY}`);
    await act(async () => q('.secret-send-raw')!.click());
    await settle();
    // The first press only asks again; nothing is sent, the warning stays.
    expect(q('.secret-raw-confirm')!.textContent).toContain('as typed');
    expect(q('.secret-warning')).not.toBeNull();
    expect(transport.calls.some((c) => c.cmd === 'space_send_raw')).toBe(false);
    await act(async () => q('.secret-send-raw-cancel')!.click());
    await settle();
    expect(q('.secret-raw-confirm')).toBeNull();

    await act(async () => q('.secret-send-raw')!.click());
    await act(async () => q('.secret-send-raw-confirm-button')!.click());
    await settle();
    expect(q('.secret-warning')).toBeNull();
    await act(async () => q('.chat-input button[aria-label="Send"]')!.click());
    await settle();
    const raw = transport.calls.filter((c) => c.cmd === 'space_send_raw');
    expect(raw).toHaveLength(1);
    expect(JSON.stringify(raw[0])).toContain(KEY);
    expect(sends()).toHaveLength(0);
  });

  it('says nothing about ordinary messages', async () => {
    await render(space());
    await typeInto(box(), 'fix src/ui/space/SpacePage.tsx');
    expect(q('.secret-warning')).toBeNull();
  });
});

describe('pasting a key in a space on another device', () => {
  it('has no "Send raw": that computer always redacts', async () => {
    await render(
      space({
        remote: {
          host: 'h1',
          host_name: 'Studio Mac',
          id: 'r1',
        } as unknown as Space['remote'],
      }),
    );
    await typeInto(box(), `deploy with ${KEY} please`);
    expect(q('.secret-send-redacted')).not.toBeNull();
    expect(q('.secret-send-raw')).toBeNull();
  });

  it('stores it on that computer through put_space_secret', async () => {
    await render(
      space({
        remote: {
          host: 'h1',
          host_name: 'Studio Mac',
          id: 'r1',
        } as unknown as Space['remote'],
      }),
    );
    await typeInto(box(), `deploy with ${KEY} please`);
    await act(async () => q('.secret-store')!.click());
    await settle();
    await act(async () => q('.secret-store')!.click());
    await settle();
    expect(
      transport.calls.find((c) => c.cmd === 'put_space_secret'),
    ).toMatchObject({
      args: { space: 's1', name: 'GITHUB_TOKEN', value: KEY },
    });
    expect(transport.calls.some((c) => c.cmd === 'set_secret')).toBe(false);
    expect((box() as HTMLTextAreaElement).value).toBe(
      'deploy with $GITHUB_TOKEN please',
    );
  });
});
