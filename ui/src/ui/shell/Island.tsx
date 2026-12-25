/**
 * The notification island: a small red dot at the bottom of the window's right
 * side for every in-app notice (`IslandStore`), the update included
 * (downloading, then "Restart to update"). No dot with nothing to show.
 *
 * ```text
 * popup      hover (at once) / focus / click; floats above the dot, lists ALL
 *            ╭────────────────────────────────────────╮   click / Enter pins
 *            │ ? Docs site needs an answer [Answer] × │   until click outside
 *            │ ✓ Mobile picker · PR #312   [Open]   × │   or Esc; leaving
 *            │ ↻ Theodore 0.1.8 is installed [Restart]│   closes it after 300 ms
 *            │                             Clear all  │
 *            ╰──────────────────────────────────────╮─╯
 * at rest                                            ●   16 px from the edge,
 *            ── composer / hints bar / status strip ──    never over them
 * ```
 */
import {
  CircleCheck,
  CircleExclamation,
  CircleInfo,
  CircleQuestion,
  CircleXmark,
  Xmark,
} from '@gravity-ui/icons';
import { observer } from 'mobx-react-lite';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useRootStore } from '../../stores/context';
import { hintsShown, noticesMode } from '../commands';
import type { Notice, NoticeKind } from '../../stores/IslandStore';
import { Btn, Spinner } from '../bits';
import { runningAgents, UpdateBody, useRestart } from './islandUpdate';

/** How long a row that left stays to fade out. */
export const LEAVE_MS = 180;
/** Leaving the island closes the popup after this, time to reach it. */
export const HOVER_CLOSE_MS = 300;
/** How long the dot pulses when a notification arrives. */
export const PULSE_MS = 1400;
/** The popup's exit animation, before it leaves the DOM. */
export const EXIT_MS = 180;

const KIND_LABEL: Record<NoticeKind, string> = {
  question: 'Question',
  error: 'Error',
  done: 'Done',
  info: 'Note',
};

export function KindIcon({
  kind,
  busy,
  warn,
}: {
  kind: NoticeKind;
  busy?: boolean;
  warn?: boolean;
}) {
  if (busy) {
    return (
      <span className="island-icon text-muted" aria-hidden>
        <Spinner />
      </span>
    );
  }
  const [Icon, tone] =
    kind === 'question'
      ? [CircleQuestion, 'text-accent']
      : kind === 'error'
        ? [CircleXmark, 'text-danger']
        : kind === 'done'
          ? [CircleCheck, 'text-success']
          : warn
            ? [CircleExclamation, 'text-warning']
            : [CircleInfo, 'text-muted'];
  return (
    <span className={`island-icon ${tone}`} aria-hidden>
      <Icon className="size-4" />
    </span>
  );
}

/** Rows that left stay a moment, marked, so they can fade out. */
function useLeaving<T extends { id: number }>(
  list: readonly T[],
): { item: T; leaving: boolean }[] {
  const [gone, setGone] = useState<Map<number, T>>(new Map());
  const last = useRef<readonly T[]>(list);
  useEffect(() => {
    const ids = new Set(list.map((i) => i.id));
    const left = last.current.filter((i) => !ids.has(i.id));
    last.current = list;
    if (!left.length) return;
    setGone((g) => {
      const next = new Map(g);
      for (const i of left) next.set(i.id, i);
      return next;
    });
    const t = setTimeout(
      () =>
        setGone((g) => {
          const next = new Map(g);
          for (const i of left) next.delete(i.id);
          return next;
        }),
      LEAVE_MS,
    );
    return () => clearTimeout(t);
  }, [list]);
  const shown = list.map((item) => ({ item, leaving: false }));
  for (const item of gone.values()) {
    if (!list.some((i) => i.id === item.id)) {
      shown.push({ item, leaving: true });
    }
  }
  return shown;
}

