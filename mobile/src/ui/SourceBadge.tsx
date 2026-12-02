/**
 * The automation source badge (rules: `./source.ts`): a small pill, glyph and
 * label, "⌥ GitHub". With `onPress` (the space header) a tap opens the
 * source; without it (the drawer row) it is only a label.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { SourceBadgeView } from './source';
import { usePalette } from './theme';

export function SourceBadge({
  badge,
  onPress,
  testID,
}: {
  badge: SourceBadgeView;
  onPress?: () => void;
  testID?: string;
}) {
  const p = usePalette();
  const body = (
    <>
      <Text style={[styles.glyph, { color: p.muted }]}>{badge.glyph}</Text>
      <Text style={[styles.label, { color: p.text }]}>{badge.label}</Text>
    </>
  );
  const pill = {
    backgroundColor: p.surfaceMuted,
    borderColor: p.border,
  };
  if (!onPress) {
    return (
      <View
        accessible
        accessibilityLabel={badge.a11y}
        testID={testID}
        style={[styles.pill, pill]}
      >
        {body}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={badge.a11y}
      testID={testID}
      hitSlop={6}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        pill,
        { opacity: pressed ? 0.75 : 1 },
      ]}
    >
      {body}
    </Pressable>
  );
}

/** The "PR" chip beside it: opens the PR's page. */
export function PrChip({
  onPress,
  testID,
}: {
  onPress: () => void;
  testID?: string;
}) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel="Open pull request"
      testID={testID}
      hitSlop={6}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        {
          backgroundColor: p.surfaceMuted,
          borderColor: p.border,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      <Text style={[styles.glyph, { color: p.muted }]}>↗</Text>
      <Text style={[styles.label, { color: p.text }]}>Pull request</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 24,
    paddingHorizontal: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  glyph: { fontSize: 12 },
  label: { fontSize: 12, fontWeight: '500' },
});
