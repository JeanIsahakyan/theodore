import { useMemo } from 'react';
import { api } from '../../core/api';
import type { PrId, Revision, Side } from '../../gen/contract';
import { useRootStore } from '../../stores/context';
import { whitespaceMask, type WhitespaceFilter } from './whitespace';

const key = (path: string, side: Side, line: number) =>
  `${path}\u0000${side}\u0000${line}`;

/** What "Hide whitespace" hides in `rev`, for `diffFiles`' filters:
 *  `null` while it's off, or until the core's `diff -w` is back (the diff
 *  shows everything meanwhile). Call it from an observer: it reads the
 *  setting and the lines' threads and drafts. */
export function useWhitespace(
  pr: PrId,
  rev: Revision | null | undefined,
): WhitespaceFilter | null {
  const store = useRootStore();
  const on = store.ui.hideWhitespace;
  const res =
    on && rev
      ? store.whitespace.get(`${pr}@${rev.head}`, () =>
          api.whitespaceChanges({ pr, head: rev.head }),
        )
      : null;
  const list = res?.status === 'ready' ? (res.data ?? null) : null;
  const mask = useMemo(() => (list ? whitespaceMask(list) : null), [list]);
  // The whitespace-only lines a comment or draft is on, read every render
  // (an observer tracks them) but only as a key: the filter keeps its
  // identity, and the diff its files, until one of them changes.
  const pinnedKeys: string[] = [];
  if (mask && rev)
    for (const f of rev.files)
      for (const h of f.hunks) {
        const ws = mask.get(h.id);
        if (!ws) continue;
        for (const i of ws.lines) {
          const l = h.lines[i];
          if (!l || l.kind === 'ctx') continue;
          const side: Side = l.kind === 'del' ? 'old' : 'new';
          const no = l.kind === 'del' ? l.old_no : l.new_no;
          if (no == null) continue;
          if (
            store.models.threadIdsAt(pr, f.path, side, no).length ||
            store.models.drafts.at(pr, f.path, side, no).length
          )
            pinnedKeys.push(key(f.path, side, no));
        }
      }
  const pinnedKey = pinnedKeys.join('\n');
  return useMemo(() => {
    if (!mask) return null;
    const set = new Set(pinnedKey ? pinnedKey.split('\n') : []);
    return {
      mask,
      pinned: (path, side, line) => set.has(key(path, side, line)),
    };
  }, [mask, pinnedKey]);
}
