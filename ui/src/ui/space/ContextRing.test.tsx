import { afterEach, describe, expect, it } from 'vitest';
import { click, mount, type Mounted } from '../../test/dom';
import { ContextMeter } from './ContextRing';
import { CompactedDivider } from '../ChatTurn';
import { noticeText } from '../agentLimit';

let m: Mounted | null = null;
afterEach(() => m?.unmount());

describe('ContextMeter', async () => {
  it('shows percent, level and tooltip', async () => {
    m = await mount(
      <ContextMeter context={{ used: 158_000, window: 200_000, at: 0 }} />,
    );
    const el = m.host.querySelector('[role="meter"]')!;
    expect(el.getAttribute('aria-label')).toBe(
      'Context: 158k / 200k tokens (79%)',
    );
    expect(el.getAttribute('data-level')).toBe('warn');
    expect(el.getAttribute('title')).toContain('The agent will compact soon');
    expect(el.textContent).toContain('79%');
  });
  it('is hidden without context', async () => {
    m = await mount(<ContextMeter context={null} />);
    expect(m.host.querySelector('[role="meter"]')).toBeNull();
  });
});

describe('noticeText compacted', async () => {
  const n = (trigger: string | null) =>
    noticeText(
      { kind: 'compacted', trigger, pre_tokens: null, summary: null },
      0,
    );
  it('matches the core', () => {
    expect(n('auto')).toBe(
      'Context compacted — earlier messages summarized for the agent',
    );
    expect(n('manual')).toBe(n('auto'));
    expect(n(null)).toBe(n('auto'));
    const fresh =
      'New agent session — seeded with a summary of the earlier messages';
    expect(n('fresh')).toBe(fresh);
    expect(n('handoff')).toBe(fresh);
  });
});

describe('CompactedDivider', async () => {
  it('without a summary: label and size, nothing to open', async () => {
    m = await mount(
      <CompactedDivider
        id="n1"
        now={0}
        notice={{
          kind: 'compacted',
          trigger: 'auto',
          pre_tokens: 159_000,
          summary: null,
        }}
      />,
    );
    expect(m.host.textContent).toContain('Context compacted');
    expect(m.host.textContent).toContain('was 159k tokens');
    expect(m.host.querySelector('button')).toBeNull();
  });
  it('with a summary: opens on click', async () => {
    m = await mount(
      <CompactedDivider
        id="n1"
        now={0}
        notice={{
          kind: 'compacted',
          trigger: 'manual',
          pre_tokens: null,
          summary: 'We fixed the bug.',
        }}
      />,
    );
    expect(m.host.textContent).not.toContain('We fixed the bug.');
    await click(m.host.querySelector('button')!);
    expect(m.host.textContent).toContain('We fixed the bug.');
  });
});
