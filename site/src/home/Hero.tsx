import { useRef, useState } from 'react';
import { useScrollProgress, useEscape } from './hooks';
import { LogoArt } from '../shared/LogoArt';
import { GhostButton, PrimaryButton, Words } from './bits';
import { Link } from '../app/router';
import { DOCS } from '../content/links';

const LINKS: readonly (readonly [string, string])[] = [
  ['Spaces', '#spaces'],
  ['Review', '#review'],
  ['Phone', '#phone'],
  ['Plans', '#plans'],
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
          href="#top"
          className="flex items-center gap-2.5 rounded-full pr-2"
          aria-label="Theodore, top of the page"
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

/** The headline, the line under it, the calls to action: shared by the hero. */
export function HeroText() {
  return (
    <div className="relative z-10">
      <h1 className="max-w-[14ch] text-[clamp(2.7rem,6.4vw,5.9rem)] font-normal leading-[0.97] tracking-[-0.05em] text-balance">
        <Words
          text="Your agents keep"
          accent="working after you leave the desk."
        />
      </h1>
      <p
        className="rise mt-7 max-w-[34rem] text-[16px] leading-relaxed text-fg-60 md:text-[18px]"
        style={{ ['--i' as string]: 8 }}
      >
        Theodore runs Claude Code, Codex and Gemini CLI on your computer, each
        change in its own space. When an agent needs you, your phone follows
        along. Then you review the result by meaning.
      </p>
      <div
        className="rise mt-9 flex flex-col items-stretch gap-3 sm:flex-row sm:items-center"
        style={{ ['--i' as string]: 9 }}
      >
        <PrimaryButton href="/download">Download Theodore</PrimaryButton>
        <GhostButton href="#spaces">See how it works</GhostButton>
      </div>
      <p
        className="rise mt-5 text-[14px] text-fg-60"
        style={{ ['--i' as string]: 10 }}
      >
        For macOS and Linux. Local-first and keyboard-first.
      </p>
    </div>
  );
}

/** The app, tilted back, straightening as you scroll into it. */
export function Reel() {
  const root = useRef<HTMLElement>(null);
  useScrollProgress(root, { from: 1, to: 0.15 });
  return (
    <section
      ref={root}
      aria-label="Theodore, the desktop app"
      className="relative px-4 pb-24 pt-6 sm:px-8 md:pb-40 lg:px-16"
      style={{ ['--p' as string]: 1 }}
    >
      <div className="mx-auto max-w-[1240px] [perspective:1600px]">
        <div
          className="relative overflow-hidden rounded-[18px] md:rounded-[28px]"
          style={{
            transform:
              'rotateX(calc((1 - var(--p)) * 16deg)) scale(calc(0.9 + var(--p) * 0.1))',
            transformOrigin: '50% 100%',
            boxShadow:
              '0 0 0 1px rgb(255 255 255 / 0.12), 0 60px 120px -30px rgb(12 91 192 / 0.35), 0 30px 60px -20px rgb(0 0 0 / 0.8)',
            willChange: 'transform',
          }}
        >
          <img
            src="/shots/14-review-dark.webp"
            width={3040}
            height={1864}
            alt="Theodore's review screen in the dark theme: a pull request grouped into titled steps, with the diff beside them"
            className="block h-auto w-full"
            fetchPriority="high"
            decoding="async"
          />
        </div>
        <p className="label mt-6 text-center">
          A pull request, read as the steps it takes
        </p>
      </div>
    </section>
  );
}
