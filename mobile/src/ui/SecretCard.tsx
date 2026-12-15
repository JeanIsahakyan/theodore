/**
 * The agent's `secret_request` on this phone (docs/spaces.md "Secrets"): the
 * desktop's secure card. A masked field and two buttons; the value goes
 * sealed for the host's pinned key over the fleet (the cloud relays
 * ciphertext) and into its Keychain. It lives in this component's state
 * only: no store, no draft, no log, no error text, gone once sent.
 */
import { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { useServices } from '../services';
import type { QuestionView } from '../fleet/types';
import { Notice } from './kit';
import { errorText } from './logic';
import { Button } from './native';
import { SAVE_TO_PROJECT, USE_ONCE, type SecretAsk } from './secretRules';
import { usePalette } from './theme';

export function SecretCard({
  question,
  ask,
  from,
}: {
  question: QuestionView;
  ask: SecretAsk;
  from: string;
}) {
  const { fleet } = useServices();
  const p = usePalette();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Leaving the screen lets the value go.
  useEffect(() => () => setValue(''), []);
  const send = (save: boolean) => {
    if (!value.trim() || busy) return;
    setBusy(true);
    setError(null);
    fleet
      .answerSecret(question.space, question.askId, value, save)
      .then(() => setValue(''))
      // Kept for a retry; the message is the refusal's words, never the value.
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  const empty = !value.trim();
  return (
    <View
      className="rounded-[22px] border bg-card"
      style={[styles.card, { borderColor: `${p.warning}66` }]}
      testID="secret-card"
    >
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: p.warning }]} />
        <Text selectable style={[styles.from, { color: p.warning }]}>
          {from} needs a secret
        </Text>
      </View>
      <Text selectable style={[styles.question, { color: p.text }]}>
        <Text style={styles.mono}>{ask.name}</Text> — {ask.reason}
      </Text>
      <TextInput
        accessibilityLabel={`Value for ${ask.name}`}
        testID="secret-input"
        value={value}
        onChangeText={setValue}
        placeholder="Paste the value"
        placeholderTextColor={p.muted}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        autoComplete="off"
        textContentType="none"
        importantForAutofill="no"
        contextMenuHidden
        editable={!busy}
        style={[
          styles.field,
          {
            backgroundColor: p.background,
            borderColor: p.border,
            color: p.text,
          },
        ]}
      />
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <View style={styles.buttons}>
        <Button
          label={SAVE_TO_PROJECT}
          variant="primary"
          pill
          disabled={empty || busy}
          onPress={() => send(true)}
        />
        <Button
          label={USE_ONCE}
          variant="secondary"
          pill
          disabled={empty || busy}
          onPress={() => send(false)}
        />
      </View>
      <Text style={[styles.hint, { color: p.muted }]}>
        Kept in the computer’s keychain; the agent never sees it.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { padding: 16, gap: 12, borderCurve: 'continuous' },
  head: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  from: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  question: { fontSize: 15, lineHeight: 22 },
  mono: { fontFamily: 'Menlo', fontWeight: '600' },
  field: {
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    borderCurve: 'continuous',
  },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  hint: { fontSize: 12 },
});
