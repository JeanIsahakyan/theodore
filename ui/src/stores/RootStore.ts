import { getTransport } from '../core/transport';
import { resourceCache, type ResourceCache } from '../core/resource';
import { SyncClient, modelAccessors, type ModelAccessors } from '../sync';
import type {
  Ephemeral,
  ReportDraft,
  Revision,
  UpdateInfo,
} from '../gen/contract';
import type { Tok } from '../highlight';
import { reaction } from 'mobx';
import { loadAccount, loadAppInfo, loadViewer } from '../actions';
import { windowTitle } from '../ui/sandbox/sandbox';
import {
  setAccountRequiredHandler,
  setCommandFailureHandler,
} from '../core/api';
import { EphemeralStore } from './EphemeralStore';
import { FleetStore } from './FleetStore';
import { TeamStore } from './TeamStore';
import { UiStore } from './UiStore';
import { WorkspaceStore } from './WorkspaceStore';
import { ALL } from '../core/workspaces';
import { watchSpaceTurns } from '../ui/space/mode';
import { watchPresence } from '../ui/fleet/presence';

export class RootStore {
  readonly sync = new SyncClient();
  readonly models: ModelAccessors = modelAccessors(this.sync.pool);
  readonly ephemeral = new EphemeralStore();
  /** Spaces across your devices (docs/fleet.md). */
  readonly fleet = new FleetStore();
  /** The team org of the active account (docs/team.md). */
  readonly team = new TeamStore();
  readonly ui = new UiStore();
  readonly workspaces = new WorkspaceStore(this.models, this.ui);

  /** Revision at `<pr>@<head>`; immutable once fetched. */
  readonly revisions: ResourceCache<Revision> = resourceCache({ limit: 50 });
  /** File contents at `<rev>:<path>`; immutable once fetched. */
  readonly files: ResourceCache<string | null> = resourceCache({ limit: 500 });
  /** Those files tokenized whole, by their content; `null` when a file
   *  isn't. Far heavier than the text and rebuilt from it on demand, so far
   *  fewer are kept. */
  readonly fileTokens: ResourceCache<Tok[][] | null> = resourceCache({
    limit: 64,
  });

  private unlistenEphemeral: (() => void) | undefined;
  private unlistenUpdate: (() => void) | undefined;
  private disposeTitle: (() => void) | undefined;
  private disposeViewerRetry: (() => void) | undefined;
  private disposeGoneWorkspace: (() => void) | undefined;
  private disposeSpaceTurns: (() => void) | undefined;
  private disposeGateOpen: (() => void) | undefined;
  private disposePresence: (() => void) | undefined;
  private disposeTeamFocus: (() => void) | undefined;

  async start(): Promise<void> {
    setCommandFailureHandler((f) =>
      this.ephemeral.handle({ type: 'toast', level: 'error', text: f.message }),
    );
    // A command turned away for want of a sign-in: the session ended and
    // its event got lost, so ask again; the gate then shows.
    setAccountRequiredHandler(() => void loadAccount(this));
    this.unlistenEphemeral = await getTransport().listen<Ephemeral>(
      'ephemeral',
      (e) => {
        if (this.fleet.handle(e)) return;
        if (this.team.handle(e)) return;
        if (e.type === 'report_draft') this.reportDrafted(e.draft);
        else this.ephemeral.handle(e);
      },
    );
    // The shell downloaded and installed an update: offer the restart.
    this.unlistenUpdate = await getTransport().listen<UpdateInfo>(
      'update',
      (u) => this.ephemeral.setUpdate(u),
    );
    // `[SANDBOX] ` in front of the window title while in sandbox mode.
    this.disposeTitle = reaction(
      () => this.ephemeral.sandbox,
      (sandbox) => {
        document.title = windowTitle(document.title, sandbox);
      },
      { fireImmediately: true },
    );
    // The window shows nothing but the sign-in until this says whether it
    // may (plan §6.12).
    void loadAccount(this);
    void loadAppInfo(this);
    await this.sync.start();
    // Spaces (docs/spaces.md): a no-op with build mode off.
    this.disposeSpaceTurns = watchSpaceTurns(this);
    // Where you are, for the fleet: a no-op until it is enabled.
    this.disposePresence = watchPresence(this);
    // Host calls wait for the account gate: at once without a required
    // sign-in, else on signing in.
    this.disposeGateOpen = reaction(
      () => this.ephemeral.accountGate === 'open',
      (open) => {
        if (open) {
          void loadViewer(this);
          // The fleet needs the account; its status says if it exists.
          void this.fleet.load();
          // The team view is cached in the core: no network here.
          void this.team.load();
        }
      },
      { fireImmediately: true },
    );
    // The team asks the cloud again whenever the window comes forward.
    if (typeof window !== 'undefined') {
      this.disposeTeamFocus = this.team.watchFocus(window);
    }
    // The active project is gone (removed here or on another device) once
    // the pool is loaded: fall back to All.
    this.disposeGoneWorkspace = reaction(
      () =>
        this.sync.status === 'online' &&
        this.ui.workspace !== ALL &&
        !this.models.projects.get(this.ui.workspace),
      (gone) => {
        if (gone) this.workspaces.forget(this.ui.workspace);
      },
      { fireImmediately: true },
    );
    // The viewer fetch fails while the host rejects the token or is
    // offline; once it's healthy again, fetch it then.
    this.disposeViewerRetry = reaction(
      () =>
        this.ephemeral.hostStatus.authOk && this.ephemeral.hostStatus.online,
      (healthy) => {
        if (healthy && !this.ephemeral.viewer) void loadViewer(this);
      },
    );
  }

  /** A chat report was drafted (`report_draft`): the report window opens
   *  on it, wherever you are — but an agent's draft never replaces a
   *  window you have open (a report you're writing included): it waits,
   *  and opens when that window closes (`UiStore.holdReport`); its toast
   *  offers it sooner. */
  reportDrafted(draft: ReportDraft): void {
    if (!draft.by_agent || this.ui.modal === null) {
      this.ui.openReport(draft);
    } else if (this.ui.reportDraft?.id !== draft.id) {
      this.ui.holdReport(draft);
      this.ephemeral.toast(
        'The agent drafted a problem report: it opens when this window closes',
        'info',
        {
          label: 'Review',
          onAction: () => this.ui.openReport(draft),
        },
      );
    }
  }

  dispose(): void {
    this.sync.dispose();
    this.unlistenEphemeral?.();
    this.unlistenUpdate?.();
    this.disposeTitle?.();
    this.disposeViewerRetry?.();
    this.disposeGoneWorkspace?.();
    this.disposeSpaceTurns?.();
    this.disposeGateOpen?.();
    this.disposePresence?.();
    this.disposeTeamFocus?.();
  }
}
