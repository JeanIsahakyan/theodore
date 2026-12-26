import { useEffect, type RefObject } from 'react';

export const reducedMotion = () =>
  typeof matchMedia === 'function' &&
  matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Writes a 0..1 scroll progress for `ref`'s element to its `--p` CSS variable,
 * straight from a passive scroll listener on a rAF: no React re-render.
 * `from` and `to` are the section's top edge in viewport heights where the
 * progress is 0 and 1 (default: starts when the top enters at the bottom,
 * ends when it reaches the top). Reduced motion: the final value, once.
 */
export function useScrollProgress<T extends HTMLElement>(
  ref: RefObject<T | null>,
  { from = 1, to = 0, pin = false } = {},
) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reducedMotion()) {
      el.style.setProperty('--p', '1');
      return;
    }
    let raf = 0;
    const update = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight;
      let p: number;
      if (pin) {
        // A tall runway: 0 when its top reaches the top, 1 when its bottom
        // reaches the bottom of the viewport.
        p = -r.top / Math.max(1, r.height - vh);
      } else {
        const a = from * vh;
        const b = to * vh;
        p = (a - r.top) / (a - b);
      }
      el.style.setProperty('--p', Math.min(1, Math.max(0, p)).toFixed(4));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref, from, to, pin]);
}

/** Adds `.is-in` to every `[data-reveal]` under the document once, as it scrolls in. */
/** `key` (the route) re-runs it when the page changes. */
export function useRevealAll(key?: string) {
  useEffect(() => {
    const els = document.querySelectorAll<HTMLElement>('[data-reveal]');
    if (reducedMotion() || typeof IntersectionObserver === 'undefined') {
      els.forEach((e) => e.classList.add('is-in'));
      return;
    }
    const io = new IntersectionObserver(
      (entries) =>
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('is-in');
            io.unobserve(e.target);
          }
        }),
      { threshold: 0.12, rootMargin: '0px 0px -8% 0px' },
    );
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [key]);
}

/** A pointer position in -1..1 for fine pointers only, written to `--mx` / `--my`. */
export function usePointerDepth<T extends HTMLElement>(
  ref: RefObject<T | null>,
) {
  useEffect(() => {
    const el = ref.current;
    if (!el || reducedMotion()) return;
    if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    let tx = 0,
      ty = 0,
      x = 0,
      y = 0,
      raf = 0;
    const tick = () => {
      x += (tx - x) * 0.1;
      y += (ty - y) * 0.1;
      el.style.setProperty('--mx', x.toFixed(4));
      el.style.setProperty('--my', y.toFixed(4));
      raf =
        Math.abs(tx - x) > 0.002 || Math.abs(ty - y) > 0.002
          ? requestAnimationFrame(tick)
          : 0;
    };
    const move = (e: PointerEvent) => {
      tx = (e.clientX / innerWidth) * 2 - 1;
      ty = (e.clientY / innerHeight) * 2 - 1;
      if (!raf) raf = requestAnimationFrame(tick);
    };
    window.addEventListener('pointermove', move, { passive: true });
    return () => {
      window.removeEventListener('pointermove', move);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref]);
}

export function useEscape(active: boolean, close: () => void) {
  useEffect(() => {
    if (!active) return;
    const on = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [active, close]);
}
