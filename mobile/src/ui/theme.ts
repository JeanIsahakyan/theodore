/**
 * Colors for light and dark, following the Theme setting (Light, Dark or
 * System; `./themeSetting.ts`).
 */
import { Platform } from 'react-native';
import { useUniwind } from 'uniwind';
import type { Tone } from './logic';
import { platformPalette } from './materialPalette';

export interface Palette {
  background: string;
  surface: string;
  surfaceMuted: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  onAccent: string;
  success: string;
  warning: string;
  danger: string;
}

export const light: Palette = {
  // Paper: a barely warm neutral ramp, so the content carries the color.
  background: '#F6F5F2',
  surface: '#FFFFFF',
  surfaceMuted: '#ECEBE7',
  border: '#DCDAD4',
  text: '#1A1917',
  muted: '#6B6862',
  // The logo's blue (assets/src), dark enough for white text (4.7:1).
  accent: '#2F74C8',
  onAccent: '#FFFFFF',
  success: '#2A7F57',
  warning: '#A66A10',
  danger: '#C23A30',
};

export const dark: Palette = {
  background: '#121211',
  surface: '#1B1B1A',
  surfaceMuted: '#272725',
  border: '#34332F',
  text: '#ECEAE5',
  muted: '#9A978F',
  accent: '#6AA7EC',
  onAccent: '#0B0B0F',
  success: '#5BBE92',
  warning: '#E3B25A',
  danger: '#F1786E',
};

/**
 * The scheme the app draws in: the Theme setting, or the system's under
 * System. Uniwind holds it (`Uniwind.setTheme`), so `className` tokens,
 * `usePalette()` and the native Hosts agree, on web too (where React
 * Native's `useColorScheme()` only reads the browser's).
 */
export function useScheme(): 'light' | 'dark' {
  return useUniwind().theme === 'dark' ? 'dark' : 'light';
}

/**
 * The palette for the scheme. On Android 12+ its roles come from Material
 * You (`materialPalette.android.ts`); elsewhere they are the above.
 */
export function usePalette(): Palette {
  const scheme = useScheme();
  return platformPalette(scheme === 'dark' ? dark : light, scheme);
}

/** The color a tone draws in. */
export function toneColor(p: Palette, tone: Tone): string {
  switch (tone) {
    case 'accent':
      return p.accent;
    case 'success':
      return p.success;
    case 'warning':
      return p.warning;
    case 'danger':
      return p.danger;
    default:
      return p.muted;
  }
}

export const mono = {
  fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
} as const;
