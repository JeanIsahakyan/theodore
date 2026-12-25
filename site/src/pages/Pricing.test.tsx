import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { PLANS } from '@plans';
import { RouterProvider } from '../app/router';
import {
  checkoutFromSearch,
  bannerText,
  upgradeUrl,
} from '../pricing/checkout';
import {
  formatBytes,
  formatDays,
  formatHours,
  formatUsd,
} from '../pricing/format';
import { comparison, plans } from '../pricing/table';
import { Pricing } from './Pricing';

const html = renderToString(
  <RouterProvider initialPath="/pricing">
    <Pricing live />
  </RouterProvider>,
);

describe('Pricing page before launch', () => {
  const soon = renderToString(
    <RouterProvider initialPath="/pricing">
      <Pricing live={false} />
    </RouterProvider>,
  );
  it('says coming soon, with no price and no upgrade button', () => {
    expect(soon).toContain('Coming soon');
    for (const p of plans())
      expect(soon).not.toContain(formatUsd(p.priceCents));
    expect(soon).not.toContain('/upgrade');
  });
});

describe('Pricing page', () => {
  it('renders every plan of the catalog with its price', () => {
    for (const p of plans()) {
      expect(html).toContain(`>${p.name}<`);
      expect(html).toContain(formatUsd(p.priceCents));
    }
    expect(plans().map((p) => p.id)).toEqual(Object.keys(PLANS));
  });

  it('shows the catalog numbers in the table', () => {
    for (const p of plans()) {
      expect(html).toContain(formatHours(p.limits.cloudMinutesPerMonth));
      expect(html).toContain(formatBytes(p.limits.fileMaxBytes));
      expect(html).toContain(formatDays(p.limits.historyDays));
    }
  });

  it('has one cell per plan in every row', () => {
    for (const g of comparison())
      for (const r of g.rows) expect(r.cells).toHaveLength(plans().length);
  });

  it('links Free to the download and Pro / Team to the upgrade route', () => {
    expect(html).toContain('href="/download"');
    expect(html).toContain(
      'href="https://app.theodore.cloud/upgrade?plan=pro"',
    );
    expect(html).toContain(
      'href="https://app.theodore.cloud/upgrade?plan=team"',
    );
  });

  it('never mentions SSO or SCIM, and shows no banner on the server', () => {
    expect(html).not.toMatch(/SSO|SCIM/i);
    expect(html).not.toContain('Checkout cancelled');
  });
});

describe('checkout banner', () => {
  it('reads ?checkout and words it', () => {
    expect(checkoutFromSearch('?checkout=success')).toBe('success');
    expect(checkoutFromSearch('?checkout=cancel')).toBe('cancel');
    expect(checkoutFromSearch('?checkout=x')).toBeNull();
    expect(checkoutFromSearch('')).toBeNull();
    expect(bannerText('success', 'Pro')).toBe(
      "You're on Pro now — it may take a minute to show in the app",
    );
    expect(bannerText('cancel', 'Pro')).toBe('Checkout cancelled');
    expect(upgradeUrl('team')).toBe(
      'https://app.theodore.cloud/upgrade?plan=team',
    );
  });
});
