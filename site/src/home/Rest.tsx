import { useRef } from 'react';
import { useScrollProgress } from './hooks';
import { LogoArt } from '../shared/LogoArt';
import { Eyebrow, PrimaryButton } from './bits';
import { Link } from '../app/router';
import {
  CLOUD_LICENSE,
  CONTACT_EMAIL,
  GITHUB,
  LICENSE,
  WEB_APP,
} from '../content/links';
import { PRICING_LIVE } from '../pricing/live';

/** What the window holds besides the three chapters (README "What works today"). */
const MORE = [
  [
    'Agents in the loop',
    'Ask about any line, group or the whole PR. Run review skills for bugs, security and tests. A finding becomes a comment, a task or a fix.',
  ],
  [
    'One inbox',
    'Review requests, assignments and mentions, with snooze until a push or until the checks go green.',
  ],
  [
    'After a push, only what changed',
    'Revisions keep their place. The interdiff flags only new or changed hunks.',
  ],
  [
    'Keyboard-first, local-first',
    '⌘K finds every action and PR. State lives on your disk; writes queue and go out when you are back online.',
  ],
  [
    'Code intelligence',
    '⌘-click an identifier for its definitions and references across the worktree. Agents get the same symbol tools instead of grep.',
  ],
  [
    'Spaces across your computers',
    'Start a space on your Linux box from your Mac. An agent can hand part of the work to another machine and wait for it.',
  ],
  [
    'Claude via cloud',
    'Add Theodore as an MCP server in Claude Code or claude.ai. Every edit or command waits for your Allow unless you turn on auto mode.',
  ],
  [
    'Your agents, your machine',
    'Claude Code, Codex and Gemini CLI run on your computer, signed in to your own accounts. Theodore has no review server.',
  ],
] as const;

