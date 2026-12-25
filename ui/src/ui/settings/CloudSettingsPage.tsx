/**
 * Settings → Cloud (docs/cloud-spaces.md "Desktop and phone"): the agent
 * tokens cloud spaces run with, the GitHub account they push as, and this
 * month's usage.
 *
 * ```text
 * Claude   Connected · updated Dec 1      [Replace] [Remove]
 * Codex    Not connected                  [Connect]
 *          ┌ API key ▾ ┐ ┌ •••••••• ┐ [Save] [Cancel]
 * GitHub   Linked as @ada                 [Unlink]
 * Usage    2.1 of 40.0 h this month · Pro
 * ```
 *
 * A value goes to the core once, then to the cloud; it is never shown
 * back, kept in the page after saving, or logged.
 */
import { useEffect, useState } from 'react';
import {
  Button,
  Card,
  Input,
  Separator,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { CloudSecretKind, CloudSecretsStatus } from '../../gen/contract';
import { api } from '../../core/api';
import { useRootStore } from '../../stores/context';
import {
  CLOUD_AGENTS,
  SECRET_KIND_LABEL,
  cloudErrorText,
  hours,
  isCloud,
  planLabel,
} from '../fleet/cloud';

const message = (e: unknown): string =>
  cloudErrorText(e instanceof Error ? e.message : String(e));

/** "Dec 1". */
const day = (ms: number) =>
  new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });

