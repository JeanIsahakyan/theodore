/**
 * `/automation/link?token=…`: links the Slack or Linear user the bot
 * replied to with this Theodore account (src/ui/automationLink.ts,
 * docs/automation.md "Triggers"). The `(app)` group's auth gate signs in
 * first; then one POST, and a sentence saying how it went.
 */
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { MainHeader } from '../../../src/components/main-header';
import { config } from '../../../src/config';
import { useServices } from '../../../src/services';
import { useGlassHeaderInset } from '../../../src/shell/glassHeader';
import { backHome } from '../../../src/shell/navigate';
import {
  linkAutomation,
  providerName,
  type LinkResult,
} from '../../../src/ui/automationLink';
import { Empty } from '../../../src/ui/kit';
import { Button } from '../../../src/ui/native';
import { usePalette } from '../../../src/ui/theme';

const LINKING = 'Linking your account…';

export default function AutomationLinkScreen() {
  const { token } = useLocalSearchParams<{ token?: string }>();
  const { auth } = useServices();
  const p = usePalette();
  const top = useGlassHeaderInset();
  const [result, setResult] = useState<LinkResult | null>(null);

  useEffect(() => {
    let live = true;
    void linkAutomation(typeof token === 'string' ? token : '', {
      cloudUrl: config.cloudUrl,
      accessToken: () => auth.accessToken(),
      fetch: (url, init) => fetch(url, init),
    }).then((r) => {
      if (live) setResult(r);
    });
    return () => {
      live = false;
    };
  }, [token, auth]);

  const title =
    result === null
      ? LINKING
      : result.kind === 'linked'
        ? `Linked${result.login ? ` ${result.login}` : ''}${
            result.provider ? ` on ${providerName(result.provider)}` : ''
          }`
        : 'Not linked';
  const hint =
    result === null
      ? undefined
      : result.kind === 'linked'
        ? 'Mention Theodore again in the thread to start the task.'
        : result.message;

  return (
    <View style={{ paddingTop: top }}>
      <MainHeader title="Automation" />
      <Empty title={title} hint={hint}>
        {result === null ? (
          <ActivityIndicator
            accessibilityLabel={LINKING}
            color={p.muted}
            style={{ marginTop: 12 }}
          />
        ) : (
          <View style={{ marginTop: 16 }}>
            <Button
              label="Home"
              onPress={backHome}
              testID="automation-link-home"
            />
          </View>
        )}
      </Empty>
    </View>
  );
}
