/**
 * The context ring in a space's header: a thin circle filling clockwise with
 * how much of the agent's context window is used (rules: `./contextMeter.ts`),
 * quiet while it is fine, amber from 70 %, red from 90 %. A tap says the
 * numbers in the toast: "Context: 158k / 200k tokens (79%)". Without a
 * window (the CLI hasn't said yet) the ring is empty and the tap still
 * says the tokens.
 *
 * ```text
 *   ◔  ◑  ◕        20 pt, 2 pt stroke, 44 pt touch target
 * ```
 */
import { Pressable, StyleSheet } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { showToast } from '../state/toast';
import { ringMessage, type ContextMeter } from './contextMeter';
import { useLevelColor } from './ContextMeterChip';
import { usePalette } from './theme';

export const RING_SIZE = 20;
const STROKE = 2;

export function ContextRing({ meter }: { meter: ContextMeter }) {
  const p = usePalette();
  const color = useLevelColor()(meter.level);
  const r = (RING_SIZE - STROKE) / 2;
  const c = 2 * Math.PI * r;
  const fill = ((meter.percent ?? 0) / 100) * c;
  const mid = RING_SIZE / 2;
  return (
    <Pressable
      onPress={() => showToast({ text: ringMessage(meter) })}
      accessibilityRole="button"
      accessibilityLabel={ringMessage(meter)}
      hitSlop={12}
      style={({ pressed }) => [styles.hit, pressed && styles.pressed]}
      testID="context-ring"
    >
      <Svg
        width={RING_SIZE}
        height={RING_SIZE}
        // From 12 o'clock: a circle starts at 3.
        style={styles.start}
      >
        <Circle
          cx={mid}
          cy={mid}
          r={r}
          stroke={p.border}
          strokeWidth={STROKE}
          fill="none"
        />
        {meter.percent != null && meter.percent > 0 ? (
          <Circle
            cx={mid}
            cy={mid}
            r={r}
            stroke={color}
            strokeWidth={STROKE}
            strokeLinecap="round"
            strokeDasharray={`${fill} ${c}`}
            fill="none"
          />
        ) : null}
      </Svg>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  hit: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { opacity: 0.6 },
  start: { transform: [{ rotate: '-90deg' }] },
});
