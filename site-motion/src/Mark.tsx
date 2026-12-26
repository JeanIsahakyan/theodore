/**
 * The Theodore mark: the pince-nez. Same art as ui/src/ui/Logo.tsx (`LogoArt`)
 * and the app icon, in the production colours of ui/src/ui/logoColors.ts,
 * copied here so this app stands alone. `Tile` is the app icon; `Glasses` is
 * the pince-nez alone, big, for the hero.
 */
import { useId } from 'react';

const STRIPES = [220, 330, 440, 550, 660];
const LENSES = [352, 672];
const COLORS = { tile: '#3F86D6', blob: '#0C5BC0', shadow: '#03306B' };

export function Tile({
  size,
  className = '',
}: {
  size: number;
  className?: string;
}) {
  const id = `t${useId().replace(/[^\w-]/g, '')}`;
  return (
    <svg
      viewBox="100 100 824 824"
      width={size}
      height={size}
      aria-hidden
      className={`shrink-0 ${className}`}
    >
      <defs>
        <radialGradient id={`${id}-b`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor={COLORS.blob} stopOpacity="0.95" />
          <stop offset="1" stopColor={COLORS.blob} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}-g`} x1="0" y1="0" x2="0.3" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.72" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.14" />
        </linearGradient>
        <linearGradient id={`${id}-r`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0.25" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.7" />
        </linearGradient>
        <clipPath id={`${id}-t`}>
          <rect x="100" y="100" width="824" height="824" rx="185" />
        </clipPath>
        {LENSES.map((cx, i) => (
          <clipPath key={cx} id={`${id}-l${i}`}>
            <circle cx={cx} cy="500" r="150" />
          </clipPath>
        ))}
      </defs>
      <rect
        x="100"
        y="100"
        width="824"
        height="824"
        rx="185"
        fill={COLORS.tile}
      />
      <g clipPath={`url(#${id}-t)`}>
        <circle cx="300" cy="330" r="300" fill={`url(#${id}-b)`} />
        <circle cx="740" cy="380" r="320" fill={`url(#${id}-b)`} />
        <circle cx="520" cy="800" r="330" fill={`url(#${id}-b)`} />
      </g>
      <g fill={COLORS.shadow} fillOpacity="0.18" transform="translate(0 26)">
        {LENSES.map((cx) => (
          <circle key={cx} cx={cx} cy="500" r="150" />
        ))}
      </g>
      {LENSES.map((cx) => (
        <circle
          key={cx}
          cx={cx}
          cy="500"
          r="150"
          fill={`url(#${id}-g)`}
          fillOpacity="0.75"
        />
      ))}
      {LENSES.map((cx, i) => (
        <g
          key={cx}
          clipPath={`url(#${id}-l${i})`}
          stroke="#fff"
          strokeOpacity="0.45"
          strokeWidth="40"
        >
          {STRIPES.map((y) => (
            <path key={y} d={`M100 ${y} L 924 ${y}`} />
          ))}
        </g>
      ))}
      <g fill="none" stroke={`url(#${id}-r)`} strokeWidth="6">
        {LENSES.map((cx) => (
          <circle key={cx} cx={cx} cy="500" r="150" />
        ))}
      </g>
      <path
        d="M500 486 C 506 456, 518 456, 524 486"
        fill="none"
        stroke="#fff"
        strokeWidth="20"
        strokeLinecap="round"
      />
      <g fill="none" stroke="#fff" strokeWidth="12" strokeLinecap="round">
        <path d="M250 430 A 120 120 0 0 1 300 380" />
        <path d="M570 430 A 120 120 0 0 1 620 380" />
      </g>
      <rect
        x="100"
        y="100"
        width="824"
        height="824"
        rx="185"
        fill="none"
        stroke="#fff"
        strokeOpacity="0.6"
        strokeWidth="6"
      />
    </svg>
  );
}

/**
 * The pince-nez on its own: two lenses and the bridge, in glass over the page.
 * Layers move a little against each other with the pointer (`--mx`, `--my`),
 * and the stripes in the lenses drift.
 */
export function Glasses({ className = '' }: { className?: string }) {
  const id = `g${useId().replace(/[^\w-]/g, '')}`;
  return (
    <svg
      viewBox="150 280 724 440"
      className={className}
      role="img"
      aria-label="The Theodore pince-nez: two round lenses joined by a bridge"
    >
      <defs>
        <linearGradient id={`${id}-glass`} x1="0" y1="0" x2="0.3" y2="1">
          <stop offset="0" stopColor="#8dbbf0" stopOpacity="0.34" />
          <stop offset="1" stopColor="#3f86d6" stopOpacity="0.06" />
        </linearGradient>
        <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0.2" />
          <stop offset="1" stopColor="#8dbbf0" stopOpacity="0.8" />
        </linearGradient>
        {LENSES.map((cx, i) => (
          <clipPath key={cx} id={`${id}-l${i}`}>
            <circle cx={cx} cy="500" r="150" />
          </clipPath>
        ))}
      </defs>
      {LENSES.map((cx, i) => (
        <g
          key={cx}
          style={{
            transform: `translate3d(calc(var(--mx, 0) * ${i ? 14 : 10}px), calc(var(--my, 0) * ${i ? 10 : 14}px), 0)`,
          }}
        >
          <circle cx={cx} cy="500" r="150" fill={`url(#${id}-glass)`} />
          <g clipPath={`url(#${id}-l${i})`}>
            <g
              className="stripes"
              stroke="#fff"
              strokeOpacity="0.1"
              strokeWidth="40"
            >
              {[-110, 0, 110, 220, 330, 440, 550, 660].map((y) => (
                <path key={y} d={`M100 ${y} L 924 ${y}`} />
              ))}
            </g>
          </g>
          <circle
            cx={cx}
            cy="500"
            r="150"
            fill="none"
            stroke={`url(#${id}-rim)`}
            strokeWidth="5"
          />
        </g>
      ))}
      <g
        fill="none"
        stroke="#fff"
        strokeOpacity="0.9"
        strokeWidth="18"
        strokeLinecap="round"
        style={{ transform: 'translate3d(0, calc(var(--my, 0) * 6px), 0)' }}
      >
        <path d="M500 486 C 506 456, 518 456, 524 486" />
      </g>
      <g
        fill="none"
        stroke="#fff"
        strokeOpacity="0.8"
        strokeWidth="9"
        strokeLinecap="round"
      >
        <path d="M250 430 A 120 120 0 0 1 300 380" />
        <path d="M570 430 A 120 120 0 0 1 620 380" />
      </g>
    </svg>
  );
}
