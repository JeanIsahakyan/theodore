/** A send to a space on another device (#341): the core answers with no
 *  message id, so the optimistic copy must hand over to the host's row by
 *  text, however the two race, and never show beside it. */
import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { FakeTransport } from '../../test/fakeTransport';
import { sendToSpace } from './send';
import { spaceChatKey } from './spaces';

let transport: FakeTransport;
let store: RootStore;

const REQ = (text: string) => ({
  space: 's1',
  text,
  agent: null,
  model: null,
  mode: null,
  attachments: null,
  effort: null,
  mentions: null,
});
const show = { now: false, agent: 'claude' as const, attachments: [] };
const space = { id: 's1', status: 'idle' as const };
const waiting = () => store.ephemeral.spaceSends.get('s1') ?? [];

const hostRow = (id: string, text: string) =>
  store.sync.pool.put('chat_message', id, {
    id,
    pr: spaceChatKey('s1'),
    author: { kind: 'me' },
    text,
    refs: [],
    at: Date.now(),
    failed: null,
  });

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  transport = new FakeTransport();
  transport.onCall('space_send', () => '');
  setTransport(transport);
  store = new RootStore();
});

describe('sendToSpace to a remote space', () => {
  it('hands over when the host row arrives after the answer', async () => {
    await sendToSpace(store, space, REQ('hello'), show);
    expect(waiting()).toHaveLength(1);
    hostRow('m1', 'hello');
    await tick();
    expect(waiting()).toHaveLength(0);
    expect(store.ephemeral.turnKeys.get('m1')).toMatch(/^sending-/);
  });

  it('hands over when the host row arrives first', async () => {
    const sent = sendToSpace(store, space, REQ('hello'), show);
    hostRow('m1', 'hello');
    await sent;
    expect(waiting()).toHaveLength(0);
  });

  it('matches a message the core stored trimmed', async () => {
    await sendToSpace(store, space, REQ('hello\n'), show);
    hostRow('m1', 'hello');
    await tick();
    expect(waiting()).toHaveLength(0);
  });
});
