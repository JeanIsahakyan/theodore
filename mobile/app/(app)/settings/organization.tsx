/**
 * Settings → Organization: the organizations you are in, a check on the
 * current one; tap another to switch (each row reads "Switch to <name>").
 *
 * ```text
 * ▦ Acme           Admin   ✓
 * ▦ Personal               ◌   (switching: a spinner, the others wait)
 * Spaces and devices belong to the organization you are in.
 *   | Couldn't switch organization. <why>   (never signs you out)
 *
 * Team (docs/mobile.md "Team"), read-only, "Manage on desktop":
 * Acme · 7 of 10 seats
 *   Members          Ann (ann@acme.dev)            Owner
 *   2 pending invites
 *   Policy           Agents: Claude, Codex · Max effort: high · …
 *   Assigned to me   acme/app#12  Your review   ─▶ the PR on github.com
 *   My activity      Shipped · Fix login  on mac-A · Claude · 3 h ago
 * personal / no team ─▶ "Teams: create one in Theodore on your computer."
 * 402                ─▶ "Acme has no Team plan." + Upgrade (not on iOS)
 * ```
 */
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Platform } from 'react-native';
import {
  SectionDivider,
  SectionHeader,
  SectionNote,
  SettingsRow,
  SettingsScroll,
  useOrganizations,
} from '../../../src/components/settings';
import { useTeamDetails } from '../../../src/components/settings/use-team';
import { useTeam } from '../../../src/state/team';
import { cloudHoursFor, policySummary } from '../../../src/ui/teamPolicy';
import {
  CREATE_TEAM_NOTE,
  MANAGE_ON_DESKTOP,
  activityRows,
  assignedToMe,
  invitesLine,
  memberRows,
  noPlanText,
  seatsLine,
  teamMode,
} from '../../../src/ui/teamView';
import { useServices } from '../../../src/services';
import { useAuthState } from '../../../src/shell/AppProviders';
import { setSwitching as setSwitchingTo } from '../../../src/state/accounts';
import { log, track } from '../../../src/telemetry/log';
import { errorText, roleLabel, switchErrorText } from '../../../src/ui/logic';
import { organizationNote } from '../../../src/ui/settingsView';

export default function OrganizationScreen() {
  const { auth } = useServices();
  const { session } = useAuthState();
  const orgs = useOrganizations();
  const [switching, setSwitching] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = orgs.find((o) => o.id === session?.organizationId);
  const role = current?.role ?? session?.role ?? null;

  const switchTo = (id: string) => {
    if (switching || id === session?.organizationId) return;
    setSwitching(id);
    setError(null);
    // Home says where it is going while the fleet reconnects.
    setSwitchingTo(orgs.find((o) => o.id === id)?.name || null);
    auth
      .switchOrganization(id)
      .catch((e: unknown) => {
        setSwitchingTo(null);
        track('org_switched', { ok: false });
        log.warn('organization switch failed', {
          'error.code': 'account.switch_failed',
          error: e instanceof Error ? e.message : String(e),
        });
        setError(switchErrorText(errorText(e)));
      })
      .finally(() => setSwitching(null));
  };

  const note = organizationNote(error, orgs.length);

  return (
    <SettingsScroll testID="settings-organizations">
      <SectionNote>
        {orgs.length > 1
          ? 'Choose the organization to work in on this device.'
          : 'The organization you work in on this device.'}
      </SectionNote>
      {orgs.length > 1 ? (
        orgs.map((o) => {
          const here = o.id === session?.organizationId;
          return (
            <SettingsRow
              key={o.id}
              icon="organization"
              label={o.name}
              subtitle={here && role ? roleLabel(role) : undefined}
              selected={here}
              loading={switching === o.id}
              disabled={switching !== null && switching !== o.id}
              accessibilityLabel={`Switch to ${o.name}`}
              onPress={() => switchTo(o.id)}
            />
          );
        })
      ) : (
        <SettingsRow
          icon="organization"
          label={
            current?.name ?? (session?.organizationId ? 'Organization' : '—')
          }
          subtitle={role ? roleLabel(role) : undefined}
        />
      )}
      {note ? <SectionNote danger={!!error}>{note}</SectionNote> : null}
      <TeamPart
        org={current?.name || null}
        personal={current?.personal ?? false}
        me={session?.userId ?? null}
      />
    </SettingsScroll>
  );
}

