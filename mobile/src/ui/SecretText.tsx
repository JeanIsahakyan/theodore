/**
 * A message of yours with its secret references as chips (docs/spaces.md
 * "Secrets"): `$GITHUB_TOKEN`, where the computer put a key it took out of
 * the text, and `••••$NAME`, the mask of a value. Plain text stays a plain
 * string, so the bubble is what it was.
 */
import type { ReactNode } from 'react';
import { Text } from 'react-native';
import { splitSecretRefs } from './secrets';

export function userText(text: string): ReactNode {
  const parts = splitSecretRefs(text);
  if (parts.length === 1 && !parts[0]!.name) return text;
  return (
    <Text className="text-base leading-[22px] text-foreground">
      {parts.map((part, i) =>
        part.name ? (
          <Text
            key={i}
            testID="secret-chip"
            className="font-mono text-[15px] font-semibold text-accent"
          >
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
