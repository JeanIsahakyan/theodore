import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/fleet/contract';
import { cleanMessage, cleanSpace } from '../src/fleet/mirror';
import {
  canCompactNow,
  compactionDivider,
  contextMeter,
  estimateTokens,
  formatTokens,
  longMessageWarning,
} from '../src/ui/contextMeter';
import {
  canCompactSpace,
  runSpaceMenuItem,
  spaceMenuItems,
} from '../src/ui/spaceMenu';
import type { FleetDeviceView, SpaceView } from '../src/fleet/types';

const at = (used: number, window: number | null = 100) =>
  contextMeter({ used, window });

describe('contextMeter', () => {
  it.each([
    [0, 'ok', 0],
    [69, 'ok', 69],
    [70, 'warn', 70],
    [89, 'warn', 89],
    [90, 'danger', 90],
    [100, 'danger', 100],
    [250, 'danger', 100],
  ])('%i of 100 → %s, %i%%', (used, level, percent) => {
    const m = at(used)!;
    expect(m.level).toBe(level);
    expect(m.percent).toBe(percent);
  });

  it('shows tokens only without a window', () => {
    const m = contextMeter({ used: 158_000, window: null })!;
    expect(m).toMatchObject({
      level: 'ok',
      percent: null,
      short: '158k',
      hint: null,
    });
    expect(m.detail).toBe('Context: 158k tokens');
  });

  it('hides without context', () => {
    expect(contextMeter(null)).toBeNull();
    expect(contextMeter(undefined)).toBeNull();
  });

  it('words the details and the hint', () => {
    const m = contextMeter({ used: 158_000, window: 200_000 })!;
    expect(m.detail).toBe('Context: 158k / 200k tokens (79%)');
    expect(m.hint).toBe('The agent will compact soon');
    expect(contextMeter({ used: 10_000, window: 200_000 })!.hint).toBeNull();
  });
});

describe('formatTokens', () => {
  it.each([
    [0, '0'],
    [999, '999'],
    [1000, '1k'],
    [12_500, '12.5k'],
    [158_000, '158k'],
    [1_000_000, '1M'],
    [1_250_000, '1.3M'],
  ])('%i → %s', (n, s) => expect(formatTokens(n)).toBe(s));
});

describe('longMessageWarning', () => {
  const w200 = (used: number) => contextMeter({ used, window: 200_000 });
  it('warns when used + estimate passes 90%', () => {
    const text = 'x'.repeat(4 * 10_000); // ≈10k tokens
    expect(estimateTokens(text)).toBe(10_000);
    expect(longMessageWarning(text, w200(172_000))).toMatch(/10k tokens/);
    expect(longMessageWarning(text, w200(100_000))).toBeNull();
  });
  it('warns on a >10% message while at warn or above', () => {
    const text = 'x'.repeat(4 * 25_000);
    expect(longMessageWarning(text, w200(145_000))).not.toBeNull();
    expect(longMessageWarning(text, w200(20_000))).toBeNull();
  });
  it('stays quiet without a meter, a window or text', () => {
    expect(longMessageWarning('x'.repeat(10_000_000), null)).toBeNull();
    expect(
      longMessageWarning(
        'x'.repeat(10_000_000),
        contextMeter({ used: 1, window: null }),
      ),
    ).toBeNull();
    expect(longMessageWarning('  ', w200(199_000))).toBeNull();
  });
});

const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1',
  pr: 'space:rs_1',
  author: { kind: 'agent', agent: 'claude' },
  text: 'Context compacted — earlier messages summarized for the agent',
  at: 1,
  ...over,
});

describe('compactionDivider', () => {
  it('reads a compacted notice, with summary and size', () => {
    const d = compactionDivider(
      msg({
        notice: {
          kind: 'compacted',
          trigger: 'auto',
          pre_tokens: 159_000,
          summary: 'We did X',
        },
      }),
    );
    expect(d).toEqual({
      label: 'Context compacted — earlier messages summarized for the agent',
      was: 'was 159k tokens',
      summary: 'We did X',
    });
  });
  it('has no summary or size when the host sent none', () => {
    const d = compactionDivider(
      msg({
        notice: {
          kind: 'compacted',
          trigger: null,
          pre_tokens: null,
          summary: '  ',
        },
      }),
    );
    expect(d).toMatchObject({ was: null, summary: null });
  });
  it('leaves ordinary and unknown-notice rows as messages', () => {
    expect(compactionDivider(msg())).toBeNull();
    const unknown = cleanMessage(
      { ...msg(), notice: { kind: 'something_new' } },
      'rs_1',
    )!;
    expect(unknown.notice).toBeUndefined();
    expect(compactionDivider(unknown)).toBeNull();
  });
});

