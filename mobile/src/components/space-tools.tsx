/**
 * What a space's header holds beside "new space": the context ring and the
 * button of the right drawer (its sub-space tree). Both read the shell's
 * store (`src/state/spaceTree.ts`), which the open screen fills, and show
 * only when there is something to show.
 *
 * ```text
 * ... [◔] [⋮≡] [✎]      ring · sub-spaces · new space
 * ```
 */
import { Pressable, View } from 'react-native';
import { openSpaceTree, useSpaceTree } from '../state/spaceTree';
import { ContextRing } from '../ui/ContextRing';
import { usePalette } from '../ui/theme';
import { SymbolImage } from './symbol-image';

export function TreeButton({ color }: { color?: string }) {
  const p = usePalette();
  return (
    <Pressable
      onPress={openSpaceTree}
      accessibilityRole="button"
      accessibilityLabel="Sub-spaces"
      hitSlop={4}
      className="h-9 w-9 items-center justify-center rounded-lg active:bg-accent"
      testID="space-tree-button"
    >
      <SymbolImage name="tree" size={18} color={color ?? p.text} />
    </Pressable>
  );
}

/** The ring, when the agent reports its context. */
export function RingSlot() {
  const meter = useSpaceTree((s) => s.meter);
  return meter ? <ContextRing meter={meter} /> : null;
}

/** Ring and tree button, for headers that draw them as one RN view. */
export function SpaceTools({ color }: { color?: string }) {
  const hasTree = useSpaceTree((s) => s.tree !== null);
  return (
    <View className="flex-row items-center">
      <RingSlot />
      {hasTree ? <TreeButton color={color} /> : null}
    </View>
  );
}