export function More() {
  return (
    <section id="more" className="px-5 py-28 sm:px-8 md:py-40 lg:px-16">
      <div className="mx-auto max-w-[1320px]">
        <div data-reveal>
          <Eyebrow n="04">The rest of the window</Eyebrow>
          <h2 className="mt-6 max-w-[16ch] text-[clamp(2rem,5vw,4.4rem)] font-normal leading-[1] tracking-[-0.045em] text-balance">
            Everything between the first message{' '}
            <span className="accent">and the merge.</span>
          </h2>
        </div>
        <ol className="mt-14 grid grid-cols-1 border-t border-line md:mt-20 md:grid-cols-2 md:gap-x-16">
          {MORE.map(([t, d], i) => (
            <li
              key={t}
              data-reveal
              style={{ ['--d' as string]: `${(i % 2) * 0.1}s` }}
              className="grid grid-cols-[2.5rem_1fr] gap-x-2 border-b border-line py-7 md:py-9"
            >
              <span className="label pt-1 text-brand-ink">
                {String(i + 1).padStart(2, '0')}
              </span>
              <div>
                <h3 className="text-[19px] font-medium tracking-[-0.02em]">
                  {t}
                </h3>
                <p className="mt-2 max-w-[34rem] text-[15px] leading-relaxed text-fg-60">
                  {d}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

/** Free, Pro, Team: what each adds, never a number (prices and limits live in docs/plans.md and /pricing). */
const PLANS = [
  {
    name: 'Free',
    line: 'Everything local.',
    items: [
      'Desktop spaces and PR review',
      'Your own Claude, Codex and Gemini subscriptions',
      'The phone, the web app and MCP',
      'A few cloud hours to try cloud spaces',
    ],
  },
  {
    name: 'Pro',
    line: 'More cloud, and automation.',
    items: [
      'More cloud hours and parallel cloud spaces',
      'Automation: GitHub @theodore, Linear, Slack, schedules',
      'More devices and longer space history',
    ],
  },
  {
    name: 'Team',
    line: 'For an organization.',
    items: [
      'Everything in Pro, with cloud hours and spaces pooled per seat',
      'Roles, a shared inbox, shared skills and config',
      'Policies and a 30-day agent audit log',
      'Larger cloud machines',
    ],
  },
] as const;

export function Plans() {
  return (
    <section id="plans" className="px-5 pb-28 sm:px-8 md:pb-40 lg:px-16">
      <div className="mx-auto max-w-[1320px]">
        <div data-reveal>
          <Eyebrow n="05">Plans</Eyebrow>
          <h2 className="mt-6 max-w-[18ch] text-[clamp(2rem,5vw,4.4rem)] font-normal leading-[1] tracking-[-0.045em] text-balance">
            Free on your own machine.{' '}
            <span className="accent">Paid for cloud and teams.</span>
          </h2>
        </div>
        <div className="mt-14 grid grid-cols-1 gap-4 md:mt-20 lg:grid-cols-3">
          {PLANS.map((p, i) => (
            <article
              key={p.name}
              data-reveal
              style={{ ['--d' as string]: `${i * 0.1}s` }}
              className="glass flex flex-col rounded-[28px] p-7 md:p-9"
            >
              <h3 className="text-[28px] font-normal tracking-[-0.04em]">
                {p.name}
              </h3>
              <p className="accent mt-1 text-[22px]">{p.line}</p>
              <ul className="mt-8 space-y-3.5">
                {p.items.map((t) => (
                  <li
                    key={t}
                    className="flex gap-3 text-[15px] leading-snug text-fg-80"
                  >
                    <svg
                      viewBox="0 0 16 16"
                      width="16"
                      height="16"
                      aria-hidden
                      className="mt-[3px] shrink-0 text-brand-ink"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M3 8.5l3 3 7-7" />
                    </svg>
                    {t}
                  </li>
                ))}
              </ul>
              {p.name !== 'Free' && (
                <div className="mt-auto flex flex-wrap items-center gap-x-5 gap-y-2 pt-9">
                  <a
                    href={`mailto:${CONTACT_EMAIL}?subject=Theodore%20${p.name}`}
                    className="btn btn-ghost glass"
                  >
                    Contact us
                  </a>
                  {PRICING_LIVE && (
                    <Link
                      href="/pricing"
                      className="inline-flex min-h-11 items-center text-[15px] text-fg-80 underline decoration-white/30 underline-offset-4 hover:text-white hover:decoration-white"
                    >
                      See pricing
                    </Link>
                  )}
                </div>
              )}
            </article>
          ))}
        </div>
        {PRICING_LIVE && (
          <p className="mt-8 text-[15px] text-fg-60" data-reveal>
            Exact prices and limits are on the{' '}
            <Link
              href="/pricing"
              className="text-fg underline decoration-white/30 underline-offset-4 hover:decoration-white"
            >
              pricing page
            </Link>
            .
          </p>
        )}
      </div>
    </section>
  );
}

/** The close: the wordmark as architecture, one CTA. */
export function Close() {
  const root = useRef<HTMLElement>(null);
  useScrollProgress(root, { from: 1, to: 0.2 });
  return (
    <section
      ref={root}
      id="download"
      className="relative overflow-hidden px-5 pt-28 sm:px-8 md:pt-44 lg:px-16"
      style={{ ['--p' as string]: 1 }}
    >
      <div
        className="relative z-10 mx-auto flex max-w-[1320px] flex-col items-start gap-8"
        data-reveal
      >
        <LogoArt size={72} className="rounded-[20px]" />
        <h2 className="max-w-[14ch] text-[clamp(2.4rem,7vw,6.4rem)] font-normal leading-[0.96] tracking-[-0.05em] text-balance">
          Let the agents work.{' '}
          <span className="accent">You decide what ships.</span>
        </h2>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <PrimaryButton href="/download">Download Theodore</PrimaryButton>
          <Link href={WEB_APP} className="btn btn-ghost glass">
            Open the web app
          </Link>
        </div>
        <p className="text-[14px] text-fg-60">
          macOS (Apple Silicon) and Linux (x86_64, aarch64). It updates itself.
        </p>
      </div>
      <div
        aria-hidden
        className="pointer-events-none relative z-0 -mb-[0.16em] mt-16 select-none text-center text-[21.5vw] font-semibold leading-[0.8] tracking-[-0.07em] md:mt-24"
        style={{
          transform: 'translate3d(0, calc((1 - var(--p)) * 12%), 0)',
          background:
            'linear-gradient(to bottom, rgb(242 243 245 / 0.2), rgb(242 243 245 / 0.02) 82%)',
          WebkitBackgroundClip: 'text',
          backgroundClip: 'text',
          color: 'transparent',
        }}
      >
        Theodore
      </div>
    </section>
  );
}

/** The same links as the site's footer (components/Footer.tsx), in this page's dark. */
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