const open = (url: string) =>
  void WebBrowser.openBrowserAsync(url).catch(() => {});

/** The org's team, read-only (everything is managed on the desktop). */
function TeamPart({
  org: listedName,
  personal,
  me,
}: {
  org: string | null;
  personal: boolean;
  me: string | null;
}) {
  const state = useTeam((s) => s.state);
  const stale = useTeam((s) => s.stale);
  const cachedName = useTeam((s) => s.orgName);
  const org = listedName || cachedName;
  const details = useTeamDetails(personal);
  const mode = teamMode(state, details.noPlan);

  if (mode.kind === 'loading') return null;
  if (mode.kind === 'none')
    return (
      <>
        <SectionDivider />
        <SectionNote>{CREATE_TEAM_NOTE}</SectionNote>
      </>
    );
  if (mode.kind === 'no_plan')
    return (
      <>
        <SectionDivider />
        <SectionNote>{noPlanText(org)}</SectionNote>
        {/* Sold on the web only: no purchase link in the iOS app. */}
        {mode.upgradeUrl && Platform.OS !== 'ios' ? (
          <SettingsRow
            icon="globe"
            label="Upgrade to Team"
            onPress={() => open(mode.upgradeUrl!)}
            testID="team-upgrade"
          />
        ) : null}
      </>
    );
  if (!state || !state.team) return null;

  const members = details.members;
  const rows = members ? memberRows(members.members, me) : [];
  const invites = members ? invitesLine(members.invites) : null;
  const assigned = assignedToMe(state.assignments, me);
  const activity = details.activity
    ? activityRows(details.activity, me, details.activityAt)
    : null;
  const hours = cloudHoursFor(state.policy, me);
  const ownHours =
    hours !== state.policy.cloud_hours_per_member && hours !== null
      ? `Your cloud hours: ${hours}`
      : null;

  return (
    <>
      <SectionDivider />
      <SectionHeader
        title={seatsLine(org, members?.seats ?? null)}
        trailing={stale ? 'Offline' : undefined}
      />

      <SectionHeader title="Members" trailing={invites ?? undefined} />
      {rows.map((m) => (
        <SettingsRow
          key={m.key}
          icon="accounts"
          label={m.label}
          subtitle={m.subtitle ?? undefined}
          detail={m.role}
        />
      ))}
      {members === null ? <SectionNote>Loading members…</SectionNote> : null}
      <SectionNote>{MANAGE_ON_DESKTOP}</SectionNote>

      <SectionHeader title="Policy" />
      <SettingsRow
        icon="tune"
        label={policySummary(state.policy)}
        subtitle={ownHours ?? undefined}
        testID="team-policy"
      />
      <SectionNote>{MANAGE_ON_DESKTOP}</SectionNote>

      <SectionHeader title="Assigned to me" />
      {assigned.length === 0 ? (
        <SectionNote>No reviews assigned to you.</SectionNote>
      ) : (
        assigned.map((a) => (
          <SettingsRow
            key={a.key}
            icon="step.read"
            label={a.label}
            subtitle={a.detail}
            onPress={a.url ? () => open(a.url!) : undefined}
            accessibilityLabel={`${a.label}, ${a.detail}`}
          />
        ))
      )}

      <SectionHeader title="My activity" trailing="Last 30 days" />
      {activity === null ? (
        <SectionNote>Loading…</SectionNote>
      ) : activity.length === 0 ? (
        <SectionNote>Nothing in the last 30 days.</SectionNote>
      ) : (
        activity.map((e) => (
          <SettingsRow
            key={e.key}
            icon="list"
            label={e.label}
            subtitle={e.detail}
            onPress={e.url ? () => open(e.url!) : undefined}
          />
        ))
      )}
    </>
  );
}
