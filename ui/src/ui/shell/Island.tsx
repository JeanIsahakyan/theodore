/**
 * The notification island: one pill in the bottom-left corner of the window for
 * every in-app notice (`IslandStore`), the update included (downloading,
 * then "Restart to update").
 *
 * ```text
 * card       hover (150 ms) / focus / click; floats above the pill
 *            ╭────────────────────────────────────────╮   click / Enter pins
 *            │ ? Docs site needs an answer [Answer] × │   until click outside
 *            │ ✓ Mobile picker · PR #312   [Open]   × │   or Esc
 *            │ ↻ Theodore 0.1.8 is installed [Restart]│
 *            │                             Clear all  │
 *            ╰────────────┬───────────────────────────╯
 *                         ▼                 hover leaves: 300 ms grace
 * collapsed  ╭──────────────────────────────────╮
 *            │ ● Mobile picker · changes ready ›│   the most important item,
 *            ╰──────────────────────────────────╯   or a count per kind
 *            ── composer / hints bar / status strip ──  never covered:
 *                                                      the pill sits above
 * ```
 */
import {
  ChevronDown,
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
import {
  summary,
  type Notice,
  type NoticeKind,
  type SummaryEntry,
} from '../../stores/IslandStore';
import { Btn, Spinner } from '../bits';
import {
  runningAgents,
  updateTitle,
  UpdateBody,
  useRestart,
} from './islandUpdate';

/** How long a row that left stays to fade out. */
export const LEAVE_MS = 180;
/** Hover opens the card after this… */
export const HOVER_OPEN_MS = 150;
/** …and leaving closes it after this, time to reach the card. */
export const HOVER_CLOSE_MS = 300;

/** The pill leaves this long after the pointer did (hover mode). */
export const REVEAL_CLOSE_MS = 600;
/** Width and height of the bottom-left hot zone that brings the pill, px. */
export const HOT_ZONE = 48;
/** How long an update or an error that needs action keeps the pill shown. */
export const FLASH_MS = 4000;
/** How long the dot pulses when a notification arrives. */
export const PULSE_MS = 1400;
/** The pill's exit animation, before it leaves the DOM. */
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
      <Icon className="size-3.5" />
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

/** Hover opens after a beat and closes after a grace, so the pointer can
 *  cross from the pill into the card. */
function useHoverIntent(openMs: number, closeMs: number) {
  const [hover, setHover] = useState(false);
  const [inside, setInside] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  return {
    hover,
    /** The pointer is over the island right now (no delay). */
    inside,
    enter: () => {
      clear();
      setInside(true);
      timer.current = setTimeout(() => setHover(true), openMs);
    },
    leave: () => {
      clear();
      setInside(false);
      timer.current = setTimeout(() => setHover(false), closeMs);
    },
    reset: () => {
      clear();
      setHover(false);
      setInside(false);
    },
  };
}

/** Room kept between the pill and what it sits above, px. */
export const AVOID_GAP = 8;
/** Only what is docked this close to the window's bottom pushes the pill
 *  up (a composer in the middle of a page doesn't), px. */
const AVOID_REACH = 240;

/** How far above the window's bottom the pill sits so it covers none of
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

/** Keeps the pill clear of the composer and the bars under the page: it
 *  re-measures when they resize, when the window does, and on `deps`. */
function useLift(
  root: React.RefObject<HTMLDivElement | null>,
  deps: unknown[],
) {
  const [lift, setLift] = useState(0);
  const [left, setLeft] = useState(16);
  useLayoutEffect(() => {
    const measure = () => {
      const el = root.current;
      if (!el) return;
      const avoid = [
        ...document.querySelectorAll('[data-island-avoid], .hints'),
      ].filter((a) => !el.contains(a));
      const w = el.getBoundingClientRect().width || 320;
      // Just right of the sidebar when it is open (its footer stays clear),
      // else 16 px from the window's edge.
      const sb = document.querySelector('.sidebar')?.getBoundingClientRect();
      const x = Math.max(16, sb && sb.width > 0 ? sb.right + 16 : 0);
      setLeft(x);
      setLift(
        liftOver(
          avoid.map((a) => a.getBoundingClientRect()),
          { left: x, right: x + w },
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
    const sidebar = document.querySelector('.sidebar');
    if (sidebar) ro?.observe(sidebar);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { lift, left };
}

/** Pointer in the bottom-left hot zone, tracked on the document so nothing
 *  sits over the page (and its clicks). */
function useHotZone(on: boolean, set: (inside: boolean) => void) {
  useEffect(() => {
    if (!on) return;
    let inside = false;
    const onMove = (e: MouseEvent) => {
      const now =
        e.clientX <= HOT_ZONE && e.clientY >= window.innerHeight - HOT_ZONE;
      if (now === inside) return;
      inside = now;
      set(now);
    };
    document.addEventListener('mousemove', onMove);
    return () => {
      document.removeEventListener('mousemove', onMove);
      if (inside) set(false);
    };
  }, [on, set]);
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
  const pointer = useHoverIntent(HOVER_OPEN_MS, HOVER_CLOSE_MS);
  const always = noticesMode(store) === 'always';
  // Hover mode: the pointer in the hot zone or on the dot, kept a beat.
  const [peek, setPeek] = useState(false);
  const zoneIn = useRef(false);
  const rootIn = useRef(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settlePeek = useCallback(() => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = null;
    if (zoneIn.current || rootIn.current) setPeek(true);
    else peekTimer.current = setTimeout(() => setPeek(false), REVEAL_CLOSE_MS);
  }, []);
  useEffect(
    () => () => {
      if (peekTimer.current) clearTimeout(peekTimer.current);
    },
    [],
  );
  const onZone = useCallback(
    (inside: boolean) => {
      zoneIn.current = inside;
      settlePeek();
    },
    [settlePeek],
  );
  useHotZone(!always, onZone);
  // News: a new notice pulses the dot; an update, or an error that needs
  // action, shows the pill for a few seconds.
  const [flash, setFlash] = useState(false);
  const [pulse, setPulse] = useState(0);
  const [pulsing, setPulsing] = useState(false);
  const seen = useRef<Set<number> | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startFlash = useCallback(() => {
    setFlash(true);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(false), FLASH_MS);
  }, []);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
    },
    [],
  );
  const updateKey = update ? `${update.version}:${update.downloaded}` : null;
  useEffect(() => {
    if (updateKey) startFlash();
  }, [updateKey, startFlash]);

  const items = island.ordered;
  // The update is an info that stays; it sorts last among its kind.
  const entries: SummaryEntry[] = update
    ? [
        ...items,
        {
          kind: 'info',
          title: updateTitle(update),
          at: 0,
          busy: !update.downloaded,
        },
      ]
    : items;
  const sum = summary(entries);
  const itemIds = items.map((i) => i.id).join(',');
  useEffect(() => {
    const ids = new Set(items.map((i) => i.id));
    const prev = seen.current;
    seen.current = ids;
    if (!prev) return;
    const fresh = items.filter((i) => !prev.has(i.id));
    if (!fresh.length) return;
    setPulse((n) => n + 1);
    setPulsing(true);
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => setPulsing(false), PULSE_MS);
    if (fresh.some((i) => i.kind === 'error' && i.action)) startFlash();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemIds]);
  const onlyUpdate = !!update && items.length === 0;
  // One notice: the pill is the whole story, no card repeating it.
  const single = items.length === 1 && !update ? items[0]! : null;
  const shown = always || peek || flash || pinned || focused || pointer.hover;
  const present = useExit(shown);
  const open =
    !onlyUpdate &&
    !single &&
    entries.length > 0 &&
    (pinned || pointer.hover || focused);

  // Under the pointer or open: nothing leaves meanwhile.
  useEffect(() => {
    island.hold(pointer.inside || open || peek);
    // Gone (the sign-in gave way to the app): never left holding.
    return () => island.hold(false);
  }, [island, pointer.inside, open, peek]);
  useEffect(() => {
    if (entries.length === 0) setPinned(false);
  }, [entries.length]);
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
  const rows = useLeaving(items);
  // Re-measured when the page under it changes: a route, the hints bar.
  const { lift, left } = useLift(root, [
    store.ui.route,
    store.ui.sidebar,
    hintsShown(store),
    sum?.text,
    rows.length,
  ]);

  if (!sum && rows.length === 0) return null;

  const collapse = () => {
    setPinned(false);
    setFocused(false);
    pointer.reset();
    setFlash(false);
    setPeek(false);
    rootIn.current = false;
    zoneIn.current = false;
    if (peekTimer.current) clearTimeout(peekTimer.current);
    const el = document.activeElement;
    if (el instanceof HTMLElement && root.current?.contains(el)) el.blur();
  };

  return (
    <div
      ref={root}
      className="island"
      data-open={open || undefined}
      style={
        {
          '--island-lift': `${lift}px`,
          '--island-left': `${left}px`,
        } as React.CSSProperties
      }
      role="region"
      aria-label="Notifications"
      data-collapsed={!present || undefined}
      onMouseEnter={() => {
        pointer.enter();
        rootIn.current = true;
        settlePeek();
      }}
      onMouseLeave={() => {
        pointer.leave();
        rootIn.current = false;
        settlePeek();
      }}
      onFocus={(e) => {
        // The dot alone doesn't open: Enter / Space on it does.
        if (!(e.target as HTMLElement).closest('.island-dot')) setFocused(true);
      }}
      onBlur={(e) => {
        if (!root.current?.contains(e.relatedTarget as Node | null)) {
          setFocused(false);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          collapse();
        }
      }}
    >
      {!always && (
        <button
          type="button"
          className="island-dot"
          data-kind={sum?.kind}
          data-pulse={pulsing || undefined}
          data-shown={shown || undefined}
          aria-label={`Show notifications (${entries.length})`}
          aria-expanded={shown}
          tabIndex={shown ? -1 : 0}
          onClick={() => setPinned(true)}
        >
          <span key={pulse} className="island-dot-core" />
        </button>
      )}
      {present && (
        <div className="island-card" data-closing={!shown || undefined}>
          {onlyUpdate && update ? (
            <div
              className={`island-pill ${update.downloaded ? 'update-ready' : 'update-downloading'}`}
              role="status"
            >
              <KindIcon kind="info" busy={!update.downloaded} />
              <UpdateBody update={update} running={running} restart={restart} />
            </div>
          ) : (
            sum && (
              <div className="island-pill">
                <button
                  type="button"
                  className="island-summary"
                  aria-expanded={single ? undefined : open}
                  aria-controls={single ? undefined : listId}
                  aria-haspopup={single ? undefined : 'dialog'}
                  title={single?.detail}
                  onClick={() =>
                    single
                      ? single.space && island.open(single.id)
                      : setPinned((p) => !p)
                  }
                >
                  <KindIcon
                    kind={sum.kind}
                    busy={sum.single?.busy}
                    warn={sum.single?.warn}
                  />
                  <span
                    key={sum.text}
                    className="island-text truncate"
                    role="status"
                  >
                    {sum.text}
                  </span>
                  {!single && (
                    <ChevronDown className="island-chevron size-3.5 shrink-0 text-muted" />
                  )}
                </button>
                {single?.action && (
                  <Btn
                    tone={single.kind === 'question' ? 'primary' : 'tertiary'}
                    className="island-action h-7 shrink-0 rounded-full"
                    onPress={() => island.run(single.id)}
                  >
                    {single.action.label}
                  </Btn>
                )}
                {single && (
                  <button
                    type="button"
                    className="island-dismiss"
                    aria-label={`Dismiss: ${single.title}`}
                    onClick={() => island.dismiss(single.id)}
                  >
                    <Xmark className="size-3" />
                  </button>
                )}
              </div>
            )
          )}
        </div>
      )}
      {present && !onlyUpdate && !single && (
        // Floats above the pill, over the page: nothing moves when it opens.
        <div
          className="island-pop"
          id={listId}
          role="dialog"
          aria-label="Notifications"
          aria-hidden={!open}
          inert={!open}
        >
          <div className="island-pop-card">
            <span className="island-nub" aria-hidden />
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
