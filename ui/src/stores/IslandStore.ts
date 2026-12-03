/**
 * The notification island: every in-app notice, one pill at the top centre
 * of the window (docs/spaces.md "Notifications").
 *
 * ```text
 * notify({kind, space?, title, action?})
 *   │ space in view, window focused ──▶ dropped (quiet rule)
 *   │ same key / same space ──────────▶ replaces the older item
 *   │ same kind + title, no space ────▶ merges (×2, ×3…)
 *   ▼
 * items ──▶ summary(): one item ─▶ its line
 *                      several ─▶ "1 needs an answer · 3 spaces finished"
 *
 * lifetime   question, error ─▶ stay until answered / opened / dismissed
 *            done, info ──────▶ 5 s, paused while held (hover / focus);
 *                               a same-kind item within 30 s restarts the
 *                               clock of the whole kind: they leave together
 * ```
 */
import {
  action,
  computed,
  makeObservable,
  observable,
  observableRef,
} from 'mobx';

/** Highest first: what the collapsed pill leads with. */
export type NoticeKind = 'question' | 'error' | 'done' | 'info';

export const PRIORITY: Record<NoticeKind, number> = {
  question: 3,
  error: 2,
  done: 1,
  info: 0,
};

/** How long a done or info item stays when nothing holds the island. */
export const LIFETIME_MS = 5000;
/** Same-kind items this close together are one group. */
export const GROUP_WINDOW_MS = 30000;
/** Past this, the oldest least important item goes. */
export const MAX_ITEMS = 30;

export interface NoticeAction {
  label: string;
  onAction: () => void;
}

export interface NotifyInput {
  kind: NoticeKind;
  title: string;
  /** A second line in the expanded list (an error's text, a question). */
  detail?: string;
  /** The space it is about: a click opens it, its newer item replaces it,
   *  and nothing shows while you look at it. */
  space?: string;
  /** The one primary action (Answer / Open / Retry / Undo…). */
  action?: NoticeAction;
  /** A second, quieter choice ("Not now"); either one closes the item. */
  secondary?: NoticeAction;
  /** An item with the same key is replaced in place (a progress line). */
  key?: string;
  /** Stays until dismissed, even as done / info. */
  sticky?: boolean;
  /** Work in progress: a spinner instead of the kind's icon. */
  busy?: boolean;
  /** An amber info ("not on this device"): still auto-dismissed. */
  warn?: boolean;
}

export interface Notice extends NotifyInput {
  id: number;
  /** When it (or the last merge into it) arrived. */
  at: number;
  /** Identical notices merged into this one. */
  count: number;
}

/** What `summary` reads: the store's items, plus the update (`IslandUpdate`). */
export type SummaryEntry = Pick<Notice, 'kind' | 'title' | 'at'> &
  Partial<Pick<Notice, 'space' | 'busy' | 'warn' | 'count'>>;

export interface Summary {
  /** The kind the pill's icon shows. */
  kind: NoticeKind;
  text: string;
  /** The one entry, when the pill shows a single item. */
  single: SummaryEntry | null;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** Most important first; the newest first within a kind. */
export function byPriority<T extends Pick<Notice, 'kind' | 'at'>>(
  entries: readonly T[],
): T[] {
  return [...entries].sort(
    (a, b) => PRIORITY[b.kind] - PRIORITY[a.kind] || b.at - a.at,
  );
}

function part(kind: NoticeKind, group: SummaryEntry[], lead: boolean): string {
  const n = group.length;
  switch (kind) {
    case 'question':
      return lead
        ? `${n} ${n === 1 ? 'needs' : 'need'} an answer`
        : `${n} ${n === 1 ? 'waits' : 'wait'}`;
    case 'error':
      return plural(n, 'error');
    case 'done':
      return group.every((e) => e.space)
        ? `${plural(n, 'space')} finished`
        : `${n} done`;
    case 'info':
      return plural(n, 'note');
  }
}

/** The collapsed pill's line: the one item, or a count per kind, most
 *  important first ("1 needs an answer · 3 spaces finished · 1 error"). */
export function summary(entries: readonly SummaryEntry[]): Summary | null {
  const sorted = byPriority(entries);
  const top = sorted[0];
  if (!top) return null;
  if (sorted.length === 1) {
    const times = (top.count ?? 1) > 1 ? ` ×${top.count}` : '';
    return { kind: top.kind, text: top.title + times, single: top };
  }
  const kinds = (['question', 'error', 'done', 'info'] as const).filter((k) =>
    sorted.some((e) => e.kind === k),
  );
  const text = kinds
    .map((k, i) =>
      part(
        k,
        sorted.filter((e) => e.kind === k),
        i === 0,
      ),
    )
    .join(' · ');
  return { kind: top.kind, text, single: null };
}

/** Whether an item leaves on its own. */
export function expires(n: Pick<Notice, 'kind' | 'sticky'>): boolean {
  return !n.sticky && (n.kind === 'done' || n.kind === 'info');
}

export interface IslandHooks {
  /** `true` while `space` is on screen and the window has focus. */
  quiet?: (space: string) => boolean;
  /** Opens a space (a click on its item). */
  openSpace?: (space: string) => void;
  now?: () => number;
}

export class IslandStore {
  items: Notice[] = [];
  /** Hover or focus inside the island: nothing expires meanwhile. */
  held = false;

