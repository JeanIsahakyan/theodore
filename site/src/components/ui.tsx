/**
 * The site's small building blocks: link buttons that give on press, a
 * section with its heading, a feature row with its mock, a page container,
 * prose.
 */
import type { ReactNode } from 'react';
import { Link } from '../app/router';

export function Container({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`mx-auto w-full max-w-[1320px] px-5 sm:px-8 lg:px-16 ${className}`}
    >
      {children}
    </div>
  );
}

export type ButtonTone = 'primary' | 'secondary' | 'ghost';

/** The home's buttons: pills; primary is solid and inverse, the others glass. */
const TONES: Record<ButtonTone, string> = {
  primary: 'bg-[#f2f3f5] text-[#07080a] hover:bg-white',
  secondary: 'glass text-foreground hover:bg-white/12',
  ghost:
    'text-foreground bg-transparent shadow-[inset_0_0_0_1px_rgb(255_255_255/0.16)] hover:bg-white/8',
};

/** A link that looks like the home's buttons and gives under the finger. */
export function ButtonLink({
  href,
  tone = 'secondary',
  size = 'md',
  icon,
  children,
  className = '',
}: {
  href: string;
  tone?: ButtonTone;
  size?: 'sm' | 'md' | 'lg';
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const h =
    size === 'lg'
      ? 'min-h-12 px-7 text-[15px]'
      : size === 'sm'
        ? 'min-h-9 px-4 text-sm'
        : 'min-h-11 px-5 text-[15px]';
  return (
    <Link
      href={href}
      className={`press inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full font-medium tracking-[-0.01em] transition-colors ${h} ${TONES[tone]} ${className}`}
    >
      {icon}
      {children}
    </Link>
  );
}

/** A text link with an underline that darkens on hover. */
export function TextLink({
  href,
  children,
  className = '',
}: {
  href: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Link
      href={href}
      className={`rounded underline decoration-white/30 underline-offset-[3px] hover:decoration-white ${className}`}
    >
      {children}
    </Link>
  );
}

/**
 * The head of every inner page: a mono eyebrow, the title in the home's
 * display type (the last words in the serif accent), a line under it.
 */
export function PageHead({
  eyebrow,
  title,
  accent,
  children,
  className = '',
}: {
  eyebrow?: string;
  title: string;
  /** Set in the serif italic after the title. */
  accent?: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <header className={`max-w-[56rem] ${className}`}>
      {eyebrow && (
        <p className="label rise" style={{ ['--i' as string]: 0 }}>
          {eyebrow}
        </p>
      )}
      <h1
        className="rise mt-5 text-[clamp(2.4rem,6.2vw,5rem)] font-normal leading-[0.98] tracking-[-0.045em] text-balance"
        style={{ ['--i' as string]: 1 }}
      >
        {title}
        {accent && (
          <>
            {' '}
            <span className="accent">{accent}</span>
          </>
        )}
      </h1>
      {children && (
        <div
          className="rise mt-6 max-w-[40rem] text-[17px] leading-relaxed text-fg-60 md:text-[19px]"
          style={{ ['--i' as string]: 3 }}
        >
          {children}
        </div>
      )}
    </header>
  );
}

/**
 * Long-form pages (privacy, terms): a calm column of about 68 characters,
 * clear headings, no effects.
 */
export function Prose({ children }: { children: ReactNode }) {
  return (
    <div className="prose-wrap mt-14 max-w-[68ch] text-[17px] leading-[1.7] text-fg-80 [&_a]:text-brand-ink [&_a]:underline [&_a]:decoration-brand-ink/40 [&_a]:underline-offset-[3px] hover:[&_a]:decoration-brand-ink [&_h2]:mt-14 [&_h2]:border-t [&_h2]:border-line [&_h2]:pt-8 [&_h2]:text-[26px] [&_h2]:font-normal [&_h2]:leading-tight [&_h2]:tracking-[-0.03em] [&_h2]:text-foreground [&_h3]:mt-8 [&_h3]:text-[18px] [&_h3]:font-medium [&_h3]:text-foreground [&_li]:my-2 [&_p]:my-4 [&_strong]:font-medium [&_strong]:text-foreground [&_table]:my-6 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[15px] [&_td]:border-t [&_td]:border-line [&_td]:px-2 [&_td]:py-2.5 [&_td]:align-top [&_th]:px-2 [&_th]:py-2 [&_th]:text-start [&_th]:font-medium [&_th]:text-foreground [&_ul]:list-disc [&_ul]:ps-6 [&_ul]:marker:text-fg-40">
      {children}
    </div>
  );
}
