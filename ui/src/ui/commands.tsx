/**
 * Every keyboard command, in one table: the keyboard shortcuts sheet (⌘/)
 * lists it whole, and each page's hints bar picks its rows from it by id,
 * so the two never drift (docs/spaces.md "Keyboard hints").
 *
 * ```text
 * COMMANDS ──┬──▶ ShortcutsSheet   every section, every row (⌘/, ?, Help menu)
 *            └──▶ CommandHints     a page's ids ─▶ "C message the agent · M mode"
 *                                  only with Settings → Appearance →
 *                                  "Show keyboard hints" on (off by default)
 * ```
 */
import { observer } from 'mobx-react-lite';
import { Fragment } from 'react';
import { FEATURES } from '../features';
import type { RootStore } from '../stores/RootStore';
import { useRootStore } from '../stores/context';
import { Hints, K } from './bits';

export interface Command {
  id: string;
  /** The keys as the sheet shows them: chords split by " / ", the keys of
   *  one chord by spaces ("G I / G T"). */
  keys: string;
  /** What it does, in the sheet. */
  does: string;
  /** Its short label in a hints bar; without one it is in the sheet only. */
  hint?: string;
  /** The keys in a hints bar, when shorter than `keys` ("P" for "P / ⇧P"). */
  hintKeys?: string;
}

export interface CommandSection {
  title: string;
  /** Listed only with build mode on (spaces). */
  buildMode?: boolean;
  commands: Command[];
}

export const COMMANDS: CommandSection[] = [
  {
    title: 'Everywhere',
    commands: [
      {
        id: 'palette',
        keys: '⌘K',
        does: 'command palette: any action, any PR',
        hint: 'everything',
      },
      {
        id: 'shortcuts',
        keys: '⌘/ / ?',
        does: 'keyboard shortcuts (this list)',
      },
      {
        id: 'go',
        keys: `G I${FEATURES.currentUser ? ' / G M' : ''} / G T / G S`,
        does: `Inbox${FEATURES.currentUser ? ' / my pull requests' : ''} / Tasks / Settings`,
      },
      { id: 'sidebar', keys: '[', does: 'collapse sidebar' },
      { id: 'tabs', keys: '⌥1…9 / ⌥W', does: 'switch / close tab' },
      {
        id: 'projects',
        keys: '⌃1…9 / ⌃0',
        does: 'switch project / All projects',
      },
      {
        id: 'undo',
        keys: '⌘Z / ⌘⇧Z',
        does: 'undo / redo',
        hint: 'undo',
        hintKeys: '⌘Z',
      },
    ],
  },
  {
    title: 'PR lists',
    commands: [
      {
        id: 'list.move',
        keys: 'J / K',
        does: 'move through list',
        hint: 'navigate',
        hintKeys: 'J K',
      },
      { id: 'list.open', keys: '⏎', does: 'open PR', hint: 'open' },
      {
        id: 'list.preview',
        keys: 'Space',
        does: 'preview without opening',
        hint: 'preview',
      },
      {
        id: 'list.select',
        keys: 'X',
        does: 'select (bulk actions)',
        hint: 'select',
      },
      {
        id: 'list.done',
        keys: 'E',
        does: 'done: leaves Inbox until new activity',
        hint: 'done',
      },
      {
        id: 'list.snooze',
        keys: 'H',
        does: 'snooze: an hour, until next push, until checks pass',
        hint: 'snooze',
      },
      {
        id: 'list.search',
        keys: '⌘F',
        does: 'search this list (or the sidebar’s Spaces section, elsewhere) — ↑↓⏎ to open, Esc to clear',
        hint: 'search',
      },
    ],
  },
  {
    title: 'Tasks',
    commands: [
      { id: 'tasks.accept', keys: 'Y', does: 'accept fix', hint: 'accept fix' },
      {
        id: 'tasks.assign',
        keys: 'A',
        does: 'assign to a person or agent',
        hint: 'assign',
      },
    ],
  },
  {
    title: 'Review',
    commands: [
      {
        id: 'review.hunk',
        keys: 'J / K',
        does: 'next / previous hunk',
        hint: 'hunk',
        hintKeys: 'J K',
      },
      {
        id: 'review.group',
        keys: 'N / P',
        does: 'next / previous group',
        hint: 'group',
        hintKeys: 'N P',
      },
      {
        id: 'review.read',
        keys: 'R',
        does: 'mark group as read, go to the next one',
        hint: 'mark read',
      },
      {
        id: 'review.viewed',
        keys: 'V',
        does: 'Viewed for focused file',
        hint: 'viewed',
      },
      {
        id: 'review.comment',
        keys: 'C',
        does: 'comment on focused hunk',
        hint: 'comment',
      },
      {
        id: 'review.context',
        keys: 'E',
        does: 'more context around the focused hunk',
        hint: 'context',
      },
      {
        id: 'review.split',
        keys: 'S',
        does: 'unified / side by side',
        hint: 'split',
      },
      {
        id: 'review.whitespace',
        keys: 'W',
        does: 'hide / show whitespace changes',
      },
      { id: 'review.ask', keys: '/', does: 'ask AI', hint: 'ask AI' },
      {
        id: 'review.panel',
        keys: ']',
        does: 'hide / show AI panel',
        hint: 'AI panel',
      },
      {
        id: 'review.range',
        keys: '⇧ click',
        does: 'comment on a line range: click the first line, ⇧ click the last',
      },
      {
        id: 'review.symbol',
        keys: '⌘ click',
        does: FEATURES.symbolPeek
          ? 'definition and usages of a symbol'
          : 'definition and usages of a symbol (not available yet)',
      },
      { id: 'back', keys: 'Esc', does: 'close / back', hint: 'back' },
    ],
  },
  {
    title: 'Spaces',
    buildMode: true,
    commands: [
      { id: 'space.new', keys: 'G N', does: 'new space' },
      {
        id: 'space.pin',
        keys: 'right-click',
        does: 'pin / unpin, mark as unread (sidebar row, or type "pin"/"unread" in ⌘K)',
      },
      {
        id: 'space.message',
        keys: 'C / /',
        does: 'message the agent (Esc leaves the box)',
        hint: 'message the agent',
        hintKeys: 'C',
      },
      { id: 'space.send', keys: '⏎ / ⇧⏎', does: 'send / new line' },
      {
        id: 'space.mode',
        keys: 'M',
        does: 'mode: Ask → Plan → Edit → Run',
        hint: 'mode',
      },
      {
        id: 'space.changes',
        keys: 'D',
        does: 'show / hide the changes',
        hint: 'changes',
      },
      {
        id: 'space.whitespace',
        keys: 'W',
        does: 'hide / show whitespace in the changes',
      },
      {
        id: 'space.terminal',
        keys: '⌃`',
        does: 'show / hide the terminal',
        hint: 'terminal',
      },
      { id: 'space.stop', keys: '⌘.', does: 'stop the turn', hint: 'stop' },
      {
        id: 'space.review',
        keys: 'R',
        does: 'review the changes, grouped',
        hint: 'review',
      },
      {
        id: 'space.ship',
        keys: 'P / ⇧P',
        does: 'open PR / as draft (local folder: merge / keep as branch); push once a PR exists',
        hint: 'ship',
        hintKeys: 'P',
      },
      {
        id: 'space.open-pr',
        keys: 'O',
        does: "open the space's PR",
        hint: 'open PR',
      },
      {
        id: 'space.run',
        keys: '⇧R',
        does: "start / stop the space's run command",
        hint: 'run',
      },
      { id: 'space.archive', keys: '⇧E', does: 'archive', hint: 'archive' },
    ],
  },
];

