import type { ReactNode } from 'react';
import { Link } from '../app/router';

export function Arrow({ className = '' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 8h10M9 4l4 4-4 4" />
    </svg>
  );
}

export function PrimaryButton({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className="btn btn-primary">
      {children}
      <span className="chip">
        <Arrow />
      </span>
    </Link>
  );
}

export function GhostButton({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className="btn btn-ghost glass">
      {children}
    </Link>
  );
}

/** A section's mono eyebrow: `[ 02 ] Spaces`. */
export function Eyebrow({ n, children }: { n: string; children: ReactNode }) {
  return (
    <p className="label flex items-center gap-3">
      <span className="text-brand-ink">{n}</span>
      <span aria-hidden className="h-px w-8 bg-line" />
      {children}
    </p>
  );
}

/** A heading's words, each rising in on load, in order; `accent` words in the serif. */
export function Words({
  text,
  accent,
  start = 0,
}: {
  text: string;
  accent?: string;
  start?: number;
}) {
  const words = text.split(' ');
  const acc = accent ? accent.split(' ') : [];
  return (
    <>
      {words.map((w, i) => (
        <span key={`${w}${i}`}>
          <span
            className="rise inline-block"
            style={{ ['--i' as string]: start + i }}
          >
            {w}
          </span>{' '}
        </span>
      ))}
      {acc.map((w, i) => (
        <span key={`a${w}${i}`}>
          <span
            className="rise accent inline-block"
            style={{ ['--i' as string]: start + words.length + i }}
          >
            {w}
          </span>
          {i < acc.length - 1 ? ' ' : ''}
        </span>
      ))}
    </>
  );
}
