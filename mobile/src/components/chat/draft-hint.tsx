/**
 * The quiet line over a focused composer when a newer draft of its space
 * came from another device: "Newer draft from iPhone · Use" (Use replaces
 * the text; docs/mobile.md "Drafts").
 */
import { Pressable, Text, View } from 'react-native';
import { draftHintText } from './use-draft';

export function DraftHint({
  from,
  onUse,
}: {
  from: string;
  onUse: () => void;
}) {
  return (
    <View className="flex-row items-center gap-1 px-2" testID="draft-hint">
      <Text
        className="shrink text-[13px] text-muted-foreground"
        numberOfLines={1}
      >
        {draftHintText(from)} ·
      </Text>
      <Pressable
        onPress={onUse}
        accessibilityRole="button"
        accessibilityLabel="Use the newer draft"
        hitSlop={8}
        className="active:opacity-60"
      >
        <Text className="text-[13px] font-medium text-primary">Use</Text>
      </Pressable>
    </View>
  );
}