const Row = observer(function Row({
  item,
  leaving,
}: {
  item: Notice;
  leaving: boolean;
}) {
  const island = useRootStore().island;
  const times = item.count > 1 ? ` ×${item.count}` : '';
  const title = (
    <span className="island-title block">
      {item.title}
      {times && <span className="text-muted">{times}</span>}
    </span>
  );
  return (
    <li
      className={`island-row ${leaving ? 'island-leave' : ''}`}
      data-kind={item.kind}
      aria-label={`${KIND_LABEL[item.kind]}: ${item.title}`}
    >
      <KindIcon kind={item.kind} busy={item.busy} warn={item.warn} />
      <div className="min-w-0 flex-1">
        {item.space ? (
          <button
            type="button"
            className="island-open block w-full min-w-0 text-start"
            onClick={() => island.open(item.id)}
            title="Open its space"
          >
            {title}
          </button>
        ) : (
          title
        )}
        {item.detail && (
          <span className="island-detail block text-xs text-muted">
            {item.detail}
          </span>
        )}
      </div>
      {item.secondary && (
        <Btn
          tone="ghost"
          className="h-7 shrink-0 rounded-full text-muted"
          onPress={() => island.run(item.id, 'secondary')}
        >
          {item.secondary.label}
        </Btn>
      )}
      {item.action && (
        <Btn
          tone={item.kind === 'question' ? 'primary' : 'tertiary'}
          className="island-action h-7 shrink-0 rounded-full"
          onPress={() => island.run(item.id)}
        >
          {item.action.label}
        </Btn>
      )}
      <button
        type="button"
        className="island-dismiss"
        aria-label={`Dismiss: ${item.title}`}
        onClick={() => island.dismiss(item.id)}
      >
        <Xmark className="size-3" />
      </button>
    </li>
  );
});

/** Hover opens at once and closes after a grace, so the pointer can cross
 *  from the dot into the popup. */
function useHover(closeMs: number) {
  const [hover, setHover] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  return {
    hover,
    enter: () => {
      clear();
      setHover(true);
    },
    leave: () => {
      clear();
      timer.current = setTimeout(() => setHover(false), closeMs);
    },
    reset: () => {
      clear();
      setHover(false);
    },
  };
}

/** Room kept between the dot and what it sits above, px. */
export const AVOID_GAP = 8;
/** Only what is docked this close to the window's bottom pushes the dot
 *  up (a composer in the middle of a page doesn't), px. */
const AVOID_REACH = 240;
/** The dot's distance from the window's right edge, px (`.island`'s CSS). */
const EDGE = 16;

/** How far above the window's bottom the dot sits so it covers none of
 *  `avoid`: the composer, the hints bar, the status strip under the page —
 *  those under its column (`band`, its left and right edge). `0` with none. */
export function liftOver(
  avoid: readonly Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>[],
  band: { left: number; right: number },
  viewport: number,
): number {
  let lift = 0;
  for (const r of avoid) {
    if (r.bottom - r.top <= 0) continue;
    if (r.right <= band.left || r.left >= band.right) continue;
    if (r.bottom < viewport - AVOID_REACH) continue;
    lift = Math.max(lift, viewport - r.top + AVOID_GAP);
  }
  return lift;
}

/** Keeps the dot clear of the composer and the bars under the page: it
 *  re-measures when they resize, when the window does, and on `deps`. */
