/**
 * Settings → Organization's team reads: the members list and my audit
 * rows (last 30 days), fetched while the page is open, again on every
 * team-state refresh (foreground, every 60 s). An org that isn't personal
 * answering `{team:false}` is asked for its members once: a 402 says it
 * has no Team plan (and where to buy one).
 */
import { useEffect, useState } from 'react';
import { useServices } from '../../services';
import { useAuthState } from '../../shell/AppProviders';
import { useTeam } from '../../state/team';
import { isNoPlan } from '../../team/client';
import { teamApi } from '../../team/platform';
import type { AuditEvent, MembersAnswer } from '../../team/types';
import { ACTIVITY_DAYS, ACTIVITY_LIMIT } from '../../ui/teamView';

export interface TeamDetails {
  members: MembersAnswer | null;
  activity: AuditEvent[] | null;
  /** When `activity` was fetched ("3 h ago" counts from it). */
  activityAt: number;
  noPlan: { upgradeUrl: string | null } | null;
}

const NONE: TeamDetails = {
  members: null,
  activity: null,
  activityAt: 0,
  noPlan: null,
};

export function useTeamDetails(personal: boolean): TeamDetails {
  const { auth } = useServices();
  const { session } = useAuthState();
  const state = useTeam((s) => s.state);
  const scope = useTeam((s) => s.scope);
  const tick = useTeam((s) => s.tick);
  const me = session?.userId ?? null;
  const team = state?.team === true;
  const askPlan = state?.team === false && !personal;
  const [found, setFound] = useState<{ scope: string; d: TeamDetails } | null>(
    null,
  );

  useEffect(() => {
    if (!scope || !me || (!team && !askPlan)) return undefined;
    let live = true;
    const merge = (part: Partial<TeamDetails>) => {
      if (!live) return;
      setFound((f) => ({
        scope,
        d: { ...(f && f.scope === scope ? f.d : NONE), ...part },
      }));
    };
    void (async () => {
      const token = await auth.accessToken();
      if (!token || !live) return;
      const api = teamApi();
      if (!team) {
        await api.members(token).then(
          () => merge({ noPlan: null }),
          (e: unknown) =>
            merge({
              noPlan: isNoPlan(e) ? { upgradeUrl: e.upgradeUrl } : null,
            }),
        );
        return;
      }
      await Promise.all([
        api
          .members(token)
          .then((members) => merge({ members, noPlan: null }))
          .catch((e: unknown) => {
            if (isNoPlan(e)) merge({ noPlan: { upgradeUrl: e.upgradeUrl } });
            // else: what was shown stays
          }),
        api
          .audit(token, {
            from: Date.now() - ACTIVITY_DAYS * 24 * 3600_000,
            user: me,
            limit: ACTIVITY_LIMIT,
          })
          .then((a) => merge({ activity: a.events, activityAt: Date.now() }))
          .catch(() => {
            // what was shown stays
          }),
      ]);
    })();
    return () => {
      live = false;
    };
  }, [auth, scope, me, team, askPlan, tick]);

  return found && found.scope === scope ? found.d : NONE;
}
