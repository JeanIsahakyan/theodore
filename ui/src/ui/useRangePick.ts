/** Picking a range of diff lines for the AI panel without the AI button:
 *  a drag along the line-number gutter, and Shift+↑/↓ on a focused line
 *  (issue #384). Ranges stay on one file and one side — the pointer passing
 *  over the other side's lines, or another file's, doesn't count.
 *
 *  ```text
 *  mousedown on a gutter ─▶ mouseover other lines ─▶ range start..line
 *                                                     (replaces the chip)
 *  Shift+↓ on a focused line ─▶ range grows to the next line, focus follows
 *  ``` */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { Anchor, Revision } from '../gen/contract';
import { dragLineRange, extendLineRange } from '../actions';
import { useRootStore } from '../stores/context';
import { elementEnd } from './diffSelection';

type End = NonNullable<ReturnType<typeof elementEnd>>;

const anchorAt = (rev: Revision['head'], e: End): Anchor => ({
  rev,
  path: e.path,
  side: e.side,
  line: e.no,
  start_line: null,
  start_side: null,
});

export function useRangePick(
  pr: string,
  rev: Revision['head'],
  enabled: boolean,
) {
  const store = useRootStore();
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);

  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (!enabled || e.button !== 0) return;
      if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as Element;
      // Only the line numbers: the code itself selects text as before.
      if (!target.closest('.ln > .no')) return;
      const start = elementEnd(target);
      if (!start) return;
      const row = target.closest<HTMLElement>('.ln');
      // No text selection from the drag; the row still takes the focus.
      e.preventDefault();
      row?.focus();
      const from = anchorAt(rev, start);
      let moved = false;
      const move = (ev: MouseEvent) => {
        const at = elementEnd(
          document.elementFromPoint(ev.clientX, ev.clientY),
        );
        if (!at || at.path !== start.path || at.side !== start.side) return;
        if (at.no === start.no && !moved) return;
        moved = true;
        dragLineRange(store, pr, from, anchorAt(rev, at));
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        stopDrag.current = null;
        // The range is picked: the question is the next thing to type.
        if (moved) store.ephemeral.focusComposer(pr);
      };
      stopDrag.current?.();
      stopDrag.current = up;
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    },
    [enabled, pr, rev, store],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (!enabled || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const row = (e.target as Element).closest<HTMLElement>('.ln[data-file]');
      // Only with a line itself focused, not a button or box inside it.
      if (!row || e.target !== row) return;
      const cur = elementEnd(row);
      if (!cur) return;
      const rows = [
        ...e.currentTarget.querySelectorAll<HTMLElement>('.ln[data-file]'),
      ];
      const step = e.key === 'ArrowDown' ? 1 : -1;
      let i = rows.indexOf(row) + step;
      let next: End | null = null;
      for (; i >= 0 && i < rows.length; i += step) {
        const c = elementEnd(rows[i]!);
        // The same side of the same file, and a different line (a split
        // view shows a context line twice).
        if (
          c &&
          c.path === cur.path &&
          c.side === cur.side &&
          c.no !== cur.no
        ) {
          next = c;
          break;
        }
      }
      e.preventDefault();
      if (!next) return;
      extendLineRange(store, pr, anchorAt(rev, cur), anchorAt(rev, next));
      rows[i]!.focus();
    },
    [enabled, pr, rev, store],
  );

  return useMemo(() => ({ onMouseDown, onKeyDown }), [onMouseDown, onKeyDown]);
}
