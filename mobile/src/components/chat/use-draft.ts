/**
 * One composer's draft (docs/mobile.md "Drafts"): its text kept per key in
 * `src/state/drafts.ts` (restored at once when the screen opens, synced to
 * your other devices), its focus, and the hint for a newer draft that came
 * while you were typing.
 *
 * ```text
 * value / setText ─▶ the key's record      clear() ─▶ emptied, the clearing put at once
 * onFocus / onBlur ─▶ a newer draft from elsewhere waits (hint) / is taken on blur
 * hint {from} ─▶ "Newer draft from <name> · Use" ─▶ use() replaces the text
 * ```
 */
import { useCallback, useEffect } from 'react';
import {
  acceptPendingDraft,
  clearDraft,
  focusDraft,
  selectDraftText,
  selectPendingDraft,
  setDraftText,
  useDrafts,
} from '../../state/drafts';

export interface Draft {
  text: string;
  setText: (text: string) => void;
  /** Sent: emptied here and on your other devices. */
  clear: () => void;
  onFocus: () => void;
  onBlur: () => void;
  /** A newer draft from another device while this field is focused. */
  hint: { from: string } | null;
  /** Take that newer draft. */
  use: () => void;
}

/** The hint's words. */
export const draftHintText = (from: string): string =>
  `Newer draft from ${from || 'another device'}`;

export function useDraft(key: string): Draft {
  const text = useDrafts(selectDraftText(key));
  const pending = useDrafts(selectPendingDraft(key));
  const setText = useCallback((t: string) => setDraftText(key, t), [key]);
  const clear = useCallback(() => clearDraft(key), [key]);
  const onFocus = useCallback(() => focusDraft(key, true), [key]);
  const onBlur = useCallback(() => focusDraft(key, false), [key]);
  const use = useCallback(() => acceptPendingDraft(key), [key]);
  // Leaving the screen lets go of the keyboard.
  useEffect(() => () => focusDraft(key, false), [key]);
  return {
    text,
    setText,
    clear,
    onFocus,
    onBlur,
    hint: pending ? { from: pending.from } : null,
    use,
  };
}