const BY_ID = new Map(
  COMMANDS.flatMap((s) => s.commands.map((c) => [c.id, c] as const)),
);

export function command(id: string): Command {
  const c = BY_ID.get(id);
  if (!c) throw new Error(`no command ${id}`);
  return c;
}

/** The sections the sheet lists: spaces' only with build mode on. */
export function sheetSections(buildMode: boolean): CommandSection[] {
  return COMMANDS.filter((s) => buildMode || !s.buildMode);
}

/** The setting behind the hints bars (user scope, unset = off). */
export const HINTS_KEY = 'ui.keyboard_hints';

export function hintsShown(store: RootStore): boolean {
  return store.models.settings.get(`user:${HINTS_KEY}`)?.value === true;
}

/** The setting behind the notification island (user scope): `hover` (unset)
 *  is a red dot that opens the list on hover, `always` keeps the list open. */
export const NOTICES_KEY = 'ui.notifications';
export type NoticesMode = 'hover' | 'always';

export function noticesMode(store: RootStore): NoticesMode {
  return store.models.settings.get(`user:${NOTICES_KEY}`)?.value === 'always'
    ? 'always'
    : 'hover';
}

/** One keycap per key of a chord ("⌘ click" stays one). */
export function Keys({ keys }: { keys: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {keys.split(' / ').map((chord, i) => (
        <span key={i} className="inline-flex items-center gap-1">
          {i > 0 && <span className="text-muted">/</span>}
          {chord.split(' ').map((key, j) => (
            <K key={j}>{key}</K>
          ))}
        </span>
      ))}
    </span>
  );
}

/** A hint the page names itself: `[id, label]` overrides the table's
 *  label (`P` says "push" once the space has a PR). */
export type HintRef = string | readonly [string, string];

/** A page's hints bar: its commands, from the table. Hidden (and its room
 *  given back) unless "Show keyboard hints" is on. */
export const CommandHints = observer(function CommandHints({
  ids,
}: {
  ids: readonly (HintRef | false | null | undefined)[];
}) {
  const store = useRootStore();
  if (!hintsShown(store)) return null;
  return (
    <Hints>
      {ids.map((ref) => {
        if (!ref) return null;
        const [id, label] = typeof ref === 'string' ? [ref, null] : ref;
        const c = command(id);
        return (
          <Fragment key={id}>
            {(c.hintKeys ?? c.keys).split(' ').map((k, i) => (
              <K key={i}>{k}</K>
            ))}
            <span className="hint-label">{label ?? c.hint ?? c.does}</span>
          </Fragment>
        );
      })}
    </Hints>
  );
});
