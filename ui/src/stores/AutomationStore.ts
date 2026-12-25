/**
 * Automation in memory (docs/automation.md "Desktop"): the cloud's status
 * (plan, connections, the automation device, this computer), the repos and
 * their settings, the schedules and the latest runs. Read on demand by the
 * pages that show them (Settings → Integrations, Automation runs, a
 * project's Automation section); never synced. Every failure is kept as
 * `{code, message}` next to what it failed to load or change, for the page
 * to say in place.
 */
import { makeAutoObservable, observable, runInAction } from 'mobx';
import type {
  AutomationProvider,
  AutomationRepo,
  AutomationRepoRequest,
  AutomationRun,
  AutomationSchedule,
  AutomationScheduleRequest,
  AutomationStatus,
} from '../gen/contract';
import { api } from '../core/api';
import { openExternal } from '../core/openExternal';
import {
  toAutomationError,
  type AutomationError,
} from '../ui/automation/automation';

/** How many runs the list asks for. */
export const RUNS_LIMIT = 50;

export class AutomationStore {
  /** `null` until read. */
  status: AutomationStatus | null = null;
  statusError: AutomationError | null = null;
  repos: AutomationRepo[] | null = null;
  reposError: AutomationError | null = null;
  schedules: AutomationSchedule[] | null = null;
  schedulesError: AutomationError | null = null;
  runs: AutomationRun[] | null = null;
  runsError: AutomationError | null = null;
  /** The last change that failed (connect, the toggle, a save, a stop). */
  actionError: AutomationError | null = null;
  /** Changes in flight, by key (`connect:github`, `local`, `repo:o/r`,
   *  `schedule:<id|new>`, `stop:<run>`). */
  readonly busy = observable.set<string>();

  constructor(private readonly open: (url: string) => void = openExternal) {
    makeAutoObservable<AutomationStore, 'open'>(
      this,
      { busy: false, open: false },
      { autoBind: true },
    );
  }

  /** A Theodore cloud and account exist in this build. */
  get available(): boolean {
    return this.status?.available === true;
  }

  get signedIn(): boolean {
    return this.available && this.status?.signed_in === true;
  }

  /** Signed in, and the plan includes automation: everything is enabled. */
  get usable(): boolean {
    return this.signedIn && this.status?.entitled === true;
  }

  isBusy(key: string): boolean {
    return this.busy.has(key);
  }

  repo(name: string): AutomationRepo | undefined {
    return this.repos?.find((r) => r.repo.toLowerCase() === name.toLowerCase());
  }

  schedulesFor(repo: string): AutomationSchedule[] {
    return (this.schedules ?? []).filter(
      (s) => s.repo.toLowerCase() === repo.toLowerCase(),
    );
  }

  async loadStatus(): Promise<void> {
    try {
      const s = await api.automationStatus();
      runInAction(() => {
        this.status = s;
        this.statusError = null;
      });
    } catch (e) {
      runInAction(() => (this.statusError = toAutomationError(e)));
    }
  }

  async loadRepos(): Promise<void> {
    try {
      const r = await api.automationRepos();
      runInAction(() => {
        this.repos = [...r].sort((a, b) => a.repo.localeCompare(b.repo));
        this.reposError = null;
      });
    } catch (e) {
      runInAction(() => (this.reposError = toAutomationError(e)));
    }
  }

  async loadSchedules(): Promise<void> {
    try {
      const s = await api.automationSchedules();
      runInAction(() => {
        this.schedules = s;
        this.schedulesError = null;
      });
    } catch (e) {
      runInAction(() => (this.schedulesError = toAutomationError(e)));
    }
  }

  async loadRuns(): Promise<void> {
    try {
      const r = await api.automationRuns(RUNS_LIMIT);
      runInAction(() => {
        this.runs = r;
        this.runsError = null;
      });
    } catch (e) {
      runInAction(() => (this.runsError = toAutomationError(e)));
    }
  }

  /** Runs `fn` under `key`; a failure lands in `actionError`. `true` when
   *  it went through. */
  private async act(key: string, fn: () => Promise<void>): Promise<boolean> {
    if (this.busy.has(key)) return false;
    runInAction(() => {
      this.busy.add(key);
      this.actionError = null;
    });
    try {
      await fn();
      return true;
    } catch (e) {
      runInAction(() => (this.actionError = toAutomationError(e)));
      return false;
    } finally {
      runInAction(() => this.busy.delete(key));
    }
  }

  clearActionError(): void {
    this.actionError = null;
  }

  /** Opens the provider's install / OAuth page in the browser; the page
   *  reads the status again when the window comes back into focus. */
  connect(provider: AutomationProvider): Promise<boolean> {
    return this.act(`connect:${provider}`, async () => {
      const url = await api.automationConnect(provider);
      this.open(url);
    });
  }

  disconnect(
    provider: AutomationProvider,
    accountId: string,
  ): Promise<boolean> {
    return this.act(`disconnect:${provider}:${accountId}`, async () => {
      const s = await api.automationDisconnect({
        provider,
        account_id: accountId,
      });
      runInAction(() => (this.status = s));
      if (provider === 'github') await this.loadRepos();
    });
  }

  /** "Run automation on this computer". */
  setLocal(on: boolean): Promise<boolean> {
    return this.act('local', async () => {
      const s = await api.automationSetLocal(on);
      runInAction(() => (this.status = s));
    });
  }

  saveRepo(req: AutomationRepoRequest): Promise<boolean> {
    return this.act(`repo:${req.repo}`, async () => {
      const row = await api.automationSetRepo(req);
      runInAction(() => {
        const rest = (this.repos ?? []).filter(
          (r) => r.repo.toLowerCase() !== row.repo.toLowerCase(),
        );
        this.repos = [...rest, row].sort((a, b) =>
          a.repo.localeCompare(b.repo),
        );
      });
    });
  }

  saveSchedule(req: AutomationScheduleRequest): Promise<boolean> {
    return this.act(`schedule:${req.id ?? 'new'}`, async () => {
      const saved = await api.automationSaveSchedule(req);
      runInAction(() => {
        const rest = (this.schedules ?? []).filter((s) => s.id !== saved.id);
        this.schedules = [...rest, saved];
      });
    });
  }

  deleteSchedule(id: string): Promise<boolean> {
    return this.act(`schedule:${id}`, async () => {
      await api.automationDeleteSchedule(id);
      runInAction(() => {
        this.schedules = (this.schedules ?? []).filter((s) => s.id !== id);
      });
    });
  }

  stopRun(id: string): Promise<boolean> {
    return this.act(`stop:${id}`, async () => {
      await api.automationStopRun(id);
      await this.loadRuns();
    });
  }
}
