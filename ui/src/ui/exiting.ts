/** Rows that leave a list slide out instead of vanishing: the row stays,
 *  flagged `exiting`, for `EXIT_MS` while its height collapses and it fades
 *  (`.nav[data-exiting]` in styles.css). Nothing lingers when the user asks
 *  for reduced motion. A row that comes back (a rolled-back archive) is
 *  simply a live row again. */
import { useEffect, useState } from 'react';

export const EXIT_MS = 200;

export function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

interface Leaving<T> {
  item: T;
  index: number;
}

export function useExiting<T extends { key: string }>(
  items: T[],
  /** Which leaving rows slide out; the rest just go. */
  slides: (key: string) => boolean,
  ms: number = EXIT_MS,
): (T & { exiting?: boolean })[] {
  // Compared by keys: the caller builds a new array every render.
  const sig = items.map((i) => i.key).join('\u0000');
  const [prev, setPrev] = useState({ sig, items });
  const [leaving, setLeaving] = useState<Map<string, Leaving<T>>>(new Map());
  if (prev.sig !== sig) {
    setPrev({ sig, items });
    const now = new Set(items.map((i) => i.key));
    const next = new Map([...leaving].filter(([k]) => !now.has(k)));
    if (!reducedMotion() && ms > 0)
      prev.items.forEach((item, index) => {
        if (!now.has(item.key) && !next.has(item.key) && slides(item.key))
          next.set(item.key, { item, index });
      });
    if (
      next.size !== leaving.size ||
      [...next.keys()].some((k) => !leaving.has(k))
    )
      setLeaving(next);
  }
  useEffect(() => {
    if (leaving.size === 0) return;
    const t = setTimeout(() => setLeaving(new Map()), ms);
    return () => clearTimeout(t);
  }, [leaving, ms]);

  const now = new Set(items.map((i) => i.key));
  const ghosts = [...leaving.values()]
    .filter((l) => !now.has(l.item.key))
    .sort((a, b) => a.index - b.index);
  if (ghosts.length === 0) return items;
  const out: (T & { exiting?: boolean })[] = [...items];
  for (const g of ghosts)
    out.splice(Math.min(g.index, out.length), 0, { ...g.item, exiting: true });
  return out;
}
