/** The source badge of an automation-started space: the provider's icon,
 *  its title on hover, a click opens the link (https only). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { click, mount, type Mounted } from '../../test/dom';
import { SourceBadge, sourceHint, sourceHref } from './SourceBadge';

const opened = vi.hoisted(() => [] as string[]);
vi.mock('../../core/openExternal', () => ({
  openExternal: (url: string) => opened.push(url),
}));

const github = {
  kind: 'github' as const,
  url: 'https://github.com/acme/widgets/issues/12',
  title: 'acme/widgets#12: Fix login',
};

let m: Mounted | undefined;
afterEach(() => {
  m?.unmount();
  m = undefined;
  opened.length = 0;
});

describe('SourceBadge', () => {
  it('says where the space came from', () => {
    expect(sourceHint(github)).toBe('GitHub: acme/widgets#12: Fix login');
    expect(
      sourceHint({ ...github, kind: 'schedule', title: 'Weekly deps' }),
    ).toBe('Schedule: Weekly deps');
    expect(sourceHref(github)).toBe(github.url);
    expect(sourceHref({ ...github, url: 'javascript:alert(1)' })).toBeNull();
  });

  it('opens the source on click, and only that', async () => {
    const row = vi.fn();
    m = await mount(
      <div onClick={row}>
        <SourceBadge source={github} />
      </div>,
    );
    const button = m.host.querySelector(
      'button[aria-label="Started from GitHub: acme/widgets#12: Fix login"]',
    );
    expect(button?.getAttribute('data-kind')).toBe('github');
    await click(button);
    expect(opened).toEqual([github.url]);
    expect(row).not.toHaveBeenCalled();
  });

  it('shows every kind', async () => {
    for (const kind of ['github', 'linear', 'slack', 'schedule'] as const) {
      m = await mount(<SourceBadge source={{ ...github, kind }} />);
      expect(m.host.querySelector(`[data-kind="${kind}"] svg`)).not.toBeNull();
      m.unmount();
      m = undefined;
    }
  });
});
