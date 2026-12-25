/** Settings → Automation runs: what automation started, newest first, read
 *  every few seconds while the page is open and the window visible. Each
 *  row: where it came from, the issue / PR, its status, where it runs, the
 *  space (opened here when it's local or mirrored), Stop. */
import { useEffect } from 'react';
import { ArrowUpRightFromSquare, Calendar } from '@gravity-ui/icons';
import { Button, Card, Chip } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { AutomationRun } from '../../gen/contract';
import { openExternal } from '../../core/openExternal';
import { useRootStore, useUi } from '../../stores/context';
import type { RootStore } from '../../stores/RootStore';
import {
  SOURCE_NAME,
  STATUS_COLOR,
  STATUS_LABEL,
  agoWords,
  isLive,
  runErrorSentence,
} from './automation';
import { ProviderIcon } from './AutomationIntegrations';
import { AutomationGate, ErrorNote } from './bits';

/** How often the list is read while visible. */
export const RUNS_POLL_MS = 5000;

/** The local space a run's space is here as: mirrored (its row's id is
 *  the fleet id) or hosted by this computer. */
export function runSpaceHere(
  store: RootStore,
  run: AutomationRun,
): string | null {
  if (run.space && store.models.spaces.get(run.space)) return run.space;
  if (run.local_space && store.models.spaces.get(run.local_space))
    return run.local_space;
  return null;
}

/** Reads the runs now and every `RUNS_POLL_MS` while the document is
 *  visible; stops on unmount. */
export function useRunsPolling(): void {
  const a = useRootStore().automation;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let live = true;
    const tick = async () => {
      if (!live) return;
      if (document.visibilityState !== 'hidden' && a.signedIn)
        await a.loadRuns();
      if (live) timer = setTimeout(() => void tick(), RUNS_POLL_MS);
    };
    void a.loadStatus().then(tick);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && a.signedIn)
        void a.loadRuns();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [a]);
}

export const AutomationRunsPage = observer(function AutomationRunsPage() {
  const a = useRootStore().automation;
  useRunsPolling();
  return (
    <div className="automation-runs flex flex-col gap-4">
      <AutomationGate>
        {a.runsError && (
          <ErrorNote error={a.runsError} onRetry={() => void a.loadRuns()} />
        )}
        <Card variant="secondary" className="gap-0 p-0">
          {a.runs == null ? (
            <span className="px-4 py-3 text-xs text-muted">Loading…</span>
          ) : a.runs.length === 0 ? (
            <span className="runs-empty px-4 py-3 text-xs text-muted">
              No runs yet. Comment “@theodore fix it” on an issue of a repo
              that’s on, or add a schedule.
            </span>
          ) : (
            a.runs.map((r) => <RunRow key={r.id} run={r} />)
          )}
        </Card>
      </AutomationGate>
      {a.actionError && <ErrorNote error={a.actionError} />}
    </div>
  );
});

const RunRow = observer(function RunRow({ run }: { run: AutomationRun }) {
  const store = useRootStore();
  const ui = useUi();
  const a = store.automation;
  const here = runSpaceHere(store, run);
  return (
    <div
      className={`run-row run-${run.status} flex items-start gap-3 border-b border-separator px-4 py-3 last:border-b-0`}
    >
      <span className="mt-0.5 text-muted" title={SOURCE_NAME[run.provider]}>
        {run.provider === 'schedule' ? (
          <Calendar className="size-4" />
        ) : (
          <ProviderIcon provider={run.provider} />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <button
          type="button"
          className="run-title min-w-0 truncate text-left text-sm font-medium hover:underline"
          title={run.url}
          onClick={() => openExternal(run.url)}
        >
          {run.title || run.url}
        </button>
        <span className="text-xs text-muted">
          {run.repo}
          {run.device && (
            <>
              {' · '}
              {run.device.kind === 'cloud'
                ? 'in the cloud'
                : `on ${run.device.name}`}
            </>
          )}
          {' · '}
          {agoWords(run.updated_ms)}
        </span>
        {run.error && (
          <span className="run-error text-xs text-danger">
            {runErrorSentence(run.error)}{' '}
            <span className="font-mono text-muted">{run.error}</span>
          </span>
        )}
      </div>
      <Chip
        size="sm"
        variant="soft"
        color={STATUS_COLOR[run.status]}
        className="run-status shrink-0"
      >
        {STATUS_LABEL[run.status]}
      </Chip>
      {run.pr_url && (
        <Button
          size="sm"
          variant="ghost"
          className="run-pr gap-1"
          onPress={() => openExternal(run.pr_url!)}
        >
          PR <ArrowUpRightFromSquare className="size-3" />
        </Button>
      )}
      {here && (
        <Button
          size="sm"
          variant="ghost"
          className="run-open-space"
          onPress={() => ui.go({ name: 'space', id: here })}
        >
          Open space
        </Button>
      )}
      {isLive(run) && (
        <Button
          size="sm"
          variant="ghost"
          className="run-stop text-danger"
          isDisabled={a.isBusy(`stop:${run.id}`)}
          onPress={() => void a.stopRun(run.id)}
        >
          Stop
        </Button>
      )}
    </div>
  );
});
