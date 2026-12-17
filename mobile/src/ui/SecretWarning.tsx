/**
 * Above the composer while the message holds something that looks like a
 * secret (docs/spaces.md "Secrets"): sent as is, it would go to the model and
 * stay in the chat. "Store as secret instead" takes the value out of the
 * text (`$NAME` in its place) so it can't reach a draft or the history; it
 * goes sealed for the computer's device key, into its project's keychain.
 * "Send with the key redacted" sends the message and the computer does the
 * same before anything is saved; there is no way to send it raw from here.
 */
import { StyleSheet, Text, View } from 'react-native';
import { Button } from './native';
import { SEND_REDACTED } from './secretRules';
import type { SecretHit } from './secrets';
import { usePalette } from './theme';

export function SecretWarning({
  hits,
  onStore,
  onSendRedacted,
}: {
  hits: readonly SecretHit[];
  onStore: () => void;
  onSendRedacted: () => void;
}) {
  const p = usePalette();
  const kinds = [...new Set(hits.map((h) => h.kind))].join(', ');
  return (
    <View style={styles.box} accessibilityRole="alert" testID="secret-warning">
      <Text style={[styles.title, { color: p.warning }]}>
        This looks like a secret ({kinds}).
      </Text>
      <Text style={[styles.hint, { color: p.muted }]}>
        Sent as is, it would go to the model and stay in this chat’s history.
        {
          ' Store it instead, or send the message and the computer keeps the key in its keychain and puts a $NAME the agent can use in its place.'
        }
      </Text>
      <View style={styles.buttons}>
        <Button
          label="Store as secret instead"
          variant="primary"
          pill
          onPress={onStore}
        />
        <Button
          label={SEND_REDACTED}
          variant="secondary"
          pill
          onPress={onSendRedacted}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 6 },
  title: { fontSize: 14, fontWeight: '600' },
  hint: { fontSize: 12, lineHeight: 17 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
