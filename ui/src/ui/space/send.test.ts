/** A message sent to a space on another device shows once: the host's row
 *  carries the `client_id` the send went with, and replaces the optimistic
 *  copy by that id (docs/fleet.md "One space UI: mirrored rows"). */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, SpaceSendRequest } from '../../gen/contract';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { FakeTransport } from '../../test/fakeTransport';
import { sendToSpace } from './send';
import { spaceChatKey } from './spaces';

const row = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  pr: spaceChatKey('rs_1'),
  author: { kind: 'me' },
  text: 'hello',
  refs: [],
  at: 1,
  failed: null,
  ...over,
});

const request = (text = 'hello'): SpaceSendRequest => ({
  space: 'rs_1',
  text,
  agent: null,
  model: null,
  mode: null,
  attachments: null,
  effort: null,
  mentions: null,
  client_id: null,
});

const show = { now: false, agent: 'claude' as const, attachments: [] };

const flush = () => new Promise((r) => setTimeout(r, 0));

let sent: SpaceSendRequest | null = null;

function setup(answer: string) {
  const transport = new FakeTransport();
  transport.onCall('space_send', (args) => {
    sent = (args as { req: SpaceSendRequest }).req;
    return answer;
  });
  setTransport(transport);
  return new RootStore();
}

afterEach(() => {
  sent = null;
});

describe('sendToSpace reconciles by client id', () => {
  it('sends its id with the message', async () => {
    const store = setup('');
    void sendToSpace(store, { id: 'rs_1', status: 'idle' }, request(), show);
    await flush();
    const mine = store.ephemeral.spaceSends.get('rs_1')![0]!;
    expect(sent!.client_id).toBe(mine.key);
  });

  it('swaps the optimistic copy for the echoed row at once, even before the core answered', async () => {
    const store = setup('');
    const done = sendToSpace(
      store,
      { id: 'rs_1', status: 'idle' },
      request(),
      show,
    );
    const mine = store.ephemeral.spaceSends.get('rs_1')![0]!;
    // The host's echo arrives first, carrying the id.
    store.sync.pool.put(
      'chat_message',
      'h1',
      row('h1', { client_id: mine.key }),
    );
    expect(store.ephemeral.spaceSends.get('rs_1')).toBeUndefined();
    expect(store.ephemeral.turnKeys.get('h1')).toBe(mine.key);
    await done;
    expect(store.ephemeral.spaceSends.get('rs_1')).toBeUndefined();
  });

  it('a space on another device answers "": the echo still lands it, once', async () => {
    const store = setup('');
    await sendToSpace(store, { id: 'rs_1', status: 'idle' }, request(), show);
    const mine = store.ephemeral.spaceSends.get('rs_1')![0]!;
    // An older send's row, same text, other id: not this send's.
    store.sync.pool.put(
      'chat_message',
      'h0',
      row('h0', { client_id: 'sending-old-1' }),
    );
    expect(store.ephemeral.spaceSends.get('rs_1')).toHaveLength(1);
    store.sync.pool.put(
      'chat_message',
      'h1',
      row('h1', { client_id: mine.key }),
    );
    expect(store.ephemeral.spaceSends.get('rs_1')).toBeUndefined();
  });

  it('two sends of the same text each take their own row', async () => {
    const store = setup('');
    await sendToSpace(store, { id: 'rs_1', status: 'idle' }, request(), show);
    await sendToSpace(store, { id: 'rs_1', status: 'idle' }, request(), show);
    const [a, b] = store.ephemeral.spaceSends.get('rs_1')!;
    store.sync.pool.put('chat_message', 'h2', row('h2', { client_id: b!.key }));
    expect(store.ephemeral.spaceSends.get('rs_1')!.map((s) => s.key)).toEqual([
      a!.key,
    ]);
  });
});
