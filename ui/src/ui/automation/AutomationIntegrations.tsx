/** Settings → Integrations, automation's part (docs/automation.md
 *  "Desktop"): the plan gate, GitHub / Linear / Slack connections, "Run
 *  automation on this computer", and the repos with their settings. The
 *  status is read again whenever the window comes back into focus (after a
 *  connect page in the browser). */
import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  LogoGithub,
  LogoSlack,
  ListCheck,
} from '@gravity-ui/icons';
import { Button, Card, Chip, Separator, Typography } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { AutomationProvider, AutomationRepo } from '../../gen/contract';
import { useRootStore, useUi } from '../../stores/context';
import { PROVIDER_HINT, PROVIDER_NAME } from './automation';
import { AutomationGate, ErrorNote, RowText, Toggle } from './bits';
import { RepoAutomationForm } from './RepoAutomationForm';

const PROVIDERS: AutomationProvider[] = ['github', 'linear', 'slack'];

export function ProviderIcon({ provider }: { provider: string }) {
  const cls = 'size-4 shrink-0';
  if (provider === 'github') return <LogoGithub className={cls} />;
  if (provider === 'slack') return <LogoSlack className={cls} />;
  return <ListCheck className={cls} />;
}

/** Reads the status (and the repos when signed in) now and on every
 *  window focus. */
