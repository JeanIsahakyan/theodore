import { Link } from '../app/router';
import { CLOUD_LICENSE, GITHUB, LICENSE } from '../content/links';
import { PRICING_LIVE } from '../pricing/live';
import { LogoArt } from '../shared/LogoArt';

/** The footer of every page. */
export function Footer({ year }: { year: number }) {
  const links = [
    { href: '/download', label: 'Download' },
    ...(PRICING_LIVE ? [{ href: '/pricing', label: 'Pricing' }] : []),
    { href: '/releases', label: 'Changelog' },
    { href: GITHUB, label: 'GitHub' },
    { href: LICENSE, label: 'MIT License' },
    { href: CLOUD_LICENSE, label: 'Cloud license (FSL)' },
    { href: '/privacy', label: 'Privacy' },
    { href: '/terms', label: 'Terms' },
  ];
  return (
    <footer className="relative z-10 border-t border-line bg-[#07080a] px-5 pt-10 sm:px-8 lg:px-16 [padding-bottom:calc(2.5rem+env(safe-area-inset-bottom))]">
      <div className="mx-auto flex max-w-[1320px] flex-col gap-6 md:flex-row md:items-center md:justify-between">
        <span className="inline-flex items-center gap-2 text-[14px] text-fg-60">
          <LogoArt size={18} />© {year} Theodore
        </span>
        <nav aria-label="Footer">
          <ul className="flex flex-wrap gap-x-6 gap-y-1 text-[14px]">
            {links.map((l) => (
              <li key={l.href}>
                <Link
                  href={l.href}
                  className="inline-flex min-h-11 items-center text-fg-80 hover:text-white"
                >
                  {l.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </footer>
  );
}
