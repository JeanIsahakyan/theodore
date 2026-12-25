// Adapted from EvanBacon/chat-template (MIT)
/**
 * iOS: bar button items on the native navigation bar (Liquid Glass on
 * iOS 26+, the classic bar before). Rendered by the shell's top-level
 * screens: Home and a space (no Back: the drawer is how you leave it).
 *
 * ```text
 * [☰]          New space             [✎]
 * [☰]      fix the login bug…     [◔][≡][✎]   a space: two lines, the
 *                                              context ring, sub-spaces
 *          on mac-A · Running
 * ```
 */
import { Stack } from 'expo-router';
import { useWindowDimensions } from 'react-native';
import { usePalette } from '../ui/theme';
import { useHeaderActions, type MainHeaderProps } from './header-actions';
import { openSpaceTree, useSpaceTree } from '../state/spaceTree';
import { RingSlot } from './space-tools';
import { TitleStack } from './space-title';

/** Room left for the bar's items on both sides. */
const SIDES = 190;

export function MainHeader({ title, subtitle, onNewSpace }: MainHeaderProps) {
  const p = usePalette();
  const { width } = useWindowDimensions();
  const { openDrawer, newSpace } = useHeaderActions(onNewSpace);
  const hasTree = useSpaceTree((s) => s.tree !== null);
  const hasRing = useSpaceTree((s) => s.meter !== null);
  return (
    <>
      <Stack.Screen
        options={{
          title,
          headerBackVisible: false,
          ...(subtitle
            ? {
                headerTitle: () => (
                  <TitleStack
                    title={title}
                    subtitle={subtitle}
                    maxWidth={Math.max(120, width - SIDES)}
                  />
                ),
              }
            : null),
        }}
      />
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button
          icon="line.3.horizontal"
          accessibilityLabel="Open menu"
          tintColor={p.text}
          onPress={openDrawer}
        />
      </Stack.Toolbar>
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.View hidden={!hasRing}>
          <RingSlot />
        </Stack.Toolbar.View>
        <Stack.Toolbar.Button
          hidden={!hasTree}
          icon="list.bullet.indent"
          accessibilityLabel="Sub-spaces"
          tintColor={p.text}
          onPress={openSpaceTree}
        />
        <Stack.Toolbar.Button
          icon="square.and.pencil"
          accessibilityLabel="New space"
          tintColor={p.text}
          onPress={newSpace}
        />
      </Stack.Toolbar>
    </>
  );
}
