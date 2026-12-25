/**
 * Home's run card (docs/mobile.md "New space"): where the space runs and
 * with what, three rows you can read at a glance and change with one tap.
 *
 * ```text
 * ╭──────────────────────────────────────────╮
 * │ Runs on   ● mac-A                Edit  ›│  computer sheet (+ Mode)
 * ├──────────────────────────────────────────┤
 * │ Project   theodore                     ›│  project sheet
 * ├──────────────────────────────────────────┤
 * │ Model     Opus 4.1        Claude · High ›│  model sheet
 * ╰──────────────────────────────────────────╯
 * ```
 *
 * The same sheets as everywhere (`useSheet`: an iOS formSheet route, an
 * Android Compose sheet, a web modal). A computer's only project: that row
 * has no ›, opens nothing. A host that lists nothing to choose: no model row.
 */
import { Pressable, Text, View } from 'react-native';
import { running, runningA11y } from '../../ui/agents';
import { MODE_LABEL } from '../../ui/logic';
import { offersChoice } from '../../ui/modelPicker';
import { computerDetail, modelRow } from '../../ui/runCard';
import { usePalette } from '../../ui/theme';
import { SymbolImage } from '../symbol-image';
import { useSheet } from './sheet-host';
import type { SheetKind } from './types';
import { usePickerContext, useHome } from './use-picker';

export function RunCard({ disabled }: { disabled?: boolean }) {
  const p = usePalette();
  const { device, project, mode } = useHome();
  const { agents, pick, current } = usePickerContext(null);
  if (!device || !project) return null;
  const now = running(agents, pick, current);
  const model =
    now && offersChoice(agents) ? modelRow(now, agents.length) : null;
  return (
    <View
      testID="start-where"
      className="w-full overflow-hidden rounded-2xl"
      style={{
        backgroundColor: p.surface,
        borderWidth: 1,
        borderColor: p.border,
      }}
    >
      <Row
        sheet="computer"
        label="Runs on"
        value={device.name}
        detail={computerDetail(mode)}
        dot={p.success}
        a11y={`Runs on ${device.name}, ${MODE_LABEL[mode]}`}
        disabled={disabled}
        testID="start-computer"
      />
      <Row
        sheet="project"
        label="Project"
        value={project.name}
        a11y={`Project ${project.name}`}
        fixed={device.projects.length <= 1}
        disabled={disabled}
        testID="start-project"
        rule
      />
      {model && now ? (
        <Row
          sheet="model"
          label="Model"
          value={model.value}
          detail={model.detail}
          a11y={`Agent: ${runningA11y(now)}`}
          disabled={disabled}
          testID="start-model"
          rule
        />
      ) : null}
    </View>
  );
}

function Row({
  sheet,
  label,
  value,
  detail,
  dot,
  a11y,
  fixed,
  disabled,
  testID,
  rule,
}: {
  sheet: SheetKind;
  label: string;
  value: string;
  detail?: string | null;
  /** A status dot before the value (the computer is online). */
  dot?: string;
  a11y: string;
  fixed?: boolean;
  disabled?: boolean;
  testID: string;
  /** A hairline above. */
  rule?: boolean;
}) {
  const p = usePalette();
  const s = useSheet(sheet);
  return (
    <>
      <Pressable
        accessibilityRole={fixed ? 'text' : 'button'}
        accessibilityLabel={a11y}
        accessibilityState={{ expanded: s.isOpen, disabled: !!disabled }}
        disabled={disabled || fixed}
        onPress={s.open}
        testID={testID}
        android_ripple={fixed ? undefined : { color: p.surfaceMuted }}
        className={`h-14 flex-row items-center gap-3 px-4 ${fixed ? '' : 'active:opacity-60'} ${disabled ? 'opacity-45' : ''}`}
        style={rule ? { borderTopWidth: 1, borderTopColor: p.border } : null}
      >
        <Text className="w-16 text-[13px] text-muted-foreground">{label}</Text>
        {dot ? (
          <View
            className="h-2 w-2 rounded-full"
            style={{ backgroundColor: dot }}
          />
        ) : null}
        <Text
          numberOfLines={1}
          className="shrink text-[16px] font-medium text-foreground"
          style={{ fontVariant: ['tabular-nums'] }}
        >
          {value}
        </Text>
        <View className="min-w-2 flex-1" />
        {detail ? (
          <Text
            numberOfLines={1}
            className="max-w-[40%] text-[13px] text-muted-foreground"
          >
            {detail}
          </Text>
        ) : null}
        {fixed ? null : (
          <SymbolImage name="chevron.right" size={12} color={p.muted} />
        )}
      </Pressable>
      {s.element}
    </>
  );
}
