import { useEffect, useState } from 'react';
import type { TeamMember } from '../../gen/contract';
import { api } from '../../core/api';

/** The org's members, for names on chips and the assign menu: read once
 *  per org while `enabled`, kept for the window's life. */
const cache = new Map<string, Promise<TeamMember[]>>();

export function useTeamMembers(
  orgId: string | null,
  enabled: boolean,
): TeamMember[] | null {
  const [members, setMembers] = useState<TeamMember[] | null>(null);
  useEffect(() => {
    if (!enabled || !orgId) return;
    let live = true;
    let p = cache.get(orgId);
    if (!p) {
      p = api.teamMembers().then((m) => m.members ?? []);
      // A failure is forgotten: the next open asks again.
      p.catch(() => cache.delete(orgId!));
      cache.set(orgId, p);
    }
    p.then((m) => live && setMembers(m)).catch(() => live && setMembers([]));
    return () => {
      live = false;
    };
  }, [orgId, enabled]);
  return members;
}

/** Tests: forget what was read. */
export function forgetTeamMembers(): void {
  cache.clear();
}
