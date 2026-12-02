// Adapted from EvanBacon/chat-template (MIT)
/**
 * The composer on web (props: `./types.ts`): a card with a soft shadow,
 * the field over a footer row of chips and the send button. Enter sends,
 * Shift+Enter is a newline.
 */
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type TextInputKeyPressEvent,
} from 'react-native';
import { usePalette } from '../../ui/theme';
import { SymbolImage } from '../symbol-image';
import type { PromptInputProps } from './types';

export function PromptInput({
  value,
  onChangeText,
  onSubmit,
  placeholder = 'Message',
  disabled,
  editable,
  sending,
  running,
  onStop,
  stopping,
  queue,
  canSubmit,
  above,
  leading,
  trailing,
  error,
  hint,
  onFocus,
  onBlur,
  autoFocus,
  maxLength = 20_000,
  submitLabel = 'Send',
  inputRef,
  testID,
}: PromptInputProps) {
  const p = usePalette();
  const sendable = (canSubmit ?? value.trim() !== '') && !disabled && !sending;
  const turnRuns = !!running && !!onStop;
  // Queueing: Stop on its own button, Send stays.
  const both = turnRuns && !!queue;
  const stopMode = turnRuns && !both;
  const busy = !!sending || (stopMode && !!stopping);
  const enabled = busy ? false : stopMode ? !disabled : sendable;

  const press = () => {
    if (!enabled) return;
    if (stopMode) onStop?.();
    else onSubmit();
  };

  const onKeyPress = (e: TextInputKeyPressEvent) => {
    const ev = e.nativeEvent as TextInputKeyPressEvent['nativeEvent'] & {
      shiftKey?: boolean;
      isComposing?: boolean;
    };
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      e.preventDefault();
      if (!stopMode) press();
    }
  };

  return (
    <View testID={testID} className="w-full gap-2">
      {error ? (
        <View className="flex-row items-center gap-2 rounded-xl bg-card px-3 py-2.5">
          <View className="h-2 w-2 rounded-full bg-danger" />
          <Text selectable className="flex-1 text-xs text-muted-foreground">
            {error}
          </Text>
        </View>
      ) : null}
      {hint}
      <View
        className="w-full rounded-2xl border border-border bg-card"
        style={{ boxShadow: '0 2px 8px rgba(0,0,0,0.06)' }}
      >
        {above}
        <TextInput
          ref={inputRef}
          nativeID="composer"
          value={value}
          onChangeText={onChangeText}
          onFocus={onFocus}
          onBlur={onBlur}
          placeholder={placeholder}
          placeholderTextColor={p.muted}
          accessibilityLabel={placeholder}
          editable={editable ?? !disabled}
          autoFocus={autoFocus}
          maxLength={maxLength}
          multiline
          onKeyPress={onKeyPress}
          className="min-h-20 w-full bg-transparent px-4 pt-3.5 pb-1.5 text-[15px] leading-relaxed text-foreground"
          style={
            { maxHeight: 200, resize: 'none', outlineStyle: 'none' } as object
          }
        />
        <View className="flex-row items-center gap-2 px-3 pb-3">
          {/* Chips scroll sideways when they don't fit. */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            className="flex-1"
            contentContainerClassName="items-center gap-2"
          >
            {leading}
          </ScrollView>
          {trailing}
          {both ? (
            <Pressable
              onPress={() => {
                if (!stopping) onStop?.();
              }}
              disabled={!!disabled || !!stopping}
              accessibilityRole="button"
              accessibilityLabel="Stop"
              accessibilityState={{ disabled: !!disabled, busy: !!stopping }}
              className="h-8 w-8 items-center justify-center rounded-xl bg-muted hover:opacity-85"
            >
              {stopping ? (
                <ActivityIndicator size="small" color={p.text} />
              ) : (
                <SymbolImage name="stop" size={12} color={p.text} />
              )}
            </Pressable>
          ) : null}
          <Pressable
            onPress={press}
            disabled={!enabled}
            accessibilityRole="button"
            accessibilityLabel={stopMode ? 'Stop' : submitLabel}
            accessibilityState={{ disabled: !enabled, busy }}
            className={`h-8 w-8 items-center justify-center rounded-xl ${enabled || busy ? 'bg-foreground hover:opacity-85' : 'bg-muted'}`}
          >
            {busy ? (
              <ActivityIndicator size="small" color={p.background} />
            ) : (
              <SymbolImage
                name={stopMode ? 'stop' : 'arrow.up'}
                size={stopMode ? 12 : 16}
                color={enabled ? p.background : p.muted}
              />
            )}
          </Pressable>
        </View>
      </View>
    </View>
  );
}
