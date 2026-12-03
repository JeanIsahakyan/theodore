/**
 * The team org as this window knows it (docs/team.md): the core's
 * `TeamView`, loaded with `team_view` once the account gate opens, replaced
 * by every `team_state` event and refreshed (`team_refresh`) when the
 * window gets focus. Never synced. Status `off` hides every team UI.
 */
import { action, computed, makeObservable, observableRef } from 'mobx';
import type {
  Ephemeral,
  TeamPolicy,
  TeamState,
  TeamView,
} from '../gen/contract';
import { api } from '../core/api';

export class TeamStore {
  /** `null` until `team_view` answered (or when it can't). */
  view: TeamView | null = null;

  constructor() {
    makeObservable(this, {
      view: observableRef,
      status: computed,
      visible: computed,
      isTeam: computed,
      state: computed,
      policy: computed,
      orgName: computed,
      setView: action,
      handle: action,
    });
  }

  get status(): TeamView['status'] {
    return this.view?.status ?? 'off';
  }

  /** Anything team-related shows. */
  get visible(): boolean {
    return this.status !== 'off';
  }

  get isTeam(): boolean {
    return this.status === 'team';
  }

  /** The team's shared state, only while the active org is a team. */
  get state(): TeamState | null {
    return this.isTeam ? (this.view?.state ?? null) : null;
  }

  /** The policy the pickers apply: the cached one of a team org. */
  get policy(): TeamPolicy | null {
    return this.state?.policy ?? null;
  }

  get orgName(): string {
    return this.view?.org_name ?? 'Your organization';
  }

  setView(v: TeamView): void {
    this.view = v;
  }

  /** A `team_state` event. `false` for anything else. */
  handle(e: Ephemeral): boolean {
    if (e.type !== 'team_state') return false;
    this.setView(e.view);
    return true;
  }

  /** The cached view: no network. */
  async load(): Promise<void> {
    try {
      this.setView(await api.teamView());
    } catch {
      // stays as it was: hidden until a `team_state` comes
    }
  }

  /** Asks the cloud again; the view comes back (and as `team_state`). */
  async refresh(): Promise<void> {
    if (!this.visible) return;
    try {
      this.setView(await api.teamRefresh());
    } catch {
      // offline: the cached view stays, marked stale by the core
    }
  }

  /** Refreshes on every window focus; returns how to stop. */
  watchFocus(
    target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
  ): () => void {
    const onFocus = () => void this.refresh();
    target.addEventListener('focus', onFocus);
    return () => target.removeEventListener('focus', onFocus);
  }
}
