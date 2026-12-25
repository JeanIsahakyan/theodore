/**
 * The design tokens that are not colors (colors: `./theme.ts`, mirrored for
 * `className` in `src/global.css`). One direction with the desktop app: exact,
 * quiet, editorial, a proofreader's desk. Chrome stays neutral; the pince-nez
 * logo and mono figures are the only signature.
 *
 * Spacing sits on a 4px grid, type on five sizes with two weights.
 */
import { Easing } from 'react-native-reanimated';

/** Margins, paddings and gaps: multiples of 4 (2 only to nudge). */
export const space = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

/** Controls 10, cards 14, sheets 20; an inner radius is the outer minus the padding. */
export const radius = { sm: 6, md: 10, lg: 14, sheet: 20 } as const;

/** Five sizes (16 stays for text fields, so browsers don't zoom them). */
export const fontSize = {
  caption: 11,
  small: 13,
  body: 15,
  title: 17,
  heading: 22,
} as const;

/** Hierarchy comes from size and color; 500 only for emphasis. */
export const weight = { regular: '400', medium: '500' } as const;

/** Mono figures: counts, times, diffs line up in one column. */
export const figures = { fontVariant: ['tabular-nums'] } as const;

/** One easing curve, three durations; no overshoot. */
export const motion = {
  fast: 120,
  base: 200,
  slow: 320,
  easing: Easing.bezier(0.22, 1, 0.36, 1),
} as const;