export function useAutomationRefresh(withSchedules = false): void {
  const a = useRootStore().automation;
  useEffect(() => {
    const load = async () => {
      await a.loadStatus();
      if (!a.signedIn) return;
      await Promise.all([
        a.loadRepos(),
        withSchedules ? a.loadSchedules() : Promise.resolve(),
      ]);
    };
    void load();
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [a, withSchedules]);
}

export const AutomationIntegrations = observer(
  function AutomationIntegrations() {
    const a = useRootStore().automation;
    useAutomationRefresh();
    return (
      <div className="automation-integrations flex flex-col gap-6">
        <AutomationGate>
          <Connections />
          <ThisComputer />
          <Repos />
        </AutomationGate>
        {a.actionError && <ErrorNote error={a.actionError} />}
      </div>
    );
  },
);

const Connections = observer(function Connections() {
  const a = useRootStore().automation;
  const s = a.status!;
  const github = s.identities.find((i) => i.provider === 'github');
  return (
    <section className="flex flex-col gap-2">
      <Typography.Heading level={6}>Automation</Typography.Heading>
      <span className="text-xs text-muted">
        An agent picks up work from these and runs it in the cloud or on your
        computer.
        {github ? (
          <>
            {' '}
            Your GitHub account:{' '}
            <b className="github-identity">@{github.login}</b>.
          </>
        ) : (
          ' Sign in with GitHub once so “@theodore” comments are known to be yours.'
        )}
      </span>
      <Card variant="secondary" className="gap-0 p-0">
        {PROVIDERS.map((p, i) => {
          const conns = s.connections.filter((c) => c.provider === p);
          return (
            <div key={p} className={`provider provider-${p}`}>
              {i > 0 && <Separator />}
              <div className="flex items-center gap-3 px-4 py-3">
                <ProviderIcon provider={p} />
                <RowText title={PROVIDER_NAME[p]} hint={PROVIDER_HINT[p]} />
                <Button
                  size="sm"
                  variant={conns.length ? 'ghost' : 'secondary'}
                  className="connect"
                  isDisabled={a.isBusy(`connect:${p}`)}
                  onPress={() => void a.connect(p)}
                >
                  {conns.length
                    ? p === 'github'
                      ? 'Add an install'
                      : 'Add a workspace'
                    : 'Connect'}
                </Button>
              </div>
              {conns.map((c) => (
                <div
                  key={c.account_id}
                  className="connection flex items-center gap-3 py-2 pl-11 pr-4"
                >
                  <span className="min-w-0 flex-1 truncate text-sm">
                    {c.account_name}
                  </span>
                  <Chip size="sm" variant="soft" color="success">
                    connected
                  </Chip>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="disconnect text-danger"
                    isDisabled={a.isBusy(`disconnect:${p}:${c.account_id}`)}
                    onPress={() => void a.disconnect(p, c.account_id)}
                  >
                    Disconnect
                  </Button>
                </div>
              ))}
            </div>
          );
        })}
      </Card>
    </section>
  );
});

const ThisComputer = observer(function ThisComputer() {
  const store = useRootStore();
  const ui = useUi();
  const a = store.automation;
  const s = a.status!;
  const c = s.computer;
  const busy = a.isBusy('local');
  const noFleet = !c.device_id;
  return (
    <section className="automation-this-computer flex flex-col gap-2">
      <Typography.Heading level={6}>This computer</Typography.Heading>
      <Card variant="secondary" className="gap-0 p-0">
        <div className="flex items-center gap-3 px-4 py-3">
          <Toggle
            label="Run automation on this computer"
            isSelected={c.runs_automation}
            isDisabled={busy || (noFleet && !c.runs_automation)}
            onChange={(on) => void a.setLocal(on)}
          />
          <RowText
            title="Run automation on this computer"
            hint={
              noFleet
                ? 'Turn on Devices first: automation reaches this computer through it.'
                : `Trusts ${s.device?.name ?? 'Theodore Automation'} here with auto mode Edit, and lets the cloud send runs to ${c.name}.`
            }
          />
          {noFleet && (
            <Button
              size="sm"
              variant="ghost"
              onPress={() => ui.go({ name: 'settings', page: 'devices' })}
            >
              Devices…
            </Button>
          )}
        </div>
        {(s.device || c.fingerprint) && <Separator />}
        <div className="grid grid-cols-[10rem_1fr] gap-x-4 gap-y-1 px-4 py-3 text-xs">
          {s.device && (
            <>
              <span className="text-muted">{s.device.name}</span>
              <span className="automation-device-fingerprint font-mono">
                {s.device.fingerprint}
              </span>
            </>
          )}
          {c.fingerprint && (
            <>
              <span className="text-muted">{c.name} (this computer)</span>
              <span className="computer-fingerprint font-mono">
                {c.fingerprint}
              </span>
            </>
          )}
        </div>
        {c.runs_automation && !c.accepts_remote && (
          <span className="px-4 pb-3 text-xs text-warning">
            This computer doesn’t accept spaces from other devices: turn that on
            in Devices, or runs go to the cloud.
          </span>
        )}
        {c.pinned_without_auto && (
          <span className="px-4 pb-3 text-xs text-warning">
            Trusted here, but its auto mode is off: runs would wait for your
            yes. Turn this on again to set it.
          </span>
        )}
      </Card>
    </section>
  );
});

const Repos = observer(function Repos() {
  const a = useRootStore().automation;
  const hasGithub = (a.status?.connections ?? []).some(
    (c) => c.provider === 'github',
  );
  return (
    <section className="automation-repos flex flex-col gap-2">
      <Typography.Heading level={6}>Repos</Typography.Heading>
      {a.reposError && (
        <ErrorNote error={a.reposError} onRetry={() => void a.loadRepos()} />
      )}
      <Card variant="secondary" className="gap-0 p-0">
        {a.repos == null ? (
          <span className="px-4 py-3 text-xs text-muted">Loading…</span>
        ) : a.repos.length === 0 ? (
          <span className="px-4 py-3 text-xs text-muted">
            {hasGithub
              ? 'The GitHub app sees no repos yet: add some to its install.'
              : 'Connect GitHub to pick the repos automation may work on.'}
          </span>
        ) : (
          a.repos.map((r) => <RepoRow key={r.repo} row={r} />)
        )}
      </Card>
      <span className="text-xs text-muted">
        Nothing runs on a repo that’s off. Schedules are in each project’s
        settings, under Automation.
      </span>
    </section>
  );
});

const RepoRow = observer(function RepoRow({ row }: { row: AutomationRepo }) {
  const store = useRootStore();
  const ui = useUi();
  const a = store.automation;
  const [open, setOpen] = useState(false);
  const project = store.models.projects.get(`github:${row.repo}`);
  return (
    <div className="repo-row border-b border-separator last:border-b-0">
      <div className="flex items-center gap-3 px-4 py-2.5">
        <Toggle
          label={`Automation on ${row.repo}`}
          isSelected={row.enabled}
          isDisabled={a.isBusy(`repo:${row.repo}`)}
          onChange={(enabled) =>
            void a.saveRepo({
              repo: row.repo,
              enabled,
              run_on: row.run_on,
              device_id: row.device_id,
              agent: row.agent,
              model: row.model,
              linear_team: row.linear_team,
              slack_channels: row.slack_channels,
            })
          }
        />
        <span className="min-w-0 flex-1 truncate font-mono text-sm">
          {row.repo}
        </span>
        <span className="text-xs text-muted">
          {row.run_on === 'computer_first' ? 'computer first' : 'cloud first'}
        </span>
        {project && (
          <Button
            size="sm"
            variant="ghost"
            onPress={() =>
              ui.go({
                name: 'project-settings',
                project: project.id,
                section: 'automation',
              })
            }
          >
            Schedules…
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          isIconOnly
          aria-label={open ? 'Hide settings' : 'Show settings'}
          className="repo-settings-toggle"
          onPress={() => setOpen((o) => !o)}
        >
          {open ? (
            <ChevronDown className="size-4" />
          ) : (
            <ChevronRight className="size-4" />
          )}
        </Button>
      </div>
      {open && <RepoAutomationForm row={row} />}
    </div>
  );
});
