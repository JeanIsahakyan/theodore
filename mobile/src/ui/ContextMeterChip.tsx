/**
 * The context meter above the composer (rules: `./contextMeter.ts`): a small
 * bar and "158k / 200k" in the level's color; a press opens the details
 * line, another closes it.
 *
 * ```text
 *  ▰▰▰▰▰▱▱▱  158k / 200k
 *  Context: 158k / 200k tokens (79%)
 *  The agent will compact soon
 * ```
 */
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ContextLevel, ContextMeter as Meter } from './contextMeter';
import { usePalette } from './theme';

export function useLevelColor(): (l: ContextLevel) => string {
  const p = usePalette();
  return (l) =>
    l === 'danger' ? p.danger : l === 'warn' ? p.warning : p.muted;
}

export function ContextMeterChip({ meter }: { meter: Meter }) {
  const p = usePalette();
  const color = useLevelColor()(meter.level);
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.wrap}>
      <Pressable
        onPress={() => setOpen((o) => !o)}
        accessibilityRole="button"
        accessibilityLabel={meter.detail}
        accessibilityState={{ expanded: open }}
        hitSlop={8}
        style={styles.row}
        testID="context-meter"
      >
        {meter.percent != null ? (
          <View style={[styles.track, { backgroundColor: p.surfaceMuted }]}>
            <View
              style={[
                styles.fill,
                { backgroundColor: color, width: `${meter.percent}%` },
              ]}
            />
          </View>
        ) : null}
        <Text style={[styles.text, { color }]}>{meter.short}</Text>
      </Pressable>
      {open ? (
        <View accessibilityLiveRegion="polite">
          <Text style={[styles.text, { color: p.text }]}>{meter.detail}</Text>
          {meter.hint ? (
            <Text style={[styles.text, { color }]}>{meter.hint}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  track: { width: 48, height: 4, borderRadius: 2, overflow: 'hidden' },
  fill: { height: 4, borderRadius: 2 },
  text: { fontSize: 12 },
});
