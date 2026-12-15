/** The update as one item of the notification island: found and
 *  downloading, then installed with "Restart to update" (docs/releasing.md).
 *  The running app is still the old build until it restarts;
 *  `install_update` pauses the running agents (they resume after the restart) and restarts; a host
 *  write still queued holds it off, so the item says why and asks again
 *  every few seconds until it goes (or the user cancels). With agents
 *  running it says so before the click. */
import { ArrowRotateRight } from '@gravity-ui/icons';
import { useEffect, useState } from 'react';
import { api } from '../../core/api';
import type { Space, UpdateInfo } from '../../gen/contract';
import { Btn } from '../bits';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** How often a waiting restart asks again whether Theodore is idle. */
export const RESTART_POLL_MS = 5000;

/** Agents at work on this computer: what a restart pauses and resumes
 *  (docs/spaces.md §7 "Restart with turns running"). */
export function runningAgents(spaces: readonly Space[]): number {
  return spaces.filter((s) => !s.remote && s.status === 'running').length;
}

/** "3 agents will pause and resume after the update"; `null` with none. */
export function pauseWarning(running: number): string | null {
  if (running === 0) return null;
  return `${plural(running, 'agent')} will pause and resume after the update`;
}

/** The waiting line: pausing agents, or a host write still queued. */
export function waitingText(running: number): string {
  return running > 0
    ? `Pausing ${plural(running, 'agent')}… they resume after the update`
    : 'Restarts once pending GitHub actions finish';
}

/** The update's title in the island's summary and list: found and
 *  downloading, or installed and waiting for a restart. */
export function updateTitle(update: UpdateInfo): string {
  return update.downloaded
    ? `Theodore ${update.version} is installed`
    : `Downloading Theodore ${update.version}…`;
}

/** Restart / waiting state, shared by the collapsed pill and the list row. */
export function useRestart(): {
  waiting: boolean;
  restart: () => void;
  cancel: () => void;
} {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(
      () => void api.installUpdate().catch(() => {}),
      RESTART_POLL_MS,
    );
    return () => clearInterval(id);
  }, [waiting]);
  return {
    waiting,
    restart: () =>
      void api
        .installUpdate()
        // Still here: the app was busy, so the restart waits.
        .then(() => setWaiting(true))
        .catch(() => {
          // shown by api.ts
        }),
    cancel: () => setWaiting(false),
  };
}

/** The update's text and its one action. */
export function UpdateBody({
  update,
  running,
  restart,
}: {
  update: UpdateInfo;
  running: number;
  restart: ReturnType<typeof useRestart>;
}) {
  const warning = pauseWarning(running);
  if (!update.downloaded) {
    // Found: the shell is downloading it; the restart comes once it's in.
    return (
      <span className="update-downloading flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate">
          Theodore <span className="font-medium">{update.version}</span> is
          available
        </span>
        <span className="truncate text-xs text-muted">Downloading…</span>
      </span>
    );
  }
  return (
    <>
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        {restart.waiting ? (
          <span className="update-waiting text-muted">
            {waitingText(running)}
          </span>
        ) : (
          <>
            <span className="truncate">
              Theodore <span className="font-medium">{update.version}</span> is
              installed
            </span>
            {warning && (
              <span className="update-pause-warning truncate text-xs text-muted">
                {warning}
              </span>
            )}
          </>
        )}
      </span>
      {restart.waiting ? (
        <Btn
          tone="ghost"
          className="h-7 shrink-0 rounded-full"
          onPress={restart.cancel}
        >
          Cancel
        </Btn>
      ) : (
        <Btn
          tone="primary"
          icon={<ArrowRotateRight />}
          className="h-7 shrink-0 rounded-full"
          onPress={restart.restart}
        >
          Restart to update
        </Btn>
      )}
    </>
  );
}
