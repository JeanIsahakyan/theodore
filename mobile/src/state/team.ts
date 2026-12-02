/**
 * The active org's team state (docs/mobile.md "Team"): fetched from the
 * cloud, kept in memory (`useTeam`) and in the app's data storage, so the
 * pickers keep the policy offline and Settings shows the last copy.
 *
 * ```text
 * <data storage> theodore.team.<user>.<org>   {v, orgName, state}
 *
 * scope (account / org) set ─▶ cached copy shown ─▶ refresh
 * refresh ─▶ GET /v1/team/state  If-None-Match: "<rev>"
 *              304 ─▶ kept     200 ─▶ shown + written     error ─▶ the copy stays
 * app to the foreground ─▶ refresh      every 60 s while active ─▶ refresh
 * sign-out (no scope) ─▶ nothing shown; an account leaving removes its copies
 * ```
 */
import { create } from 'zustand';
import type { DataStorage } from '../fleet/data';
import { storageKey } from '../keys/storage-types';
import type { TeamApi } from '../team/client';
import { isTeamError } from '../team/client';
import { parseTeamState } from '../team/parse';
import type { Policy, TeamStateAnswer } from '../team/types';

/** Refetch period while the app is active. */
export const TEAM_POLL_MS = 60_000;
const VERSION = 1;

export interface TeamScope {
  userId: string;
  orgId: string;
}

export interface TeamSnapshot {
  /** `<user>.<org>`; null signed out. */
  scope: string | null;
  /** The org's name as the cloud lists it (messages: "Set by Acme"). */
  orgName: string | null;
  /** `null`: not known yet (never fetched, nothing cached). */
  state: TeamStateAnswer | null;
  /** The last refresh failed (offline, …): what shows is the cached copy. */
  stale: boolean;
  /** Bumped by every refresh that answered: screens refetch on it. */
  tick: number;
}

const initial: TeamSnapshot = {
  scope: null,
  orgName: null,
  state: null,
  stale: false,
  tick: 0,
};

export const useTeam = create<TeamSnapshot>(() => initial);

export const teamScope = (s: TeamScope): string =>
  storageKey(s.userId, s.orgId);
export const teamKey = (scope: string): string => `theodore.team.${scope}`;

/** The policy the pickers apply now (`null`: none, or not a team org). */
export function policyOf(s: Pick<TeamSnapshot, 'state'>): Policy | null {
  return s.state && s.state.team ? s.state.policy : null;
}

interface Cached {
  orgName: string | null;
  state: TeamStateAnswer;
}

/** What was stored, shape-checked again. */
export function parseCached(text: string | null): Cached | null {
  if (!text) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.v !== VERSION) return null;
  const state = parseTeamState(o.state);
  if (!state) return null;
  return {
    orgName: typeof o.orgName === 'string' ? o.orgName : null,
    state,
  };
}

export interface TeamSyncDeps {
  api: TeamApi;
  storage: DataStorage;
  /** The active session's access token (refreshed); null signed out. */
  token(): Promise<string | null>;
  /** The org's name, from the organizations list. */
  orgName(orgId: string): Promise<string | null>;
  /** `true` foreground, `false` background. */
  onActive(listener: (active: boolean) => void): () => void;
  timers?: {
    every(fn: () => void, ms: number): unknown;
    clear(handle: unknown): void;
  };
  warn?: (message: string, e: unknown) => void;
}

const defaultTimers = {
  every: (fn: () => void, ms: number) => setInterval(fn, ms),
  clear: (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>),
};

export interface TeamSync {
  /** The account and org now; null signed out. Resolves once refreshed. */
  setScope(scope: TeamScope | null): Promise<void>;
  refresh(): Promise<void>;
  stop(): void;
}

export function createTeamSync(deps: TeamSyncDeps): TeamSync {
  const timers = deps.timers ?? defaultTimers;
  const warn = deps.warn ?? (() => {});
  let current: TeamScope | null = null;
  let timer: unknown = null;
  let inFlight: Promise<void> | null = null;
  let active = true;

  const startTimer = () => {
    if (timer !== null || !current || !active) return;
    timer = timers.every(() => void refresh(), TEAM_POLL_MS);
  };
  const stopTimer = () => {
    if (timer === null) return;
    timers.clear(timer);
    timer = null;
  };

  const write = (scope: string) => {
    const s = useTeam.getState();
    if (s.scope !== scope || !s.state) return;
    void deps.storage
      .set(
        teamKey(scope),
        JSON.stringify({ v: VERSION, orgName: s.orgName, state: s.state }),
      )
      .catch((e: unknown) => warn('team state not saved', e));
  };

  const run = async (): Promise<void> => {
    const at = current;
    if (!at) return;
    const scope = teamScope(at);
    const token = await deps.token();
    if (!token || useTeam.getState().scope !== scope) return;
    const now = useTeam.getState();
    const rev = now.state && now.state.team ? now.state.rev : null;
    try {
      const [answer, name] = await Promise.all([
        deps.api.state(token, rev),
        now.orgName
          ? Promise.resolve(now.orgName)
          : deps.orgName(at.orgId).catch(() => null),
      ]);
      if (useTeam.getState().scope !== scope) return;
      const changed = answer !== 'unchanged' || name !== now.orgName;
      useTeam.setState((s) => ({
        state: answer === 'unchanged' ? s.state : answer,
        orgName: name ?? s.orgName,
        stale: false,
        tick: s.tick + 1,
      }));
      if (changed) write(scope);
    } catch (e) {
      if (useTeam.getState().scope !== scope) return;
      useTeam.setState({ stale: true });
      if (!isTeamError(e) || e.code !== 'network')
        warn('team state not fetched', e);
    }
  };

  /** One refresh at a time; a call meanwhile shares it. */
  const refresh = (): Promise<void> => {
    inFlight ??= run().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const offActive = deps.onActive((on) => {
    active = on;
    if (on) {
      void refresh();
      startTimer();
    } else stopTimer();
  });

  return {
    async setScope(next) {
      const scope = next ? teamScope(next) : null;
      if (scope === useTeam.getState().scope) return refresh();
      current = next;
      stopTimer();
      useTeam.setState({ ...initial, scope, tick: useTeam.getState().tick });
      if (!next || !scope) return;
      const cached = parseCached(
        await deps.storage.get(teamKey(scope)).catch(() => null),
      );
      if (cached && useTeam.getState().scope === scope)
        useTeam.setState({ state: cached.state, orgName: cached.orgName });
      startTimer();
      // A refresh begun for the previous scope is done before ours runs.
      await inFlight;
      return refresh();
    },
    refresh,
    stop() {
      stopTimer();
      offActive();
      current = null;
    },
  };
}

/** Tests: back to nothing. */
export function resetTeam(): void {
  useTeam.setState(initial, true);
}