/** The secure field for one agent: a kind for Claude, the value, Save. */
function SecretForm({
  agent,
  kinds,
  busy,
  onSave,
  onCancel,
}: {
  agent: string;
  kinds: readonly CloudSecretKind[];
  busy: boolean;
  onSave: (kind: CloudSecretKind, value: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<CloudSecretKind>(kinds[0] ?? 'api_key');
  const [value, setValue] = useState('');
  const save = async () => {
    if (!value.trim()) return;
    // Cleared whatever the answer: a failed save is pasted again.
    const v = value;
    setValue('');
    await onSave(kind, v);
  };
  return (
    <div className="cloud-secret-form flex flex-wrap items-center gap-2 rounded-lg bg-default/50 px-3 py-2">
      {kinds.length > 1 && (
        <ToggleButtonGroup
          size="sm"
          selectionMode="single"
          disallowEmptySelection
          aria-label="Token kind"
          selectedKeys={new Set([kind])}
          onSelectionChange={(keys) => {
            const v = [...keys][0];
            if (v) setKind(String(v) as CloudSecretKind);
          }}
        >
          {kinds.map((k, i) => (
            <ToggleButton key={k} id={k} className="whitespace-nowrap">
              {i > 0 && <ToggleButtonGroup.Separator />}
              {SECRET_KIND_LABEL[k]}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      )}
      <TextField
        value={value}
        onChange={setValue}
        aria-label={`${agent} ${SECRET_KIND_LABEL[kind]}`}
        className="w-72"
      >
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={kind === 'oauth_token' ? 'sk-ant-oat…' : 'Paste the key'}
          className="text-sm"
          onKeyDown={(e) => e.key === 'Enter' && void save()}
        />
      </TextField>
      <Button
        size="sm"
        className="cloud-secret-save"
        isPending={busy}
        isDisabled={!value.trim()}
        onPress={() => void save()}
      >
        Save
      </Button>
      <Button size="sm" variant="ghost" onPress={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

export const CloudSettingsPage = observer(function CloudSettingsPage() {
  const fleet = useRootStore().fleet;
  const offer = fleet.devices.find(isCloud)?.cloud ?? null;
  const [status, setStatus] = useState<CloudSecretsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .cloudSecrets()
      .then((s) => live && setStatus(s))
      .catch((e) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, []);
  const run = async (what: string, op: () => Promise<CloudSecretsStatus>) => {
    setBusy(what);
    setError(null);
    try {
      setStatus(await op());
      setEditing(null);
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <section className="flex flex-col gap-2">
        <Typography.Heading level={6}>Agents</Typography.Heading>
        <span className="text-xs text-muted">
          Cloud spaces run your own Claude, Codex or Gemini. The key or token is
          stored encrypted in Theodore's cloud and goes only to your cloud
          spaces; it's never shown again.
        </span>
        <Card variant="secondary" className="cloud-agents gap-0 p-0">
          {CLOUD_AGENTS.map((a, i) => {
            const stored = status?.agents.find((s) => s.agent === a.id);
            return (
              <div
                key={a.id}
                data-agent={a.id}
                className="cloud-agent flex flex-col gap-2 px-4 py-3"
              >
                {i > 0 && <Separator className="-mt-3 mb-1" />}
                <div className="flex items-center gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-sm font-medium">{a.label}</span>
                    <span className="cloud-agent-state text-xs text-muted">
                      {stored
                        ? `Connected · ${SECRET_KIND_LABEL[stored.kind]} · updated ${day(stored.updated_ms)}`
                        : 'Not connected'}
                    </span>
                  </div>
                  {editing !== a.id && (
                    <div className="flex shrink-0 gap-1">
                      <Button
                        size="sm"
                        variant="tertiary"
                        className="cloud-agent-connect"
                        isDisabled={!status || busy !== null}
                        onPress={() => setEditing(a.id)}
                      >
                        {stored ? 'Replace' : 'Connect'}
                      </Button>
                      {stored && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="cloud-agent-remove"
                          isPending={busy === `remove:${a.id}`}
                          isDisabled={busy !== null}
                          onPress={() =>
                            void run(`remove:${a.id}`, () =>
                              api.cloudSecretRemove(a.id),
                            )
                          }
                        >
                          Remove
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                {editing === a.id && (
                  <SecretForm
                    agent={a.label}
                    kinds={a.kinds}
                    busy={busy === `put:${a.id}`}
                    onCancel={() => setEditing(null)}
                    onSave={(kind, value) =>
                      run(`put:${a.id}`, () =>
                        api.cloudSecretPut({ agent: a.id, kind, value }),
                      )
                    }
                  />
                )}
              </div>
            );
          })}
        </Card>
        {error && (
          <span role="alert" className="cloud-error text-xs text-danger">
            {error}
          </span>
        )}
      </section>
      <Separator />
      <section className="flex flex-col gap-2">
        <Typography.Heading level={6}>GitHub</Typography.Heading>
        <Card
          variant="secondary"
          className="cloud-github flex flex-row items-center gap-3 px-4 py-3"
        >
          <span className="flex-1 text-sm">
            {status?.github_login ? (
              `Linked as @${status.github_login}`
            ) : (
              <span className="text-muted">
                Cloud spaces push as your GitHub account. Linking sends this
                computer's GitHub sign-in once; the cloud keeps only your login.
              </span>
            )}
          </span>
          {status?.github_login ? (
            <Button
              size="sm"
              variant="ghost"
              className="cloud-github-unlink"
              isPending={busy === 'github'}
              isDisabled={busy !== null}
              onPress={() => void run('github', api.cloudGithubUnlink)}
            >
              Unlink
            </Button>
          ) : (
            <Button
              size="sm"
              variant="tertiary"
              className="cloud-github-link"
              isPending={busy === 'github'}
              isDisabled={!status || busy !== null}
              onPress={() => void run('github', api.cloudGithubLink)}
            >
              Link GitHub account
            </Button>
          )}
        </Card>
      </section>
      {offer && (
        <>
          <Separator />
          <section className="flex flex-col gap-2">
            <Typography.Heading level={6}>Usage this month</Typography.Heading>
            <span className="cloud-usage text-sm">
              {offer.minutes_included > 0
                ? `${hours(offer.minutes_used)} of ${hours(offer.minutes_included)} h used`
                : `${hours(offer.minutes_used)} h used`}
              {offer.plan ? ` · ${planLabel(offer.plan)} plan` : ''} ·{' '}
              {offer.running} of {offer.parallel_limit} running
            </span>
          </section>
        </>
      )}
    </>
  );
});