function useLift(
  root: React.RefObject<HTMLDivElement | null>,
  deps: unknown[],
) {
  const [lift, setLift] = useState(0);
  useLayoutEffect(() => {
    const measure = () => {
      const el = root.current;
      if (!el) return;
      const avoid = [
        ...document.querySelectorAll('[data-island-avoid], .hints'),
      ].filter((a) => !el.contains(a));
      const w = el.getBoundingClientRect().width || 20;
      const right = window.innerWidth - EDGE;
      setLift(
        liftOver(
          avoid.map((a) => a.getBoundingClientRect()),
          { left: right - w, right },
          window.innerHeight,
        ),
      );
    };
    measure();
    const avoid = document.querySelectorAll('[data-island-avoid], .hints');
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(measure);
    for (const a of avoid) ro?.observe(a);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return lift;
}

/** True while `on`, then `EXIT_MS` more, so the exit can play. */
function useExit(on: boolean): boolean {
  const [gone, setGone] = useState(!on);
  useEffect(() => {
    if (on) return () => setGone(false);
    const t = setTimeout(() => setGone(true), EXIT_MS);
    return () => clearTimeout(t);
  }, [on]);
  return on || !gone;
}

export const Island = observer(function Island() {
  const store = useRootStore();
  const island = store.island;
  // Found (downloading) or installed (restart): one item either way.
  const update = store.ephemeral.appInfo?.update ?? null;
  const running = runningAgents(store.models.spaces.all());
  const restart = useRestart();
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  const [focused, setFocused] = useState(false);
  const pointer = useHover(HOVER_CLOSE_MS);
  // "Always": the popup stays open while there is something in it.
  const always = noticesMode(store) === 'always';
  // News: a new notice (or an update) pulses the dot.
  const [pulse, setPulse] = useState(0);
  const [pulsing, setPulsing] = useState(false);
  const seen = useRef<Set<number> | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bump = useCallback(() => {
    setPulse((n) => n + 1);
    setPulsing(true);
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => setPulsing(false), PULSE_MS);
  }, []);
  useEffect(
    () => () => {
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
    },
    [],
  );
  const updateKey = update ? `${update.version}:${update.downloaded}` : null;
  const firstUpdate = useRef(true);
  useEffect(() => {
    if (firstUpdate.current) {
      firstUpdate.current = false;
      return;
    }
    if (updateKey) bump();
  }, [updateKey, bump]);

  const items = island.ordered;
  const count = items.length + (update ? 1 : 0);
  const itemIds = items.map((i) => i.id).join(',');
  useEffect(() => {
    const ids = new Set(items.map((i) => i.id));
    const prev = seen.current;
    seen.current = ids;
    if (!prev) return;
    if (items.some((i) => !prev.has(i.id))) bump();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemIds]);
  const open = count > 0 && (always || pinned || pointer.hover || focused);
  const present = useExit(open);

  // Open: nothing leaves meanwhile.
  useEffect(() => {
    island.hold(open);
    // Gone (the sign-in gave way to the app): never left holding.
    return () => island.hold(false);
  }, [island, open]);
  useEffect(() => {
    if (count === 0) setPinned(false);
  }, [count]);
  // Pinned: a click anywhere else lets go.
  useEffect(() => {
    if (!pinned) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node | null)) {
        setPinned(false);
        pointer.reset();
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [pinned, pointer]);
  const collapse = useCallback(() => {
    setPinned(false);
    setFocused(false);
    pointer.reset();
    const el = document.activeElement;
    if (el instanceof HTMLElement && root.current?.contains(el)) el.blur();
  }, [pointer]);
  // Esc closes it wherever the focus is.
  useEffect(() => {
    if (!open || always) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      collapse();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, always, collapse]);
  const rows = useLeaving(items);
  // Re-measured when the page under it changes: a route, the hints bar.
  const lift = useLift(root, [
    store.ui.route,
    store.ui.sidebar,
    hintsShown(store),
    count,
  ]);

  if (count === 0 && rows.length === 0) return null;

  return (
    <div
      ref={root}
      className="island"
      data-open={open || undefined}
      style={{ '--island-lift': `${lift}px` } as React.CSSProperties}
      role="region"
      aria-label="Notifications"
      onMouseEnter={pointer.enter}
      onMouseLeave={pointer.leave}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!root.current?.contains(e.relatedTarget as Node | null)) {
          setFocused(false);
        }
      }}
    >
      {!always && count > 0 && (
        <button
          type="button"
          className="island-dot"
          data-pulse={pulsing || undefined}
          aria-label={`Notifications (${count})`}
          aria-expanded={open}
          aria-controls={listId}
          aria-haspopup="dialog"
          onClick={() => (open && pinned ? collapse() : setPinned(true))}
        >
          <span key={pulse} className="island-dot-core" />
        </button>
      )}
      {present && (
        // Floats above the dot, over the page: nothing moves when it opens.
        <div
          className="island-pop"
          id={listId}
          role="dialog"
          aria-label="Notifications"
          data-closing={!open || undefined}
          inert={!open}
        >
          <div className="island-pop-card">
            <ul className="island-list">
              {rows.map(({ item, leaving }) => (
                <Row key={item.id} item={item} leaving={leaving} />
              ))}
              {update && (
                <li
                  className={`island-row ${update.downloaded ? 'update-ready' : 'update-downloading'}`}
                  data-kind="info"
                >
                  <KindIcon kind="info" busy={!update.downloaded} />
                  <UpdateBody
                    update={update}
                    running={running}
                    restart={restart}
                  />
                </li>
              )}
            </ul>
            {items.length > 1 && (
              <div className="island-footer">
                <button
                  type="button"
                  className="island-clear"
                  onClick={() => island.clear()}
                >
                  Clear all
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
