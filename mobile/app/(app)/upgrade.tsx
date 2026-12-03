/**
 * `/upgrade?plan=pro|team[&seats=n]` (web only): starts Stripe Checkout.
 * The route sits in the signed-in group, so the auth gate asks for sign-in
 * first (`src/plans/intent.ts` brings the user back here).
 *
 * ```text
 * web, Pro    ─▶ POST /v1/billing/checkout {plan:'pro'} ─▶ {url} ─▶ location.assign(url)
 * web, Team   ─▶ seats input (≥ 1) ─▶ Continue ─▶ the same with seats
 * errors      ─▶ billing.forbidden | unavailable | already_subscribed (+ Manage billing)
 * iOS, Android ─▶ redirected to Settings (the app sells nothing; Android's Upgrade
 *                 button opens this page in the browser)
 * ```
 */
import { Redirect, useLocalSearchParams, type Href } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Linking, Platform, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { usePlanApi } from '../../src/components/settings';
import {
  openPortal,
  parseUpgradeParams,
  planName,
  runUpgrade,
} from '../../src/plans/plan';
import { Notice } from '../../src/ui/kit';
import { Button, TextField } from '../../src/ui/native';
import { usePalette } from '../../src/ui/theme';

export default function UpgradeScreen() {
  if (Platform.OS !== 'web') return <Redirect href={'/settings' as Href} />;
  return <UpgradeWeb />;
}

function UpgradeWeb() {
  const params = useLocalSearchParams<{ plan?: string; seats?: string }>();
  const wish = parseUpgradeParams(params.plan, params.seats);
  const api = usePlanApi();
  const p = usePalette();
  const [seats, setSeats] = useState(String(wish.seats));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; portal: boolean } | null>(
    null,
  );
  const started = useRef(false);

  const go = (n: number) => {
    setBusy(true);
    setError(null);
    runUpgrade(api, { plan: wish.plan, seats: n })
      .then((r) => {
        if (r.kind === 'redirect') {
          window.location.assign(r.url);
          return;
        }
        setError({ text: r.message, portal: r.portal });
        setBusy(false);
      })
      .catch(() => setBusy(false));
  };

  // Pro needs nothing more: straight to Checkout.
  useEffect(() => {
    if (wish.plan === 'pro' && !started.current) {
      started.current = true;
      go(1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const portal = () => {
    openPortal(api)
      .then((url) => Linking.openURL(url))
      .catch(() =>
        setError({
          text: 'Billing is not available right now.',
          portal: false,
        }),
      );
  };

  const n = Math.floor(Number(seats));
  const seatsOk = Number.isFinite(n) && n >= 1;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.background }}>
      <View style={{ padding: 24, gap: 16, maxWidth: 480 }}>
        <Text
          accessibilityRole="header"
          style={{ color: p.text, fontSize: 24, fontWeight: '600' }}
        >
          Upgrade to {planName(wish.plan)}
        </Text>
        {wish.plan === 'team' ? (
          <>
            <Text style={{ color: p.muted }}>Seats</Text>
            <TextField
              value={seats}
              onChangeText={setSeats}
              placeholder="Seats"
              accessibilityLabel="Seats"
              submitLabel="go"
              onSubmit={() => seatsOk && go(n)}
              testID="upgrade-seats"
            />
            <Button
              variant="primary"
              label="Continue to checkout"
              disabled={!seatsOk}
              loading={busy}
              fullWidth
              onPress={() => go(n)}
              testID="upgrade-continue"
            />
          </>
        ) : busy ? (
          <Text style={{ color: p.muted }}>Taking you to checkout…</Text>
        ) : null}
        {error ? <Notice tone="danger">{error.text}</Notice> : null}
        {error?.portal ? (
          <Button label="Manage billing" onPress={portal} />
        ) : null}
      </View>
    </SafeAreaView>
  );
}
