import { afterEach, describe, expect, it } from 'vitest';
import { act, useState } from 'react';
import { click, mount, settle, typeInto, type Mounted } from '../../test/dom';
import type { ChatMessage, Space } from '../../gen/contract';
import { setTransport } from '../../core/transport';
import { FakeTransport } from '../../test/fakeTransport';
import { Composer } from './Composer';
import { QueuedMessages } from './QueuedMessages';

let m: Mounted | null = null;
afterEach(() => {
  m?.unmount();
  m = null;
});

const space = (status: Space['status']): Space =>
  ({
    id: 's1',
    status,
    agent: 'claude',
    mode: 'edit',
  }) as Space;

const queued = (id: string, held = false): ChatMessage => ({
  id,
  pr: 'space:s1',
  author: { kind: 'me' },
  text: `text ${id}`,
  refs: [],
  at: 1,
  queued: { seq: 1, held },
});

const button = (label: string) =>
  [...m!.host.querySelectorAll('button')].find(
    (b) => b.textContent === label,
  ) ?? null;

describe('the queue under a running turn', () => {
  it('offers Edit and Cancel while it waits, Send once held', async () => {
    const transport = new FakeTransport();
    setTransport(transport);
    transport.onCall('space_queued', () => null);
    m = await mount(
      <QueuedMessages space={space('running')} queued={[queued('q1')]} />,
    );
    expect(m.host.textContent).toContain('queued');
    expect(button('Send')).toBeNull();
    await click(button('Cancel'));
    await settle();
    expect(transport.calls.at(-1)).toMatchObject({
      cmd: 'space_queued',
      args: { req: { space: 's1', message: 'q1', action: { kind: 'cancel' } } },
    });
    m.unmount();

    m = await mount(
      <QueuedMessages space={space('idle')} queued={[queued('q2', true)]} />,
    );
    expect(m.host.textContent).toContain('held');
    expect(m.host.textContent).toContain('Send or drop');
    await click(button('Send'));
    await settle();
    expect(transport.calls.at(-1)).toMatchObject({
      args: { req: { message: 'q2', action: { kind: 'send' } } },
    });
  });

  it('offers Send now while a turn runs, and says whether it steers or stops', async () => {
    const transport = new FakeTransport();
    setTransport(transport);
    transport.onCall('space_queued', () => null);
    m = await mount(
      <QueuedMessages space={space('running')} queued={[queued('q1')]} />,
    );
    await click(button('Send now'));
    await settle();
    expect(transport.calls.at(-1)).toMatchObject({
      cmd: 'space_queued',
      args: { req: { message: 'q1', action: { kind: 'send_now' } } },
    });
    m.unmount();
    // Idle: plain Send, no Send now.
    m = await mount(
      <QueuedMessages space={space('idle')} queued={[queued('q2', true)]} />,
    );
    expect(button('Send now')).toBeNull();
    expect(button('Send')).not.toBeNull();
  });

  it('labels a parent space’s queued message', async () => {
    const fromParent = {
      ...queued('q1'),
      from_space: { space: 'p1', title: 'Split', parent: true },
    } as ChatMessage;
    m = await mount(
      <QueuedMessages space={space('running')} queued={[fromParent]} />,
    );
    expect(m.host.textContent).toContain('from parent space');
    expect(m.host.textContent).not.toContain('you');
  });

  it('shows a mirrored space’s queue as its host’s: Send now and Cancel go there, Edit is changed there', async () => {
    const remote = {
      ...space('running'),
      remote: { space: 'rs_1', host_device: 'dev_2', host_name: 'mac2' },
    } as Space;
    m = await mount(<QueuedMessages space={remote} queued={[queued('q1')]} />);
    expect(m.host.textContent).toContain('queued on mac2');
    expect(button('Cancel')).not.toBeNull();
    expect(button('Send now')).not.toBeNull();
    expect(button('Edit')).toBeNull();
    expect(button('Send')).toBeNull();
  });

  it('edits the text in place', async () => {
    const transport = new FakeTransport();
    setTransport(transport);
    transport.onCall('space_queued', () => null);
    m = await mount(
      <QueuedMessages space={space('running')} queued={[queued('q1')]} />,
    );
    await click(button('Edit'));
    await settle();
    const area = m.host.querySelector('textarea')!;
    await typeInto(area, 'better words');
    await click(button('Save'));
    await settle();
    expect(transport.calls.at(-1)).toMatchObject({
      args: {
        req: { message: 'q1', action: { kind: 'edit', text: 'better words' } },
      },
    });
  });
});

describe('the composer while a turn runs', () => {
  it('⏎ queues, ⌘⏎ sends now', async () => {
    const log: string[] = [];
    function Box() {
      const [text, setText] = useState('more');
      return (
        <Composer
          value={text}
          onChange={setText}
          onSubmit={() => log.push(`queue:${text}`)}
          onSendNow={() => log.push(`now:${text}`)}
          placeholder="Ask"
          running
          queueWhileRunning
        />
      );
    }
    m = await mount(<Box />);
    const box = m.host.querySelector('textarea')!;
    const key = (init: KeyboardEventInit) =>
      act(async () => {
        box.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
      });
    await key({});
    await key({ metaKey: true });
    expect(log).toEqual(['queue:more', 'now:more']);
    expect(m.host.querySelector('button[aria-label="Stop"]')).not.toBeNull();
    expect(m.host.querySelector('button[aria-label="Queue"]')).not.toBeNull();
    expect(
      m.host.querySelector('button[aria-label="Send now"]'),
    ).not.toBeNull();
  });
});

describe('the composer of a chat that runs side by side', () => {
  it('has no Queue or Send now while running', async () => {
    m = await mount(
      <Composer
        value="q"
        onChange={() => {}}
        onSubmit={() => {}}
        placeholder="Ask"
        running
        sendWhileRunning
      />,
    );
    expect(m.host.querySelector('button[aria-label="Stop"]')).not.toBeNull();
    expect(m.host.querySelector('button[aria-label="Queue"]')).toBeNull();
    expect(m.host.querySelector('button[aria-label="Send now"]')).toBeNull();
  });
});
