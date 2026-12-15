/**
 * The agent's `secret_request` (docs/spaces.md "Secrets"): a masked field in
 * the chat while its turn waits. The value goes straight to the keychain
 * ("Save to project") or to memory ("Use once"); it is never in the chat,
 * and the agent only hears "stored as $NAME". A space on another device
 * takes it too: the value is sealed for that computer's device key and the
 * cloud only relays ciphertext (docs/fleet.md "Secrets").
 */
import { useState } from 'react';
import { Button, Card, Input, TextField } from '@heroui/react';
import type { Space, SpaceQuestion } from '../../gen/contract';
import { api } from '../../core/api';
import { remoteOf } from './spaces';

export function SecretCard({
  space,
  question,
}: {
  space: Space;
  question: SpaceQuestion;
}) {
  const ask = question.secret;
  if (!ask) return null;
  const remote = remoteOf(space);
  return (
    <SecretForm
      name={ask.name}
      reason={ask.reason}
      questionId={question.id}
      host={remote?.host_name}
      onSend={(value, save) =>
        api.answerSpaceSecret({
          space: space.id,
          question: question.id,
          value,
          save,
        })
      }
    />
  );
}

/** The masked field and its two buttons, for a local card and for a card of
 *  a space on another device (the value is sealed for that device's key
 *  before it leaves this one). */
export function SecretForm({
  name,
  reason,
  questionId,
  host,
  onSend,
  className = '',
}: {
  name: string;
  reason: string;
  questionId: string;
  /** The computer the space runs on, when it isn't this one. */
  host?: string;
  onSend: (value: string, save: boolean) => Promise<unknown>;
  className?: string;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const send = (save: boolean) => {
    if (!value.trim() || busy) return;
    setBusy(true);
    void onSend(value, save)
      // Gone from the field either way: a failure asks again.
      .catch(() => {})
      .finally(() => {
        setValue('');
        setBusy(false);
      });
  };
  return (
    <Card
      variant="secondary"
      className={`space-secret flex flex-col gap-2.5 px-4 py-3 ${className}`}
      data-question={questionId}
    >
      <span className="text-xs font-medium text-muted">
        The agent needs a secret
      </span>
      <span className="text-sm">
        <span className="font-mono font-medium">{name}</span> — {reason}
      </span>
      <TextField
        value={value}
        onChange={setValue}
        aria-label={`Value for ${name}`}
      >
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="secret-input font-mono text-sm"
          placeholder="Paste the value"
          onKeyDown={(e) => e.key === 'Enter' && send(true)}
        />
      </TextField>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="primary"
          className="secret-save"
          isDisabled={!value.trim()}
          isPending={busy}
          onPress={() => send(true)}
        >
          Save to project
        </Button>
        <Button
          size="sm"
          variant="tertiary"
          className="secret-once"
          isDisabled={!value.trim()}
          isPending={busy}
          onPress={() => send(false)}
        >
          Use once
        </Button>
        <span className="secret-note text-xs text-muted">
          {host
            ? `Sealed for ${host} before it leaves this device; kept in its keychain, never shown to the agent.`
            : 'Kept in your keychain; the agent never sees it.'}
        </span>
      </div>
    </Card>
  );
}
