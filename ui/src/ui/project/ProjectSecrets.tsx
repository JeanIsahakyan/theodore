/**
 * Project settings → Secrets (docs/spaces.md "Secrets"): the names of the
 * secrets that reach this project's spaces, in three scopes, never their
 * values. Each is an environment variable; a space's own beats the
 * project's, which beats a global one of the same name. Replace takes a new
 * value, Delete drops it from the keychain.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { Button, Card, Input, TextField } from '@heroui/react';
import type { Project, SecretScope } from '../../gen/contract';
import { api } from '../../core/api';
import { useRootStore } from '../../stores/context';
import { noteSecretNames, validSecretName } from '../secrets';
import { spaceTitle } from '../space/spaces';
import { Spinner } from '../bits';

/** One stored secret as listed: where it applies, never its value. */
interface Row {
  scope: SecretScope;
  /** The space of a space-scoped one. */
  space: string | null;
  name: string;
}

const key = (r: Pick<Row, 'scope' | 'space' | 'name'>) =>
  `${r.scope}:${r.space ?? ''}:${r.name}`;

/** The add form's choice: a scope, and the space for the space scope. */
type Target = { scope: SecretScope; space: string | null };

export const ProjectSecrets = observer(function ProjectSecrets({
  project,
}: {
  project: Project;
}) {
  const store = useRootStore();
  const spaces = store.models.spaces
    .all()
    .filter((s) => s.project === project.id && s.status !== 'archived');
  const spaceIds = spaces.map((s) => s.id).join(',');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState<Target>({
    scope: 'project',
    space: null,
  });
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const base = await api.listSecrets(project.id, null);
      const own = await Promise.all(
        spaceIds
          .split(',')
          .filter(Boolean)
          .map((id) =>
            api
              .listSecrets(project.id, id)
              .then((l) =>
                l
                  .filter((e) => e.scope === 'space')
                  .map((e): Row => ({ ...e, space: id })),
              )
              .catch(() => [] as Row[]),
          ),
      );
      const next: Row[] = [
        ...base.map((e): Row => ({ ...e, space: null })),
        ...own.flat(),
      ];
      noteSecretNames(next.map((r) => r.name));
      setRows(next);
    } catch {
      setRows([]);
    }
  }, [project.id, spaceIds]);
  useEffect(() => {
    void load();
  }, [load]);

  const done = () => {
    setEditing(null);
    setAdding(false);
    setName('');
  };
  const save = (secret: string, at: Target) => {
    if (!value.trim() || !validSecretName(secret)) return;
    setBusy(true);
    void api
      .setSecret(at.scope, project.id, at.space, secret, value)
      .then(() => {
        done();
        return load();
      })
      .catch(() => {})
      .finally(() => {
        // The value never outlives the field.
        setValue('');
        setBusy(false);
      });
  };
  const remove = (r: Row) =>
    void api
      .deleteSecret(r.scope, project.id, r.space, r.name)
      .then(load)
      .catch(() => {});

  const titleOf = useMemo(() => {
    const byId = new Map(spaces.map((s) => [s.id, spaceTitle(s)]));
    return (id: string | null) => (id && byId.get(id)) || 'a space';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceIds]);

  if (!rows) return <Spinner />;
  const field = (secret: string, at: Target, label: string) => (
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
          onKeyDown={(e) => e.key === 'Enter' && save(secret, at)}
        />
      </TextField>
      <Button
        size="sm"
        variant="primary"
        className="secret-save"
        isPending={busy}
        isDisabled={!value.trim() || !validSecretName(secret)}
        onPress={() => save(secret, at)}
      >
        Save
      </Button>
      <Button
        size="sm"
        variant="tertiary"
        onPress={() => {
          done();
          setValue('');
        }}
      >
        Cancel
      </Button>
    </div>
  );
  const section = (title: string, hint: string, list: Row[]) =>
    list.length === 0 ? null : (
      <div className="secret-section flex flex-col" data-title={title}>
        <div className="flex flex-col px-4 pb-1 pt-2.5">
          <span className="text-xs font-medium uppercase tracking-wide text-muted">
            {title}
          </span>
          <span className="text-xs text-muted">{hint}</span>
        </div>
        {list.map((r) => (
          <div
            key={key(r)}
            className="secret-row flex flex-col gap-2 px-4 py-2.5"
            data-scope={r.scope}
          >
            <div className="flex items-center gap-2">
              <span className="secret-name flex-1 font-mono text-sm">
                {r.name}
              </span>
              {r.scope === 'space' && (
                <span className="secret-where truncate text-xs text-muted">
                  {titleOf(r.space)}
                </span>
              )}
              <Button
                size="sm"
                variant="tertiary"
                className="secret-replace"
                onPress={() => {
                  setEditing(key(r));
                  setAdding(false);
                  setValue('');
                }}
              >
                Replace
              </Button>
              <Button
                size="sm"
                variant="danger-soft"
                className="secret-delete"
                onPress={() => remove(r)}
              >
                Delete
              </Button>
            </div>
            {editing === key(r) &&
              field(r.name, { scope: r.scope, space: r.space }, r.name)}
          </div>
        ))}
      </div>
    );
  const of = (scope: SecretScope) => rows.filter((r) => r.scope === scope);
  const choice =
    target.scope === 'space' ? `space:${target.space}` : target.scope;
  return (
    <div className="project-secrets flex flex-col gap-3">
      <Card
        variant="secondary"
        className="flex flex-col divide-y divide-separator p-0"
      >
        {rows.length === 0 && (
          <span className="secrets-empty px-4 py-3 text-sm text-muted">
            No secrets yet. An agent asks for one with a secure field, or add
            one below.
          </span>
        )}
        {section(
          'Spaces',
          'Only that space. Beats the project’s and a global one.',
          of('space'),
        )}
        {section(
          'This project',
          'Every space of the project. Beats a global one.',
          of('project'),
        )}
        {section('Global', 'Every space of every project.', of('global'))}
      </Card>
      {adding ? (
        <div className="flex flex-col gap-2">
          <select
            className="secret-scope rounded-lg bg-default px-2 py-1.5 text-sm"
            aria-label="Scope"
            value={choice}
            onChange={(e) => {
              const v = e.target.value;
              setTarget(
                v.startsWith('space:')
                  ? { scope: 'space', space: v.slice('space:'.length) }
                  : { scope: v as SecretScope, space: null },
              );
            }}
          >
            <option value="project">This project</option>
            <option value="global">Global (every project)</option>
            {spaces.map((s) => (
              <option key={s.id} value={`space:${s.id}`}>
                Space: {spaceTitle(s)}
              </option>
            ))}
          </select>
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
          {field(name, target, 'the new secret')}
        </div>
      ) : (
        <div>
          <Button
            size="sm"
            variant="secondary"
            className="secret-add"
            onPress={() => {
              setAdding(true);
              setEditing(null);
              setValue('');
            }}
          >
            Add a secret
          </Button>
        </div>
      )}
      <span className="text-xs text-muted">
        Values live in your keychain and are never shown; in the agent’s output
        they read ••••$NAME. Spaces get them as environment variables — for a
        tool that reads its key from stdin, pipe it:{' '}
        <code>printf %s &quot;$NAME&quot; | tool</code>.
      </span>
    </div>
  );
});
