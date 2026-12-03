/**
 * The notification island: one pill at the top centre of the window for
 * every in-app notice (`IslandStore`), the installed update included.
 *
 * ```text
 * collapsed  ╭──────────────────────────────────╮
 *            │ ● Mobile picker · changes ready ›│   the most important item,
 *            ╰──────────────────────────────────╯   or a count per kind
 * card       hover (150 ms) / focus / click; floats under the pill
 *                         ▲                 hover leaves: 300 ms grace
 *            ╭────────────┴─────────────────────────╮   click / Enter pins
 *            │ ? Docs site needs an answer [Answer] × │ until click outside
 *            │ ✓ Mobile picker · PR #312   [Open]   × │ or Esc
 *            │                             Clear all  │
 *            ╰────────────────────────────────────────╯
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
import { useEffect, useId, useRef, useState } from 'react';
import { useRootStore } from '../../stores/context';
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

export const Island = observer(function Island() {
  const store = useRootStore();
  const island = store.island;
  const update = store.ephemeral.readyUpdate;
  const running = runningAgents(store.models.spaces.all());
  const restart = useRestart();
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  const [focused, setFocused] = useState(false);
  const pointer = useHoverIntent(HOVER_OPEN_MS, HOVER_CLOSE_MS);

  const items = island.ordered;
  // The update is an info that stays; it sorts last among its kind.
  const entries: SummaryEntry[] = update
    ? [...items, { kind: 'info', title: updateTitle(update), at: 0 }]
    : items;
  const sum = summary(entries);
  const onlyUpdate = !!update && items.length === 0;
  const open =
    !onlyUpdate && entries.length > 0 && (pinned || pointer.hover || focused);

  // Under the pointer or open: nothing leaves meanwhile.
  useEffect(() => {
    island.hold(pointer.inside || open);
    // Gone (the sign-in gave way to the app): never left holding.
    return () => island.hold(false);
  }, [island, pointer.inside, open]);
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

  if (!sum && rows.length === 0) return null;

  const collapse = () => {
    setPinned(false);
    setFocused(false);
    pointer.reset();
    const el = document.activeElement;
    if (el instanceof HTMLElement && root.current?.contains(el)) el.blur();
  };
  const single = items.length === 1 && !update ? items[0]! : null;

  return (
    <div
      ref={root}
      className="island"
      data-open={open || undefined}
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
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          collapse();
        }
      }}
    >
      <div className="island-card">
        {onlyUpdate && update ? (
          <div className="island-pill update-ready" role="status">
            <KindIcon kind="info" />
            <UpdateBody update={update} running={running} restart={restart} />
          </div>
        ) : (
          sum && (
            <div className="island-pill">
              <button
                type="button"
                className="island-summary"
                aria-expanded={open}
                aria-controls={listId}
                aria-haspopup="dialog"
                onClick={() => setPinned((p) => !p)}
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
                {!single?.action && (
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
            </div>
          )
        )}
      </div>
      {!onlyUpdate && (
        // Floats under the pill, over the page: nothing moves when it opens.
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
                <li className="island-row update-ready" data-kind="info">
                  <KindIcon kind="info" />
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
