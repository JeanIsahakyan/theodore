/**
 * Settings → Cloud (docs/cloud-spaces.md "Desktop and phone"): the agent
 * tokens cloud spaces run with, and this month's usage.
 *
 * ```text
 * AGENTS
 * Claude   Connected · updated Dec 1, 2026     › ─▶ Replace / Remove
 * Codex    Not connected                       › ─▶ the secure field
 * GITHUB   Link GitHub from the desktop app.
 * USAGE    2.1 of 40 h used this month · Pro · 1 of 5 running
 * ```
 *
 * A pasted value lives in the field until Save, then goes to the cloud
 * once (src/cloud/secrets.ts); it's never shown back or logged.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import {
  SectionDivider,
  SectionHeader,
  SectionNote,
  SettingsRow,
  SettingsScroll,
} from '../../../src/components/settings';
import {
  createCloudSecrets,
  secretsErrorText,
} from '../../../src/cloud/secrets';
import { config } from '../../../src/config';
import { useServices } from '../../../src/services';
import { useFleetState } from '../../../src/state/fleet';
import {
  KIND_CHOICE_LABEL,
  cloudUsage,
  kindsFor,
  secretRows,
  type SecretAgent,
  type SecretKind,
  type StoredSecret,
} from '../../../src/ui/cloud';
import { confirm } from '../../../src/ui/native';
import { usePalette } from '../../../src/ui/theme';

export default function CloudSettingsScreen() {
  const { auth } = useServices();
  const p = usePalette();
  const devices = useFleetState((s) => s.devices);
  const usage = useMemo(() => cloudUsage(devices), [devices]);
  const client = useMemo(
    () =>
      createCloudSecrets({
        cloudUrl: config.cloudUrl,
        accessToken: () => auth.accessToken(),
        fetch: (url, init) => fetch(url, init),
      }),
    [auth],
  );
  const [stored, setStored] = useState<StoredSecret[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<SecretAgent | null>(null);
  const [kind, setKind] = useState<SecretKind>('api_key');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      setStored(await client.list());
    } catch (e) {
      setError(secretsErrorText(e));
    }
  }, [client]);
  useEffect(() => {
    let live = true;
    client.list().then(
      (list) => live && setStored(list),
      (e: unknown) => live && setError(secretsErrorText(e)),
    );
    return () => {
      live = false;
    };
  }, [client]);

  const act = async (op: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await op();
      setEditing(null);
      await reload();
    } catch (e) {
      setError(secretsErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  const save = (agent: SecretAgent) => {
    const v = value;
    // Out of the field whatever the answer: a failed save is pasted again.
    setValue('');
    void act(() => client.put(agent, kind, v));
  };
  const remove = async (agent: SecretAgent, label: string) => {
    const ok = await confirm({
      title: `Remove ${label}'s token from the cloud?`,
      message: 'Cloud spaces stop running it until you connect it again.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (ok) void act(() => client.remove(agent));
  };

  return (
    <SettingsScroll testID="settings-cloud">
      <SectionHeader title="Agents" />
      {secretRows(stored ?? []).map((r) => (
        <View key={r.agent}>
          <SettingsRow
            icon="cloud"
            label={r.label}
            detail={stored ? r.status : '…'}
            disabled={!stored || busy}
            accessibilityLabel={`${r.label}, ${r.status}`}
            onPress={() => {
              setEditing(editing === r.agent ? null : r.agent);
              setKind('api_key');
              setValue('');
            }}
            testID={`cloud-agent-${r.agent}`}
          />
          {editing === r.agent ? (
            <View className="gap-2 px-5 pb-3">
              {kindsFor(r.agent).length > 1 ? (
                <View className="flex-row flex-wrap gap-2">
                  {kindsFor(r.agent).map((k) => (
                    <Pressable
                      key={k}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: kind === k }}
                      onPress={() => setKind(k)}
                      className={`rounded-full px-3 py-1.5 ${kind === k ? 'bg-foreground' : 'bg-muted'}`}
                    >
                      <Text
                        className={`text-[13px] ${kind === k ? 'text-background' : 'text-foreground'}`}
                      >
                        {KIND_CHOICE_LABEL[k]}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
              <TextInput
                value={value}
                onChangeText={setValue}
                secureTextEntry
                autoCorrect={false}
                autoCapitalize="none"
                autoComplete="off"
                textContentType="none"
                placeholder={
                  kind === 'oauth_token' ? 'sk-ant-oat…' : 'Paste the key'
                }
                placeholderTextColor={p.muted}
                accessibilityLabel={`${r.label} ${KIND_CHOICE_LABEL[kind]}`}
                className="h-10 rounded-xl bg-muted px-3 text-[16px] text-foreground"
                testID={`cloud-secret-${r.agent}`}
              />
              <View className="flex-row gap-4">
                <Pressable
                  accessibilityRole="button"
                  disabled={busy || !value.trim()}
                  onPress={() => save(r.agent)}
                >
                  <Text className="text-[15px] font-semibold text-foreground">
                    {r.connected ? 'Replace' : 'Connect'}
                  </Text>
                </Pressable>
                {r.connected ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void remove(r.agent, r.label)}
                  >
                    <Text className="text-[15px] text-danger">Remove</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ))}
      {error ? <SectionNote danger>{error}</SectionNote> : null}
      <SectionNote>
        Your own Claude, Codex or Gemini key, stored encrypted in Theodore’s
        cloud for your cloud spaces only. It’s never shown again.
      </SectionNote>

      <SectionDivider />
      <SectionHeader title="GitHub" />
      <SectionNote>Link GitHub from the desktop app.</SectionNote>

      {usage ? (
        <>
          <SectionDivider />
          <SectionHeader title="Usage this month" />
          <SettingsRow
            icon="chart"
            label={usage.usage}
            detail={usage.plan || undefined}
            subtitle={usage.running ?? undefined}
            testID="cloud-usage"
          />
        </>
      ) : null}
    </SettingsScroll>
  );
}
