/**
 * The right drawer: the open space's sub-space tree (docs/mobile.md
 * "Sub-space drawer"). A leftward swipe that starts at the right edge, or the
 * header's tree button, slides it in over the content; a tap on the scrim, a
 * rightward swipe or Back closes it. A tap on a row opens that space.
 *
 * ```text
 * ┌ content ──────────────┬ Sub-spaces ──────┐
 * │                       │ ‹ Retry on 429   │  up one level (a sub-space)
 * │   ◀─ swipe from the   │ ● Retry on 429   │  the space
 * │      right edge       │   ● Split crate  │  its sub-spaces, nested
 * │                       │     ● Move types │  ◀ current: tinted, bar
 * └───────────────────────┴──────────────────┘
 * closed   from the right edge: dx < −12 ─▶ opens   |dy| > 10 ─▶ fails
 * open     anywhere: dx > +5 ─▶ drags      |dy| > 5 ─▶ fails
 * ```
 *
 * The left drawer (spaces) is the shell's; while this one is open its swipe
 * is off (`useSpaceTree().open`), and a leftward move never starts it.
 */
import * as Haptics from 'expo-haptics';
import { router, type Href } from 'expo-router';
import { useCallback, useEffect, useMemo, type ReactNode } from 'react';
import {
  BackHandler,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  ReduceMotion,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { subSpaceHref } from '../shell/navigate';
import {
  closeSpaceTree,
  openSpaceTree,
  useSpaceTree,
} from '../state/spaceTree';
import {
  parentRow,
  treeMove,
  treeRows,
  type TreeRow,
  type TreeSource,
} from '../ui/spaceTree';
import { usePalette, toneColor } from '../ui/theme';
import { fontSize, radius, space } from '../ui/tokens';

const webDeps = <T extends unknown[]>(deps: T): T | undefined =>
  process.env.EXPO_OS === 'web' ? deps : undefined;

/** The strip at the right edge a swipe may start in. */
const EDGE = 24;
const OPEN_OFFSET = 12;
const MIN_OFFSET = 5;
const MIN_DISTANCE = 60;
const MIN_VELOCITY = 500;
const INDENT = space.md;
const MAX_WIDTH = 320;
const GAP_LEFT = 56;

const minmax = (v: number, lo: number, hi: number) => {
  'worklet';
  return Math.min(Math.max(v, lo), hi);
};

/** Moves to a row; the drawer closes first, so it isn't there on Back. */
export function openTreeRow(src: TreeSource, id: string): void {
  const move = treeMove(src, id);
  closeSpaceTree();
  switch (move.kind) {
    case 'stay':
      return;
    case 'root':
      router.dismissTo(move.path as Href);
      return;
    case 'push':
      router.push(subSpaceHref(move.openFrom, move.id));
      return;
    case 'replace':
      router.replace(subSpaceHref(move.openFrom, move.id));
      return;
  }
}

function Row({ row, src }: { row: TreeRow; src: TreeSource }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: row.current }}
      accessibilityLabel={`${row.title}, ${row.detail}${row.current ? ', open now' : ''}`}
      onPress={() => openTreeRow(src, row.id)}
      android_ripple={{ color: p.border }}
      style={({ pressed }) => [
        styles.row,
        { paddingLeft: space.lg + row.depth * INDENT },
        row.current && { backgroundColor: p.surfaceMuted },
        pressed && process.env.EXPO_OS !== 'android' && styles.pressed,
      ]}
      testID={`tree-row-${row.id}`}
    >
      {row.current ? (
        <View style={[styles.bar, { backgroundColor: p.accent }]} />
      ) : null}
      <View style={[styles.dot, { backgroundColor: toneColor(p, row.tone) }]} />
      <View style={styles.rowText}>
        <Text
          numberOfLines={1}
          style={[
            styles.title,
            { color: p.text },
            row.current && styles.current,
          ]}
        >
          {row.title}
        </Text>
        <Text numberOfLines={1} style={[styles.detail, { color: p.muted }]}>
          {row.detail}
        </Text>
      </View>
    </Pressable>
  );
}

