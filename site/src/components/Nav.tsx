import { useState } from 'react';
import { Link } from '../app/router';
import { DOCS } from '../content/links';
import { useEscape } from '../home/hooks';
import { PRICING_LIVE } from '../pricing/live';
import { LogoArt } from '../shared/LogoArt';

/** The same on every page: the home's sections are `/#id`, so they work from anywhere. */
const LINKS: readonly (readonly [string, string])[] = [
  ['Spaces', '/#spaces'],
  ['Review', '/#review'],
  ['Phone', '/#phone'],
  ['Plans', PRICING_LIVE ? '/pricing' : '/#plans'],
  ['Changelog', '/releases'],
  ['Docs', DOCS],
];

export function Nav() {
  const [open, setOpen] = useState(false);
  useEscape(open, () => setOpen(false));
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 top-0 z-50 flex justify-center px-4 pt-4 md:pt-5"
      style={{}}
    >
      <div
        className="glass relative flex w-full max-w-[860px] items-center justify-between rounded-full py-2 pl-3 pr-2"
        style={{ background: 'rgb(13 15 18 / 0.86)' }}
      >
        <Link
          href="/"
          className="flex items-center gap-2.5 rounded-full pr-2"
          aria-label="Theodore home"
        >
          <LogoArt size={32} className="rounded-[9px]" />
          <span className="text-[15px] font-medium tracking-[-0.02em]">
            Theodore
          </span>
        </Link>
        <ul className="hidden items-center gap-1 md:flex">
          {LINKS.map(([label, href]) => (
            <li key={href}>
              <Link
                href={href}
                className="rounded-full px-4 py-2 text-[14px] text-fg-80 transition-colors hover:bg-white/10 hover:text-white"
              >
                {label}
              </Link>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-1">
          <Link
            href="/download"
            className="inline-flex min-h-11 items-center rounded-full bg-[#f2f3f5] px-5 text-[14px] font-medium text-[#07080a] transition-transform active:scale-[0.97]"
          >
            Download
          </Link>
          <button
            type="button"
            className="grid size-11 place-items-center rounded-full md:hidden"
            aria-expanded={open}
            aria-controls="mobile-menu"
            aria-label={open ? 'Close menu' : 'Open menu'}
            onClick={() => setOpen((o) => !o)}
          >
            <svg
              viewBox="0 0 20 20"
              width="20"
              height="20"
              aria-hidden
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
            >
              {open ? (
                <path d="M5 5l10 10M15 5L5 15" />
              ) : (
                <path d="M3 7h14M3 13h14" />
              )}
            </svg>
          </button>
        </div>
        {open && (
          <ul
            id="mobile-menu"
            className="glass absolute inset-x-0 top-[calc(100%+8px)] rounded-3xl p-2 md:hidden"
            style={{ background: 'rgb(14 16 20 / 0.92)' }}
          >
            {LINKS.map(([label, href]) => (
              <li key={href}>
                <Link
                  href={href}
                  onClick={() => setOpen(false)}
                  className="flex min-h-12 items-center rounded-2xl px-4 text-[16px] hover:bg-white/10"
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </nav>
  );
}
