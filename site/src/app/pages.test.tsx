import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { App } from './App';
import type { PageData } from './data';
import { ROUTES } from './routes';

const data: PageData = { release: null, stars: null, year: 2026 };
const page = (path: string) =>
  renderToString(<App initialPath={path} data={data} />);

describe('the home page', () => {
  const html = page('/');
  it('has the headline, the download call and its own nav and footer', () => {
    expect(html).toContain('<h1');
    expect(html).toContain('desk.');
    expect(html).toContain('href="/download"');
    expect(html).toContain('aria-label="Footer"');
    // one nav, one footer: the site's own are left out of the home
    expect(html.match(/aria-label="Footer"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Main"/g)).toHaveLength(1);
  });
  it('links every page the footer promises', () => {
    for (const href of ['/releases', '/privacy', '/terms', '/download'])
      expect(html).toContain(`href="${href}"`);
  });
  it('offers Contact us on Pro and Team only, by mail', () => {
    const mails = html.match(/href="mailto:hello@theodore\.cloud[^"]*"/g) ?? [];
    expect(mails).toHaveLength(2);
    expect(mails.join()).toContain('Theodore%20Pro');
    expect(mails.join()).toContain('Theodore%20Team');
  });
  it('is not marked noindex', () => {
    expect(ROUTES.find((r) => r.path === '/')?.noindex).toBeUndefined();
  });
});

describe('the other pages keep the site nav and footer', () => {
  it.each([
    ['/download', 'Download'],
    ['/pricing', 'Pricing'],
    ['/privacy', 'Privacy'],
    ['/terms', 'Terms'],
    ['/releases', 'Changelog'],
    ['/s/abc123', 'space'],
  ])('%s renders inside the shell', (path, text) => {
    const html = page(path);
    expect(html).toContain(text);
    expect(html).toContain('aria-label="Theodore home"');
    expect(html).toContain('aria-label="Footer"');
    expect(html.match(/aria-label="Main"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Footer"/g)).toHaveLength(1);
  });
});