function Panel({ src }: { src: TreeSource }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const rows = useMemo(() => treeRows(src), [src]);
  const up = useMemo(() => parentRow(src), [src]);
  return (
    <View
      style={[
        styles.panel,
        {
          backgroundColor: p.surface,
          borderColor: p.border,
          paddingTop: insets.top + space.md,
        },
      ]}
    >
      <Text
        accessibilityRole="header"
        style={[styles.heading, { color: p.muted }]}
      >
        Sub-spaces
      </Text>
      {up ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Up to ${up.title}`}
          onPress={() => openTreeRow(src, up.id)}
          style={({ pressed }) => [styles.up, pressed && styles.pressed]}
          testID="tree-up"
        >
          <Text style={[styles.upText, { color: p.accent }]} numberOfLines={1}>
            {`‹  ${up.title}`}
          </Text>
        </Pressable>
      ) : null}
      <ScrollView
        contentContainerStyle={{
          paddingBottom: insets.bottom + space.lg,
        }}
      >
        {rows.map((r) => (
          <Row key={r.id} row={r} src={src} />
        ))}
      </ScrollView>
    </View>
  );
}

export function SubSpaceDrawer({ children }: { children: ReactNode }) {
  const { width: layoutWidth } = useWindowDimensions();
  const width = Math.min(layoutWidth - GAP_LEFT, MAX_WIDTH);
  const tree = useSpaceTree((s) => s.tree);
  const open = useSpaceTree((s) => s.open) && tree !== null;
  const enabled = tree !== null;

  // 0 open, `width` closed.
  const x = useSharedValue(width);
  const startX = useSharedValue(0);
  const openValue = useSharedValue(open);

  const settle = useCallback(
    (isOpen: boolean, velocity?: number) => {
      'worklet';
      x.set(
        withSpring(isOpen ? 0 : width, {
          velocity,
          stiffness: 1000,
          damping: 500,
          mass: 3,
          overshootClamping: true,
          reduceMotion: ReduceMotion.Never,
        }),
      );
      scheduleOnRN(isOpen ? openSpaceTree : closeSpaceTree);
    },
    [width, x],
  );

  useEffect(() => {
    openValue.set(open);
    settle(open);
    if (open) Keyboard.dismiss();
  }, [open, settle, openValue]);

  useEffect(() => {
    if (!open) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      closeSpaceTree();
      return true;
    });
    return () => sub.remove();
  }, [open]);

  // A worklet copies what it captures to the UI thread; `Keyboard` is a
  // class instance it can't copy (it arrives `undefined`), so the call goes
  // through a function made here, as the left drawer's does.
  const dismissKeyboard = useCallback(() => Keyboard.dismiss(), []);
  const buzz = useCallback(() => {
    if (process.env.EXPO_OS !== 'web')
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, []);

  const pan = useMemo(() => {
    const g = Gesture.Pan()
      .onBegin(() => {
        'worklet';
        startX.set(x.get());
      })
      .onStart(() => {
        'worklet';
        scheduleOnRN(dismissKeyboard);
      })
      .onChange((e) => {
        'worklet';
        x.set(minmax(startX.get() + e.translationX, 0, width));
      })
      .onEnd((e) => {
        'worklet';
        const flung =
          (Math.abs(e.translationX) > MIN_OFFSET &&
            Math.abs(e.velocityX) > MIN_VELOCITY) ||
          Math.abs(e.translationX) > MIN_DISTANCE;
        const next = flung
          ? (e.velocityX === 0 ? e.translationX : e.velocityX) < 0
          : openValue.get();
        settle(next, e.velocityX);
        scheduleOnRN(buzz);
      })
      .maxPointers(1)
      .enabled(enabled);
    if (open) {
      g.activeOffsetX([-MIN_OFFSET, MIN_OFFSET]).failOffsetY([
        -MIN_OFFSET,
        MIN_OFFSET,
      ]);
    } else {
      // Only a leftward move that starts in the right edge strip.
      g.hitSlop({ right: 0, width: EDGE })
        .activeOffsetX(-OPEN_OFFSET)
        .failOffsetX(MIN_OFFSET)
        .failOffsetY([-10, 10]);
    }
    return g;
  }, [
    buzz,
    dismissKeyboard,
    enabled,
    open,
    openValue,
    settle,
    startX,
    width,
    x,
  ]);

  const scrim = useAnimatedStyle(
    () => ({ opacity: interpolate(x.value, [0, width], [0.32, 0]) }),
    webDeps([width, x]),
  );
  const slide = useAnimatedStyle(
    () => ({ transform: [{ translateX: x.value }] }),
    webDeps([x]),
  );

  return (
    <GestureDetector gesture={pan}>
      <View style={styles.fill}>
        <View
          style={styles.fill}
          aria-hidden={open}
          importantForAccessibility={open ? 'no-hide-descendants' : 'auto'}
        >
          {children}
        </View>
        <View
          pointerEvents={open ? 'auto' : 'none'}
          style={StyleSheet.absoluteFill}
        >
          <Animated.View style={[StyleSheet.absoluteFill, styles.scrim, scrim]}>
            <Pressable
              style={styles.fill}
              onPress={closeSpaceTree}
              accessibilityRole="button"
              accessibilityLabel="Close sub-spaces"
            />
          </Animated.View>
          <Animated.View
            aria-hidden={!open}
            importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
            style={[styles.side, { width }, slide]}
          >
            {tree ? <Panel src={tree} /> : null}
          </Animated.View>
        </View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  scrim: { backgroundColor: '#000' },
  side: { position: 'absolute', top: 0, bottom: 0, right: 0 },
  panel: {
    flex: 1,
    borderLeftWidth: StyleSheet.hairlineWidth,
    paddingTop: space.md,
  },
  heading: {
    fontSize: fontSize.small,
    paddingHorizontal: space.lg,
    paddingBottom: space.sm,
  },
  up: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: space.lg,
  },
  upText: { fontSize: fontSize.body },
  row: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingRight: space.lg,
    paddingVertical: space.sm,
    borderRadius: radius.sm,
  },
  rowText: { flex: 1, minWidth: 0 },
  pressed: { opacity: 0.6 },
  bar: { position: 'absolute', left: 0, top: 8, bottom: 8, width: 2 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  title: { fontSize: fontSize.body },
  current: { fontWeight: '500' },
  detail: { fontSize: fontSize.small },
});
