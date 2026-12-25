/**
 * The space's queue (docs/spaces.md §8): messages sent while a turn ran,
 * below it in the order they send, each with Edit, Cancel and Send now (into
 * the running turn, or the turn stops and this runs next); a held message
 * also has Send when the space is free.
 */
import { useState } from 'react';
import { Button, TextArea, Tooltip } from '@heroui/react';
import type { ChatMessage, QueuedAction, Space } from '../../gen/contract';
import { api } from '../../core/api';
import { MessageAttachments } from '../attachments';
import {
  fromParent,
  heldReason,
  SEND_NOW_RESTART_TIP,
  SEND_NOW_STEER_TIP,
  sendNowKind,
} from './queue';
import { isSending } from './send';

export function QueuedMessages({
  space,
  queued,
  keyOf = (id) => id,
}: {
  space: Space;
  queued: ChatMessage[];
  /** A message's row key, when it differs from its id. */
  keyOf?: (id: string) => string;
}) {
  if (!queued.length) return null;
  const held = heldReason(space, queued);
  return (
    <div className="space-queue flex flex-col gap-3">
      {held && <span className="text-xs text-warning">{held}</span>}
      {queued.map((m) => (
        <QueuedMessage key={keyOf(m.id)} space={space} m={m} />
      ))}
    </div>
  );
}

function QueuedMessage({ space, m }: { space: Space; m: ChatMessage }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // What you just did shows at once; the core's row catches up, or it undoes.
  const [cancelled, setCancelled] = useState(false);
  const [sendingNow, setSendingNow] = useState(false);
  const [edited, setEdited] = useState<{ from: string; text: string } | null>(
    null,
  );
  const held = !!m.queued?.held;
  const archived = space.status === 'archived';
  const shownText = edited?.from === m.text ? edited.text : m.text;
  const act = (action: QueuedAction) => {
    const draft = editing;
    setBusy(true);
    setEditing(null);
    if (action.kind === 'cancel') setCancelled(true);
    if (action.kind === 'send' || action.kind === 'send_now')
      setSendingNow(true);
    if (action.kind === 'edit') setEdited({ from: m.text, text: action.text });
    void api
      .spaceQueued({ space: space.id, message: m.id, action })
      .catch(() => {
        setCancelled(false);
        setSendingNow(false);
        setEdited(null);
        setEditing(draft);
      })
      .finally(() => setBusy(false));
  };
  const save = () => {
    const text = editing?.trim() ?? '';
    if (text === m.text) setEditing(null);
    else act({ kind: 'edit', text });
  };
  if (cancelled) return null;
  // A mirrored space's queue is its host's: Send now and Cancel go there,
  // Edit is changed there.
  const host = space.remote?.host_name;
  const actionable = !isSending(m);
  return (
    <div className="queued-message flex flex-col gap-1 opacity-70">
      <span className="flex items-center gap-1.5 text-xs text-muted">
        {fromParent(m) ? 'from parent space' : 'you'}
        <span className="rounded-full bg-default px-1.5 text-[11px]">
          {host
            ? `${held ? 'held' : 'queued'} on ${host}`
            : sendingNow || !actionable
              ? 'sending'
              : held
                ? 'held'
                : 'queued'}
        </span>
        <span className="flex-1" />
        {editing === null && !archived && actionable && (
          <>
            {space.status === 'running' && (
              <Tooltip>
                <Tooltip.Trigger>
                  <Button
                    size="sm"
                    variant="tertiary"
                    className="h-6 px-2 text-xs"
                    isDisabled={busy}
                    onPress={() => act({ kind: 'send_now' })}
                  >
                    Send now
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content>
                  {sendNowKind(space, m) === 'steer'
                    ? SEND_NOW_STEER_TIP
                    : SEND_NOW_RESTART_TIP}
                </Tooltip.Content>
              </Tooltip>
            )}
            {space.status !== 'running' && (
              <Button
                size="sm"
                variant="tertiary"
                className="h-6 px-2 text-xs"
                isDisabled={busy}
                onPress={() => act({ kind: 'send' })}
              >
                Send
              </Button>
            )}
            {!host && (
              <Button
                size="sm"
                variant="tertiary"
                className="h-6 px-2 text-xs"
                isDisabled={busy}
                onPress={() => setEditing(shownText)}
              >
                Edit
              </Button>
            )}
          </>
        )}
        {editing === null && actionable && (
          <Button
            size="sm"
            variant="tertiary"
            className="h-6 px-2 text-xs"
            isDisabled={busy}
            onPress={() => act({ kind: 'cancel' })}
          >
            Cancel
          </Button>
        )}
      </span>
      {editing === null ? (
        <span className="whitespace-pre-wrap text-sm leading-relaxed">
          {shownText}
        </span>
      ) : (
        <div className="flex flex-col gap-1.5">
          <TextArea
            aria-label="Edit queued message"
            rows={2}
            fullWidth
            autoFocus
            value={editing}
            className="text-sm"
            onChange={(e) => setEditing(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                save();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                setEditing(null);
              }
            }}
          />
          <span className="flex justify-end gap-1.5">
            <Button
              size="sm"
              variant="tertiary"
              className="h-6 px-2 text-xs"
              onPress={() => setEditing(null)}
            >
              Discard
            </Button>
            <Button
              size="sm"
              className="h-6 px-2 text-xs"
              isDisabled={busy || (!editing.trim() && !m.attachments?.length)}
              onPress={save}
            >
              Save
            </Button>
          </span>
        </div>
      )}
      <MessageAttachments attachments={m.attachments} />
    </div>
  );
}
