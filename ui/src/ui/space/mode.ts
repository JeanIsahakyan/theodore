/** Build mode against the live store: on/off, Labs visibility, and the
 *  "turn done" notices. No React, so `RootStore` can start the watcher. */
import { reaction, when } from 'mobx';
import type { PrId, Space } from '../../gen/contract';
import {
  OPEN_SPACE_EVENT,
  notifySpace,
  setBadge,
  takePendingSpace,
} from '../../core/native';
import { getTransport } from '../../core/transport';
import { FEATURES } from '../../features';
import type { RootStore } from '../../stores/RootStore';
import { spaceSeen } from './seen';
import {
  buildModeOn,
  labsVisible,
  nativeNotice,
  notifyOn,
  questionAsked,
  spaceOfReview,
  spaceNotice,
  spaceTitle,
  waitingSpaces,
} from './spaces';

export function isBuildMode(store: RootStore): boolean {
  return buildModeOn(FEATURES.buildMode, store.models.settings.all());
}

export function isLabsVisible(store: RootStore): boolean {
  return labsVisible(FEATURES.buildMode, store.models.settings.all());
}

/** Whether you can see the window at all (not just the app's tab). */
export const windowFocused = () =>
  typeof document === 'undefined' || document.hasFocus();

/** What a space link to a space this computer doesn't have says
 *  (docs/spaces.md §6 "PR body"): the link names a space on another of
 *  your computers, or one archived and gone. */
export const SPACE_NOT_HERE =
  "This space isn't on this computer. Open the link on the computer that runs it, or in the web app.";

/** How long a link that launched the app waits for the first sync to
 *  bring the space's row before it is called missing. */
const LAUNCH_LINK_WAIT_MS = 10_000;

/** A click on a space's notification, or a space link (`theodore://space/<id>`,
 *  the website's `/s/<id>` page): the shell brought the window forward,
 *  open the space. `opened` runs after it did. A space that isn't here is
 *  said so, not ignored. */
export function openSpaceOnClick(
  store: RootStore,
  opened: () => void = () => {},
): () => void {
  let off: (() => void) | null = null;
  let offPending: (() => void) | null = null;
  let cancelled = false;
  const open = (id: string) => {
    store.ui.go({ name: 'space', id });
    opened();
  };
  const notHere = () =>
    store.notify({ kind: 'info', warn: true, title: SPACE_NOT_HERE });
  void getTransport()
    .listen<string>(OPEN_SPACE_EVENT, (id) => {
      if (!isBuildMode(store)) return;
      if (!store.models.spaces.get(id)) {
        notHere();
        return;
      }
      open(id);
    })
    .then((un) => {
      if (cancelled) {
        un();
        return null;
      }
      off = un;
      return takePendingSpace();
    })
    .then((id) => {
      if (!id || cancelled) return;
      // A link that launched the app: its row comes with the first sync.
      offPending = when(
        () => !!store.models.spaces.get(id) && isBuildMode(store),
        () => open(id),
        {
          timeout: LAUNCH_LINK_WAIT_MS,
          onError: () => {
            if (!cancelled && isBuildMode(store)) notHere();
          },
        },
      );
    })
    .catch(() => {});
  return () => {
    cancelled = true;
    off?.();
    offPending?.();
  };
}

/** A finished turn: an island item for a space you're not looking at,
 *  and — with the window in the background and `spaces.notify` on — a
 *  system notification (the shell keeps one per space, the newest);
 *  clicking it opens the space. Where the shell can't report the click (a
 *  dev run, outside macOS), coming back to the window opens the space the
 *  last notification was about instead. Opening a space, or answering its
 *  question, clears its items. The dock badge counts the spaces waiting
 *  for you. */
export function watchSpaceTurns(store: RootStore): () => void {
  let prev = new Map<string, Space>();
  /** The space the last background notification was about, when its
   *  click can't be reported: the next window focus opens it. */
  let pending: string | null = null;

  const turns = reaction(
    () => store.models.spaces.all().map((s) => ({ ...s })),
    (spaces) => {
      if (isBuildMode(store)) {
        for (const s of spaces) {
          const before = prev.get(s.id);
          const away = !windowFocused();
          // Answered (here or elsewhere): its question item goes.
          if (before?.question && !s.question) {
            store.island.dismissSpace(s.id, 'question');
          }
          const asked = questionAsked(before, s);
          const native = asked ?? nativeNotice(before, s);
          if (native && away && notifyOn(store.models.settings.all())) {
            const id = s.id;
            void notifySpace(id, native.title, native.body)
              .catch(() => false)
              .then((clicks) => {
                pending = clicks ? null : id;
              });
          }
          const notice = spaceNotice(before, s);
          if (!notice) continue;
          const open = () => store.ui.go({ name: 'space', id: s.id });
          store.notify({
            ...notice,
            space: s.id,
            action: {
              label: notice.kind === 'question' ? 'Answer' : 'Open',
              onAction: open,
            },
          });
        }
      }
      prev = new Map(spaces.map((s) => [s.id, s]));
    },
  );

  /** The space on screen with the window focused: its items have been
   *  seen. */
  const seenNow = () => {
    const r = store.ui.route;
    if (r.name === 'space' && windowFocused()) store.island.dismissSpace(r.id);
  };
  const route = reaction(() => store.ui.route, seenNow);

  const onFocus = () => {
    seenNow();
    const id = pending;
    pending = null;
    if (id && store.models.spaces.get(id) && isBuildMode(store)) {
      store.ui.go({ name: 'space', id });
    }
  };
  if (typeof window !== 'undefined') window.addEventListener('focus', onFocus);
  const offClick = openSpaceOnClick(store, () => {
    pending = null;
  });

  const badge = reaction(
    () =>
      isBuildMode(store)
        ? waitingSpaces(store.models.spaces.all(), (id) => spaceSeen.get(id))
        : 0,
    (n) => void setBadge(n).catch(() => {}),
    { fireImmediately: true },
  );

  return () => {
    turns();
    route();
    badge();
    offClick();
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onFocus);
    }
  };
}

/** A review's title, or — for a space's own review, whose row title is the
 *  branch slug — the space's title (what was asked for). */
export function reviewTitle(
  store: RootStore,
  pr: PrId,
  fallback: string,
): string {
  const space = spaceOfReview(store.models.spaces.all(), pr);
  return space && space.review_pr === pr ? spaceTitle(space) : fallback;
}