  private nextId = 1;
  private hooks: IslandHooks = {};
  /** When each expiring item goes; while held, the time it had left. */
  private deadlines = new Map<number, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    makeObservable<IslandStore, 'remove'>(this, {
      items: observableRef,
      held: observable,
      ordered: computed,
      notify: action,
      dismiss: action,
      dismissSpace: action,
      dismissKey: action,
      clear: action,
      hold: action,
      expire: action,
      remove: action,
    });
  }

  configure(hooks: IslandHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  /** Most important first. */
  get ordered(): Notice[] {
    return byPriority(this.items);
  }

  /** Shows `n`; its id, or `null` when the quiet rule dropped it. */
  notify(n: NotifyInput): number | null {
    if (n.space && this.hooks.quiet?.(n.space)) return null;
    const now = this.now();
    // The same thing again (the same failure twice): one item, counted.
    const same =
      !n.space && !n.key
        ? this.items.find(
            (i) =>
              !i.space && !i.key && i.kind === n.kind && i.title === n.title,
          )
        : undefined;
    const replaced = this.items.filter(
      (i) =>
        (n.key !== undefined && i.key === n.key) ||
        (n.space !== undefined && i.space === n.space && i.key === n.key) ||
        i === same,
    );
    const id = this.nextId++;
    const item: Notice = {
      ...n,
      id,
      at: now,
      count: same ? same.count + 1 : 1,
    };
    for (const r of replaced) this.deadlines.delete(r.id);
    let items = this.items.filter((i) => !replaced.includes(i));
    // A replaced item keeps its place in the list.
    const at = replaced.length ? this.items.indexOf(replaced[0]!) : -1;
    if (at >= 0 && n.key !== undefined) {
      items.splice(Math.min(at, items.length), 0, item);
    } else {
      items.push(item);
    }
    items = this.capped(items);
    this.items = items;
    if (expires(item)) {
      // Its kind's recent items leave together with it.
      for (const i of items) {
        if (
          i.kind === item.kind &&
          expires(i) &&
          now - i.at <= GROUP_WINDOW_MS
        ) {
          this.deadlines.set(i.id, this.held ? LIFETIME_MS : now + LIFETIME_MS);
        }
      }
    }
    this.schedule();
    return id;
  }

  private capped(items: Notice[]): Notice[] {
    if (items.length <= MAX_ITEMS) return items;
    const drop = [...items]
      .sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || a.at - b.at)
      .slice(0, items.length - MAX_ITEMS);
    for (const d of drop) this.deadlines.delete(d.id);
    return items.filter((i) => !drop.includes(i));
  }

  dismiss(id: number): void {
    this.remove((i) => i.id === id);
  }

  /** The space was opened (or its question answered): its items go. */
  dismissSpace(space: string, kind?: NoticeKind): void {
    this.remove((i) => i.space === space && (!kind || i.kind === kind));
  }

  dismissKey(key: string): void {
    this.remove((i) => i.key === key);
  }

  clear(): void {
    this.remove(() => true);
  }

  /** A click on the item: opens its space, and it goes. */
  open(id: number): void {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    this.dismiss(id);
    if (item.space) this.hooks.openSpace?.(item.space);
  }

  /** Runs one of the item's actions; the item goes (it was answered). */
  run(id: number, which: 'action' | 'secondary' = 'action'): void {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    this.dismiss(id);
    item[which]?.onAction();
  }

  /** Held (hovered, focused): the clocks stop with the time they had
   *  left, and run again from there once let go. */
  hold(on: boolean): void {
    if (on === this.held) return;
    const now = this.now();
    for (const [id, t] of this.deadlines) {
      this.deadlines.set(id, on ? Math.max(0, t - now) : now + t);
    }
    this.held = on;
    this.schedule();
  }

  /** Drops what is due. Runs from the timer; public for tests. */
  expire(): void {
    if (this.held) return;
    const now = this.now();
    const due = new Set(
      [...this.deadlines].filter(([, t]) => t <= now).map(([id]) => id),
    );
    if (due.size) this.remove((i) => due.has(i.id));
    else this.schedule();
  }

  private remove(pred: (i: Notice) => boolean): void {
    const gone = this.items.filter(pred);
    if (!gone.length) return;
    for (const g of gone) this.deadlines.delete(g.id);
    this.items = this.items.filter((i) => !pred(i));
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.held || this.deadlines.size === 0) return;
    const next = Math.min(...this.deadlines.values());
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.expire();
      },
      Math.max(0, next - this.now()),
    );
  }
}
