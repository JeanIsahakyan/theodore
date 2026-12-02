import { describe, expect, it } from 'vitest';
import { cleanSpace } from '../src/fleet/mirror';
import { httpsUrl, prChipUrl, sourceBadge, sourceOf } from '../src/ui/source';

const base = { id: 'abc123def456', name: 'n', created_at: 1, updated_at: 2 };

describe('cleanSpace source / pr_url', () => {
  it('an older host: neither field ─▶ null', () => {
    const s = cleanSpace(base, base.id);
    expect(s?.source).toBeNull();
    expect(s?.pr_url).toBeNull();
  });

  it('keeps a known source and an https pr_url', () => {
    const s = cleanSpace(
      {
        ...base,
        source: {
          kind: 'github',
          url: 'https://github.com/acme/app/issues/12',
          title: 'acme/app#12: Fix login',
        },
        pr_url: 'https://github.com/acme/app/pull/13',
      },
      base.id,
    );
    expect(s?.source).toEqual({
      kind: 'github',
      url: 'https://github.com/acme/app/issues/12',
      title: 'acme/app#12: Fix login',
    });
    expect(s?.pr_url).toBe('https://github.com/acme/app/pull/13');
  });

  it('drops garbage: non-object source, non-https pr_url', () => {
    const s = cleanSpace(
      { ...base, source: 'github', pr_url: 'javascript:alert(1)' },
      base.id,
    );
    expect(s?.source).toBeNull();
    expect(s?.pr_url).toBeNull();
  });
});

describe('sourceOf', () => {
  it('missing fields: no kind ─▶ null; no title ─▶ empty title', () => {
    expect(sourceOf(undefined)).toBeNull();
    expect(sourceOf({ url: 'https://x.io', title: 't' })).toBeNull();
    expect(sourceOf({ kind: 'slack' })).toEqual({
      kind: 'slack',
      url: '',
      title: '',
    });
  });

  it('a non-https url is blanked, not kept', () => {
    for (const url of ['http://x.io', 'javascript:alert(1)', 'x.io', 42]) {
      expect(sourceOf({ kind: 'linear', url, title: 't' })?.url).toBe('');
    }
  });

  it('cuts a long title', () => {
    expect(
      sourceOf({ kind: 'slack', url: '', title: 'x'.repeat(999) })?.title,
    ).toHaveLength(200);
  });
});

describe('httpsUrl', () => {
  it('accepts https only', () => {
    expect(httpsUrl('https://linear.app/a/issue/B-1')).toBe(
      'https://linear.app/a/issue/B-1',
    );
    expect(httpsUrl('http://linear.app')).toBeNull();
    expect(httpsUrl('file:///etc/passwd')).toBeNull();
    expect(httpsUrl(null)).toBeNull();
  });
});

describe('sourceBadge', () => {
  const src = (kind: string, url = 'https://x.io/a', title = 'T') => ({
    kind,
    url,
    title,
  });

  it('labels each known kind', () => {
    const labels = ['github', 'linear', 'slack', 'schedule'].map(
      (k) => sourceBadge(src(k))?.label,
    );
    expect(labels).toEqual(['GitHub', 'Linear', 'Slack', 'Scheduled']);
  });

  it('an unknown kind is a generic Automation badge', () => {
    expect(sourceBadge(src('jira'))?.label).toBe('Automation');
  });

  it('accessibility label names the origin and its title', () => {
    expect(
      sourceBadge(src('github', 'https://x.io', 'owner/repo#12: Fix it'))?.a11y,
    ).toBe('Started from GitHub: owner/repo#12: Fix it');
    expect(sourceBadge(src('schedule', '', ''))?.a11y).toBe(
      'Started from Scheduled',
    );
  });

  it('only an https url is tappable; none for no source', () => {
    expect(sourceBadge(src('slack', 'http://x.io'))?.url).toBeNull();
    expect(sourceBadge(src('slack'))?.url).toBe('https://x.io/a');
    expect(sourceBadge(null)).toBeNull();
  });
});

describe('prChipUrl', () => {
  it('the https pr_url, else none', () => {
    expect(prChipUrl({ pr_url: 'https://github.com/a/b/pull/1' })).toBe(
      'https://github.com/a/b/pull/1',
    );
    expect(prChipUrl({ pr_url: 'ftp://x' })).toBeNull();
    expect(prChipUrl({})).toBeNull();
    expect(prChipUrl(null)).toBeNull();
  });
});