describe('the mirror passes the fields through', () => {
  it('keeps a compacted notice and a space context', () => {
    const m = cleanMessage(
      {
        ...msg(),
        notice: {
          kind: 'compacted',
          trigger: 'manual',
          pre_tokens: 5,
          summary: 's',
        },
      },
      'rs_1',
    )!;
    expect(m.notice).toEqual({
      kind: 'compacted',
      trigger: 'manual',
      pre_tokens: 5,
      summary: 's',
    });
    const s = cleanSpace(
      { id: 'rs_1', context: { used: 10, window: null, at: 3 } },
      'rs_1',
    )!;
    expect(s.context).toEqual({ used: 10, window: null, at: 3 });
    expect(cleanSpace({ id: 'rs_1' }, 'rs_1')!.context).toBeUndefined();
  });
});

describe('Compact now', () => {
  it('needs Claude and a space that can take a message', () => {
    expect(canCompactNow({ agent: 'claude', status: 'idle' })).toBe(true);
    expect(canCompactNow({ agent: 'claude', status: 'waiting' })).toBe(true);
    expect(canCompactNow({ agent: 'claude', status: 'running' })).toBe(false);
    expect(
      canCompactNow({ agent: 'claude', status: 'idle', archived: true }),
    ).toBe(false);
    expect(canCompactNow({ agent: 'codex', status: 'idle' })).toBe(false);
    expect(canCompactNow({ agent: null, status: 'idle' })).toBe(false);
  });

  const host = (): FleetDeviceView => ({
    deviceId: 'd',
    name: 'm',
    kind: 'desktop',
    os: 'macos',
    online: true,
    acceptsRemote: true,
    maxMode: 'edit',
    projects: [],
    agents: [],
    publicKey: '',
    fingerprint: '',
    trusted: true,
    thisDevice: false,
    mcpAuto: [],
  });
  const space = (over: Partial<SpaceView> = {}): SpaceView => ({
    space: 'rs_1',
    hostDevice: 'd',
    hostName: 'm',
    originDevice: '',
    projectName: 'p',
    name: 'n',
    branch: 'b',
    status: 'idle',
    mode: 'edit',
    lastReply: null,
    question: null,
    startedHere: true,
    error: null,
    ...over,
  });

  it('is a menu item for Claude, before Archive', () => {
    const items = spaceMenuItems(space(), [host()], {
      agent: 'claude',
      status: 'idle',
    });
    expect(items.map((i) => i.id)).toEqual(['compact', 'archive']);
    expect(items[0]).toMatchObject({
      label: 'Compact now',
      destructive: false,
    });
  });
  it('is left out for other agents, a running space or no row', () => {
    const ids = (s: SpaceView, row: Parameters<typeof spaceMenuItems>[2]) =>
      spaceMenuItems(s, [host()], row).map((i) => i.id);
    expect(ids(space(), { agent: 'codex', status: 'idle' })).toEqual([
      'archive',
    ]);
    expect(
      ids(space({ status: 'running' }), { agent: 'claude', status: 'running' }),
    ).toEqual(['archive']);
    expect(ids(space(), undefined)).toEqual(['archive']);
    expect(
      canCompactSpace(space(), [], { agent: 'claude', status: 'idle' }),
    ).toBe(false);
  });
  it('runs through the compact action', async () => {
    const seen: string[] = [];
    const ok = await runSpaceMenuItem('compact', space(), {
      archive: () => Promise.resolve(false),
      compact: (s) => (seen.push(s.space), Promise.resolve(true)),
    });
    expect(ok).toBe(true);
    expect(seen).toEqual(['rs_1']);
  });
});
