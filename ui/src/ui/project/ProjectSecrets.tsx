/**
 * Project settings → Secrets (docs/spaces.md "Secrets"): the names of the
 * secrets saved for this project, never their values. Each is an environment
 * variable in the project's spaces; Replace takes a new value, Delete drops
 * it from the keychain.
 */
import { useCallback, useEffect, useState } from 'react';
import { Button, Card, Input, TextField } from '@heroui/react';
import type { Project } from '../../gen/contract';
import { api } from '../../core/api';
import { validSecretName } from '../secrets';
import { Spinner } from '../bits';

export function ProjectSecrets({ project }: { project: Project }) {
  const [names, setNames] = useState<string[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    () =>
      api
        .listProjectSecrets(project.id)
        .then(setNames)
        .catch(() => setNames([])),
    [project.id],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const save = (secret: string) => {
    if (!value.trim() || !validSecretName(secret)) return;
    setBusy(true);
    void api
      .setProjectSecret(project.id, secret, value)
      .then(() => {
        setEditing(null);
        setName('');
        return load();
      })
      .catch(() => {})
      .finally(() => {
        // The value never outlives the field.
        setValue('');
        setBusy(false);
      });
  };
  const remove = (secret: string) =>
    void api
      .deleteProjectSecret(project.id, secret)
      .then(load)
      .catch(() => {});

  if (!names) return <Spinner />;
  const field = (secret: string, label: string) => (
    <div className="flex items-center gap-2">
      <TextField
        value={value}
        onChange={setValue}
        aria-label={`New value for ${label}`}
        className="flex-1"
      >
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="secret-value font-mono text-sm"
          placeholder="Paste the value"
          onKeyDown={(e) => e.key === 'Enter' && save(secret)}
        />
      </TextField>
      <Button
        size="sm"
        variant="primary"
        className="secret-save"
        isPending={busy}
        isDisabled={!value.trim() || !validSecretName(secret)}
        onPress={() => save(secret)}
      >
        Save
      </Button>
      <Button
        size="sm"
        variant="tertiary"
        onPress={() => {
          setEditing(null);
          setName('');
          setValue('');
        }}
      >
        Cancel
      </Button>
    </div>
  );
  return (
    <div className="project-secrets flex flex-col gap-3">
      <Card
        variant="secondary"
        className="flex flex-col divide-y divide-separator p-0"
      >
        {names.length === 0 && (
          <span className="secrets-empty px-4 py-3 text-sm text-muted">
            No secrets yet. An agent asks for one with a secure field, or add
            one below.
          </span>
        )}
        {names.map((n) => (
          <div key={n} className="secret-row flex flex-col gap-2 px-4 py-2.5">
            <div className="flex items-center gap-2">
              <span className="secret-name flex-1 font-mono text-sm">{n}</span>
              <Button
                size="sm"
                variant="tertiary"
                className="secret-replace"
                onPress={() => {
                  setEditing(n);
                  setValue('');
                }}
              >
                Replace
              </Button>
              <Button
                size="sm"
                variant="danger-soft"
                className="secret-delete"
                onPress={() => remove(n)}
              >
                Delete
              </Button>
            </div>
            {editing === n && field(n, n)}
          </div>
        ))}
      </Card>
      {editing === '' ? (
        <div className="flex flex-col gap-2">
          <TextField
            value={name}
            onChange={(v) => setName(v.toUpperCase())}
            aria-label="Variable name"
          >
            <Input
              className="secret-new-name font-mono text-sm"
              placeholder="STRIPE_API_KEY"
            />
          </TextField>
          {field(name, 'the new secret')}
        </div>
      ) : (
        <div>
          <Button
            size="sm"
            variant="secondary"
            className="secret-add"
            onPress={() => {
              setEditing('');
              setValue('');
            }}
          >
            Add a secret
          </Button>
        </div>
      )}
      <span className="text-xs text-muted">
        Values live in your keychain and are never shown. Spaces of this project
        get them as environment variables.
      </span>
    </div>
  );
}
