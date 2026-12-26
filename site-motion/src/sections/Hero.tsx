import { useRef, useState } from 'react';
import { usePointerDepth, useScrollProgress, useEscape } from '../hooks';
import { Glasses, Tile } from '../Mark';
import { GhostButton, PrimaryButton, Words } from '../ui';
import { RELEASES_LATEST } from '../links';

const LINKS = [
  ['Spaces', '#spaces'],
  ['Review', '#review'],
  ['Phone', '#phone'],
  ['Plans', '#plans'],
] as const;

export function Nav() {
  const [open, setOpen] = useState(false);
  useEscape(open, () => setOpen(false));
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 top-0 z-50 flex justify-center px-4 pt-4 md:pt-5"
      style={{ animation: 'fade-down 0.8s var(--ease-out) both' }}
    >
      <div
        className="glass relative flex w-full max-w-[860px] items-center justify-between rounded-full py-2 pl-3 pr-2"
        style={{ background: 'rgb(13 15 18 / 0.86)' }}
      >
        <a
          href="#top"
          className="flex items-center gap-2.5 rounded-full pr-2"
          aria-label="Theodore, top of the page"
        >
          <Tile size={32} className="rounded-[9px]" />
          <span className="text-[15px] font-medium tracking-[-0.02em]">
            Theodore
          </span>
        </a>
        <ul className="hidden items-center gap-1 md:flex">
          {LINKS.map(([label, href]) => (
            <li key={href}>
              <a
                href={href}
                className="rounded-full px-4 py-2 text-[14px] text-fg-80 transition-colors hover:bg-white/10 hover:text-white"
              >
                {label}
              </a>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-1">
          <a
            href={RELEASES_LATEST}
            className="inline-flex min-h-11 items-center rounded-full bg-[#f2f3f5] px-5 text-[14px] font-medium text-[#07080a] transition-transform active:scale-[0.97]"
          >
            Download
          </a>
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
                <a
                  href={href}
                  onClick={() => setOpen(false)}
                  className="flex min-h-12 items-center rounded-2xl px-4 text-[16px] hover:bg-white/10"
                >
                  {label}
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </nav>
  );
}

export function Hero() {
  const root = useRef<HTMLElement>(null);
  usePointerDepth(root);
  return (
    <header
      id="top"
      ref={root}
      className="relative flex min-h-[100svh] flex-col justify-end overflow-x-clip px-5 pb-14 pt-28 sm:px-8 md:pb-20 lg:px-16"
    >
      {/* the signature: the pince-nez, big, behind the headline */}
      <div
        aria-hidden={false}
        className="pointer-events-none absolute inset-x-0 top-[9svh] flex justify-center md:top-[7svh] md:justify-end md:-mr-[5vw]"
        style={{ animation: 'blur-rise 1.8s var(--ease-out) 0.2s both' }}
      >
        <Glasses className="w-[118vw] max-w-none md:w-[52vw] md:max-w-[860px]" />
      </div>
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2"
        style={{
          background: 'linear-gradient(to top, #07080a 8%, transparent)',
        }}
        aria-hidden
      />
      <div className="relative z-10 mx-auto w-full max-w-[1320px]">
        <p
          className="label rise mb-6 flex items-center gap-3"
          style={{ ['--i' as string]: 0 }}
        >
          <span
            className="inline-block size-1.5 rounded-full bg-brand-ink"
            aria-hidden
          />
          macOS · Linux · local-first · keyboard-first
        </p>
        <h1 className="max-w-[16ch] text-[clamp(2.7rem,7.4vw,6.8rem)] font-normal leading-[0.96] tracking-[-0.05em] text-balance md:max-w-[13ch]">
          <Words
            text="Your agents keep"
            accent="working after you leave the desk."
            start={1}
          />
        </h1>
        <p
          className="rise mt-7 max-w-[34rem] text-[16px] leading-relaxed text-fg-60 md:text-[18px]"
          style={{ ['--i' as string]: 9 }}
        >
          Theodore runs Claude Code, Codex and Gemini CLI on your computer, each
          change in its own space. When an agent needs you, your phone follows
          along. Then you review the result by meaning.
        </p>
        <div
          className="rise mt-9 flex flex-col items-stretch gap-3 sm:flex-row sm:items-center"
          style={{ ['--i' as string]: 10 }}
        >
          <PrimaryButton href={RELEASES_LATEST}>
            Download Theodore
          </PrimaryButton>
          <GhostButton href="#spaces">See how it works</GhostButton>
        </div>
      </div>
    </header>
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
