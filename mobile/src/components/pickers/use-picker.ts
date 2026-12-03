/**
 * What the picker sheets read, as hooks: the target's agents and picks
 * (`pickerContext`), Home's resolved draft, the sheet's view models.
 */
import { useMemo } from 'react';
import type { FleetMode } from '../../gen/fleet';
import {
  pickerContext,
  spaceModeNow,
  useCompose,
  type PickerContext,
} from '../../state/compose';
import { useFleetState } from '../../state/fleet';
import { composerModes } from '../../ui/chat';
import {
  deviceRows,
  projectGroups,
  resolveHome,
  type ProjectGroups,
  type ResolvedHome,
} from '../../ui/homeDraft';
import {
  MODE_ORDER,
  modesUpTo,
  offeredMode,
  startableDevices,
} from '../../ui/logic';
import { policyOf, useTeam } from '../../state/team';
import type { Policy } from '../../team/types';
import {
  policyHides,
  policyHidesModes,
  policyModes,
  setByNote,
} from '../../ui/teamPolicy';
import {
  effortView,
  hasPick,
  modelSections,
  topModels,
} from '../../ui/modelPicker';

export function usePickerContext(space: string | null): PickerContext {
  const devices = useFleetState((s) => s.devices);
  const spaces = useFleetState((s) => s.spaces);
  const mirrors = useFleetState((s) => s.mirrors);
  const home = useCompose((s) => s.home);
  const spacePicks = useCompose((s) => s.spacePicks);
  const { policy } = useTeamPolicy();
  return useMemo(
    () =>
      pickerContext(
        { devices, spaces, mirrors },
        { home, spacePicks },
        space,
        policy,
      ),
    [devices, spaces, mirrors, home, spacePicks, space, policy],
  );
}

/** The org's team policy now and its name ("Set by Acme"). */
export function useTeamPolicy(): { policy: Policy | null; org: string | null } {
  const policy = useTeam((s) => policyOf(s));
  const org = useTeam((s) => s.orgName);
  return useMemo(() => ({ policy, org }), [policy, org]);
}

/** "Set by Acme" when the policy hides an agent, model or effort the
 *  host offers there. */
export function useSetBy(space: string | null): string | null {
  const { policy, org } = useTeamPolicy();
  const devices = useFleetState((s) => s.devices);
  const spaces = useFleetState((s) => s.spaces);
  const home = useCompose((s) => s.home);
  return useMemo(() => {
    if (!policy) return null;
    let agents;
    if (space === null) {
      agents =
        resolveHome(startableDevices(devices), home).device?.agents ?? [];
    } else {
      const s = spaces.find((x) => x.space === space);
      agents = devices.find((d) => d.deviceId === s?.hostDevice)?.agents ?? [];
    }
    return policyHides(agents, policy) ? setByNote(org) : null;
  }, [policy, org, devices, spaces, home, space]);
}

/** "Set by Acme" under a Mode step when the policy hides a mode of `raw`. */
export function useModesNote(raw: readonly FleetMode[]): string | null {
  const { policy, org } = useTeamPolicy();
  return policyHidesModes(raw, policy) ? setByNote(org) : null;
}

/** The model sheet: its top, every model by agent, the effort, whether
 *  Reset has anything to do. */
export function useModelSheet(space: string | null) {
  // Destructured: the React Compiler reads `x.current` as a ref.
  const { agents, pick, current: own } = usePickerContext(space);
  const setBy = useSetBy(space);
  return useMemo(
    () => ({
      agents,
      top: topModels(agents, pick, own),
      sections: modelSections(agents, pick, own),
      effort: effortView(agents, pick, own),
      canReset: hasPick(pick),
      empty: agents.length === 0,
      setBy,
    }),
    [agents, pick, own, setBy],
  );
}

/** A space's mode for its next message, among those its host allows. */
export interface SpaceModeView {
  /** Up to the host's cap (all when it lists none), as the org's policy
   *  allows. */
  modes: FleetMode[];
  /** Up to the host's cap, before the policy. */
  hostModes: FleetMode[];
  /** What the next message goes in (the model sheet's Mode step). */
  picked: FleetMode;
  /** The space's own: its last turn's. */
  own: FleetMode;
}

/** The mode of `space`'s next message; `null` for Home or a space gone. */
export function useSpaceMode(space: string | null): SpaceModeView | null {
  const s = useFleetState((st) => st.spaces.find((x) => x.space === space));
  const host = useFleetState((st) =>
    st.devices.find((d) => d.deviceId === s?.hostDevice),
  );
  const pick = useCompose((c) => (space ? c.spaceModes[space] : undefined));
  const own = s?.mode;
  const max = host?.maxMode ?? null;
  const { policy } = useTeamPolicy();
  return useMemo(() => {
    if (!own) return null;
    const hostModes = composerModes(max);
    const modes = policyModes(hostModes, policy);
    return {
      modes,
      hostModes,
      picked: offeredMode(modes, spaceModeNow(pick, own)),
      own,
    };
  }, [own, max, pick, policy]);
}

/** Home's startable devices and what it shows now; `modes`: those the
 *  computer and the org's policy allow, `mode` among them. */
export function useHome(): ResolvedHome & {
  startable: ReturnType<typeof startableDevices>;
  modes: FleetMode[];
  hostModes: FleetMode[];
} {
  const devices = useFleetState((s) => s.devices);
  const home = useCompose((s) => s.home);
  const { policy } = useTeamPolicy();
  const startable = useMemo(() => startableDevices(devices), [devices]);
  return useMemo(() => {
    const r = resolveHome(startable, home);
    const hostModes = r.device ? modesUpTo(r.device.maxMode) : [...MODE_ORDER];
    const modes = policyModes(hostModes, policy);
    return {
      ...r,
      mode: offeredMode(modes, r.mode),
      modes,
      hostModes,
      startable,
    };
  }, [startable, home, policy]);
}

/** The project sheet's lists for the computer shown. */
export function useProjectGroups(query: string): ProjectGroups {
  const { device } = useHome();
  const recent = useCompose((s) => s.recent);
  return useMemo(
    () =>
      device ? projectGroups(device, recent, query) : { recent: [], rest: [] },
    [device, recent, query],
  );
}

/** The computer sheet's rows. */
export function useDeviceRows() {
  const devices = useFleetState((s) => s.devices);
  return useMemo(
    () => deviceRows(devices, startableDevices(devices)),
    [devices],
  );
}
