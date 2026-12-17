/**
 * Above the composer while the message holds something that looks like a
 * secret (docs/spaces.md "Secrets"): the key would go to the model and stay
 * in the chat history. "Store as secret instead" keeps it in the keychain
 * and puts `$NAME` in its place; "Send with the key redacted" lets Theodore
 * do the same as the message goes. "Send raw" sends it as typed, only after
 * a second confirmation, and only in a space on this computer.
 */
import { useMemo, useState } from 'react';
import { Button, Card, Input, TextField } from '@heroui/react';
import { api } from '../../core/api';
import {
  uniqueNames,
  validSecretName,
  withReferences,
  type SecretHit,
} from '../secrets';

export function SecretWarning({
  project,
  space,
  remote,
  text,
  hits,
  canStore,
  onReplace,
  onSendRedacted,
  onSendRaw,
}: {
  project: string;
  space: string;
  /** The space runs on another computer: the value is sealed for it and
   *  stored in that computer's keychain (docs/fleet.md "Secrets"). */
  remote: boolean;
  text: string;
  hits: SecretHit[];
  canStore: boolean;
  onReplace: (text: string) => void;
  /** Send the message: Theodore takes the key out and puts `$NAME` in. */
  onSendRedacted: () => void;
  /** Send it as typed; `undefined` where that isn't possible (a space on
   *  another computer always redacts). */
  onSendRaw?: () => void;
}) {
  const suggested = useMemo(() => uniqueNames(hits), [hits]);
  const [typed, setTyped] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [naming, setNaming] = useState(false);
  const [confirmRaw, setConfirmRaw] = useState(false);
  const names = suggested.map((n, i) => typed[i] ?? n);
  const valid =
    names.every(validSecretName) && new Set(names).size === names.length;
  const kinds = [...new Set(hits.map((h) => h.kind))].join(', ');
  const store = async () => {
    setBusy(true);
    try {
      for (const [i, h] of hits.entries())
        await (remote
          ? api.putSpaceSecret(space, names[i]!, text.slice(h.start, h.end))
          : api.setSecret(
              'project',
              project,
              null,
              names[i]!,
              text.slice(h.start, h.end),
            ));
      onReplace(withReferences(text, hits, names));
    } catch {
      // The failure is toasted; the warning stays.
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      variant="secondary"
      className="secret-warning flex flex-col gap-2 px-3 py-2.5"
      role="alert"
    >
      <span className="text-sm font-medium">
        This looks like a secret ({kinds}).
      </span>
      <span className="text-xs text-muted">
        Sent as is, it goes to the model and stays in this chat’s history.
        Theodore keeps it in your keychain instead and the message gets a $NAME
        the agent can use.
      </span>
      {naming && canStore && (
        <div className="flex flex-col gap-1.5">
          {hits.map((h, i) => (
            <TextField
              key={h.start}
              value={names[i]}
              onChange={(v) =>
                setTyped((t) => ({ ...t, [i]: v.toUpperCase() }))
              }
              aria-label={`Variable name for ${h.kind}`}
            >
              <Input className="secret-name font-mono text-xs" />
            </TextField>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {canStore && (
          <Button
            size="sm"
            variant="primary"
            className="secret-store"
            isPending={busy}
            isDisabled={naming && !valid}
            onPress={() => (naming ? void store() : setNaming(true))}
          >
            {naming ? 'Store and replace' : 'Store as secret instead'}
          </Button>
        )}
        <Button
          size="sm"
          variant="secondary"
          className="secret-send-redacted"
          onPress={onSendRedacted}
        >
          Send with the key redacted
        </Button>
        {onSendRaw && !confirmRaw && (
          <Button
            size="sm"
            variant="tertiary"
            className="secret-send-raw"
            onPress={() => setConfirmRaw(true)}
          >
            Send raw
          </Button>
        )}
      </div>
      {onSendRaw && confirmRaw && (
        <div className="secret-raw-confirm flex flex-col gap-1.5">
          <span className="text-xs text-danger">
            Send the key as typed? The model gets it and it stays in this chat’s
            history. Revoke it afterwards.
          </span>
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="danger-soft"
              className="secret-send-raw-confirm-button"
              onPress={onSendRaw}
            >
              Yes, send raw
            </Button>
            <Button
              size="sm"
              variant="tertiary"
              className="secret-send-raw-cancel"
              onPress={() => setConfirmRaw(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
