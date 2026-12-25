/**
 * Settings → Plan: the org's plan and what it used this month.
 *
 * ```text
 * Plan                          Pro
 * 12 h of 40 cloud hours used   Resets Jan 1
 * ▓▓▓▓░░░░░░░░░░░░░░
 * Devices                       Up to 10
 * Seats                         3          (Team)
 * [Upgrade]                     Android, web, a Free plan
 * [Manage billing]              Android, web, a paid plan, an admin
 * ```
 *
 * iOS: the same rows, read-only. No price, no button, no link to buy
 * elsewhere (App Store 3.1.1): `planView()` returns no actions there.
 */
import { useState } from 'react';
import { Linking, Platform, View } from 'react-native';
import {
  openPortal,
  planView,
  upgradeLink,
  billingErrorText,
  PlanError,
} from '../../plans/plan';
import { Button, Progress } from '../../ui/native';
import { SectionDivider, SectionHeader, SectionNote } from './section';
import { SettingsRow } from './settings-row';
import { usePlan, usePlanApi } from './use-plan';

export function PlanSection() {
  const plan = usePlan();
  const api = usePlanApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!plan) return null;
  const view = planView(plan, Platform.OS);

  const act = (key: 'upgrade' | 'manage') => {
    if (key === 'upgrade') {
      void Linking.openURL(upgradeLink('pro'));
      return;
    }
    setBusy(true);
    setError(null);
    openPortal(api)
      .then((url) => Linking.openURL(url))
      .catch((e: unknown) =>
        setError(billingErrorText(e instanceof PlanError ? e.code : '')),
      )
      .finally(() => setBusy(false));
  };

  return (
    <>
      <SectionHeader title="Plan" />
      {view.rows.map((r) => (
        <SettingsRow
          key={r.key}
          icon={r.key === 'devices' ? 'devices' : 'chart'}
          label={r.label}
          detail={r.detail}
          testID={`plan-${r.key}`}
        />
      ))}
      <View className="px-5 pb-2">
        <Progress
          variant="linear"
          value={view.fraction}
          accessibilityLabel="Cloud hours used"
          testID="plan-usage-bar"
        />
      </View>
      {view.actions.map((a) => (
        <View key={a.key} className="px-5 pb-2">
          <Button
            variant={a.key === 'upgrade' ? 'primary' : 'secondary'}
            label={a.label}
            loading={a.key === 'manage' && busy}
            fullWidth
            onPress={() => act(a.key)}
            testID={`plan-${a.key}`}
          />
        </View>
      ))}
      {error ? <SectionNote danger>{error}</SectionNote> : null}
      <SectionDivider />
    </>
  );
}
