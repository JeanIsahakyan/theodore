/**
 * The agent's `secret_request` (docs/spaces.md "Secrets"): a masked field in
 * the chat while its turn waits. The value goes straight to the keychain
 * ("Save to project") or to memory ("Use once"); it is never in the chat,
 * and the agent only hears "stored as $NAME". A space on another device
 * takes it there, not over the fleet.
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
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  if (!ask) return null;
  const remote = remoteOf(space);
  const send = (save: boolean) => {
    if (!value.trim() || busy) return;
    setBusy(true);
    void api
      .answerSpaceSecret({
        space: space.id,
        question: question.id,
        value,
        save,
      })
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
      className="space-secret flex flex-col gap-2.5 px-4 py-3"
      data-question={question.id}
    >
      <span className="text-xs font-medium text-muted">
        The agent needs a secret
      </span>
      <span className="text-sm">
        <span className="font-mono font-medium">{ask.name}</span> — {ask.reason}
      </span>
      {remote ? (
        <span className="secret-remote text-xs text-muted">
          Enter it on {remote.host_name}: secrets don’t travel between devices.
        </span>
      ) : (
        <>
          <TextField
            value={value}
            onChange={setValue}
            aria-label={`Value for ${ask.name}`}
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
            <span className="text-xs text-muted">
              Kept in your keychain; the agent never sees it.
            </span>
          </div>
        </>
      )}
    </Card>
  );
}
