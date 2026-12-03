/** Settings → Organization → Policies: which agents, models, modes and
 *  efforts members' spaces may use, and their cloud hours. `null` on a
 *  rule is no limit. */
import { useState, type ReactNode } from 'react';
import {
  Card,
  Input,
  Label,
  ListBox,
  Select,
  Switch,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { TeamMember, TeamPolicy, TeamState } from '../../gen/contract';
import { api } from '../../core/api';
import { useRootStore } from '../../stores/context';
import { Btn } from '../bits';
import {
  POLICY_AGENTS,
  POLICY_EFFORTS,
  POLICY_MODES,
  agentLabel,
  modeLabel,
} from './policy';
import { teamErrorText } from './team';

const NO_LIMIT = '__none';

const EFFORT_LABEL: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/** "opus, gpt-5-codex" → the list; empty entries dropped. */
export function parseModels(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Hours as typed: empty is no limit, a bad number null too. */
export function parseHours(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function Toggle({
  label,
  on,
  onChange,
  isDisabled,
}: {
  label: string;
  on: boolean;
  onChange: (v: boolean) => void;
  isDisabled: boolean;
}) {
  return (
    <Switch
      size="sm"
      aria-label={label}
      isSelected={on}
      isDisabled={isDisabled}
      onChange={onChange}
    >
      <Switch.Content>
        <Switch.Control>
          <Switch.Thumb />
        </Switch.Control>
      </Switch.Content>
    </Switch>
  );
}

function Row({
  title,
  hint,
  children,
}: {
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="set-row flex items-center gap-4 border-b border-separator px-4 py-3 last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-xs text-muted">{hint}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

function Multi({
  label,
  values,
  options,
  onChange,
  isDisabled,
  labelOf,
}: {
  label: string;
  values: string[];
  options: string[];
  onChange: (v: string[]) => void;
  isDisabled: boolean;
  labelOf: (v: string) => string;
}) {
  return (
    <ToggleButtonGroup
      size="sm"
      selectionMode="multiple"
      aria-label={label}
      isDisabled={isDisabled}
      selectedKeys={new Set(values)}
      onSelectionChange={(keys) =>
        onChange(options.filter((o) => [...keys].map(String).includes(o)))
      }
    >
      {options.map((o, i) => (
        <ToggleButton key={o} id={o} className="whitespace-nowrap">
          {i > 0 && <ToggleButtonGroup.Separator />}
          {labelOf(o)}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}

export const PoliciesTab = observer(function PoliciesTab({
  state,
  members,
  editable,
}: {
  state: TeamState;
  members: TeamMember[];
  editable: boolean;
}) {
  const store = useRootStore();
  const saved: TeamPolicy = state.policy ?? {};
  const [draft, setDraft] = useState<TeamPolicy>(saved);
  const [modelsText, setModelsText] = useState((saved.models ?? []).join(', '));
  const [hours, setHours] = useState(
    saved.cloud_hours_per_member?.toString() ?? '',
  );
  const [overrides, setOverrides] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      Object.entries(saved.member_overrides ?? {}).map(([k, o]) => [
        k,
        o.cloud_hours?.toString() ?? '',
      ]),
    ),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const off = !editable;
  const set = (patch: Partial<TeamPolicy>) => {
    setDone(false);
    setDraft((d) => ({ ...d, ...patch }));
  };

  const policy = (): TeamPolicy => ({
    agents: draft.agents ?? null,
    models: draft.models == null ? null : parseModels(modelsText),
    modes: draft.modes ?? null,
    max_effort: draft.max_effort ?? null,
    cloud_hours_per_member: parseHours(hours),
    member_overrides: Object.fromEntries(
      Object.entries(overrides)
        .map(([k, v]) => [k, parseHours(v)] as const)
        .filter(([, h]) => h != null)
        .map(([k, h]) => [k, { cloud_hours: h }]),
    ),
  });
  const save = () => {
    setBusy(true);
    setError(null);
    void api
      .teamSetPolicy(policy())
      .then((v) => {
        store.team.setView(v);
        setDone(true);
      })
      .catch((e) => setError(teamErrorText(e)))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <section className="flex flex-col gap-2">
        <Typography.Heading level={6}>Agents and models</Typography.Heading>
        <Card variant="secondary" className="org-policy gap-0 p-0">
          <Row
            title="Limit agents"
            hint="Members' spaces run only the agents picked."
          >
            {draft.agents != null && (
              <Multi
                label="Allowed agents"
                values={draft.agents}
                options={POLICY_AGENTS}
                labelOf={agentLabel}
                isDisabled={off}
                onChange={(v) => set({ agents: v })}
              />
            )}
            <Toggle
              label="Limit agents"
              on={draft.agents != null}
              isDisabled={off}
              onChange={(v) => set({ agents: v ? [...POLICY_AGENTS] : null })}
            />
          </Row>
          <Row
            title="Limit models"
            hint="Model ids or aliases: opus, sonnet, haiku, fable (opus allows every Opus)."
          >
            {draft.models != null && (
              <TextField
                value={modelsText}
                onChange={(v) => {
                  setModelsText(v);
                  setDone(false);
                }}
                isReadOnly={off}
                className="w-56"
              >
                <Label className="sr-only">Allowed models</Label>
                <Input
                  placeholder="opus, sonnet, gpt-5-codex"
                  className="font-mono text-xs"
                />
              </TextField>
            )}
            <Toggle
              label="Limit models"
              on={draft.models != null}
              isDisabled={off}
              onChange={(v) => set({ models: v ? [] : null })}
            />
          </Row>
          <Row
            title="Limit modes"
            hint="Ask reads only; Plan asks before edits; Run runs any command."
          >
            {draft.modes != null && (
              <Multi
                label="Allowed modes"
                values={draft.modes}
                options={POLICY_MODES}
                labelOf={modeLabel}
                isDisabled={off}
                onChange={(v) => set({ modes: v })}
              />
            )}
            <Toggle
              label="Limit modes"
              on={draft.modes != null}
              isDisabled={off}
              onChange={(v) => set({ modes: v ? [...POLICY_MODES] : null })}
            />
          </Row>
          <Row
            title="Max effort"
            hint="Low < Medium < High < Extra high < Max."
          >
            <Select
              aria-label="Max effort"
              value={draft.max_effort ?? NO_LIMIT}
              isDisabled={off}
              onChange={(v) => {
                if (v == null) return;
                const k = String(v);
                set({ max_effort: k === NO_LIMIT ? null : k });
              }}
              className="w-36"
            >
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox selectionMode="single">
                  {[NO_LIMIT, ...POLICY_EFFORTS].map((e) => (
                    <ListBox.Item
                      key={e}
                      id={e}
                      textValue={EFFORT_LABEL[e] ?? 'No limit'}
                    >
                      {EFFORT_LABEL[e] ?? 'No limit'}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
          </Row>
        </Card>
      </section>
      <section className="flex flex-col gap-2">
        <Typography.Heading level={6}>Cloud hours</Typography.Heading>
        <Card variant="secondary" className="gap-0 p-0">
          <Row
            title="Per member"
            hint="Hours of spaces run in Theodore cloud. Empty: no limit."
          >
            <TextField
              value={hours}
              onChange={(v) => {
                setHours(v);
                setDone(false);
              }}
              isReadOnly={off}
              className="w-28"
            >
              <Label className="sr-only">Cloud hours per member</Label>
              <Input inputMode="decimal" placeholder="No limit" />
            </TextField>
          </Row>
          {members.map((m) => (
            <Row
              key={m.user_id}
              title={m.name || m.email || m.user_id}
              hint="Overrides the hours above. Empty: the same as everyone."
            >
              <TextField
                value={overrides[m.user_id] ?? ''}
                onChange={(v) => {
                  setOverrides((o) => ({ ...o, [m.user_id]: v }));
                  setDone(false);
                }}
                isReadOnly={off}
                className="w-28"
              >
                <Label className="sr-only">
                  Cloud hours for {m.email ?? m.user_id}
                </Label>
                <Input inputMode="decimal" placeholder="Default" />
              </TextField>
            </Row>
          ))}
        </Card>
      </section>
      {editable && (
        <div className="flex items-center gap-3">
          <Btn
            tone="primary"
            className="org-policy-save"
            isPending={busy}
            onPress={save}
          >
            Save policies
          </Btn>
          {done && <span className="text-xs text-success">Saved.</span>}
        </div>
      )}
      <span className="text-xs text-muted">
        Checked when a space starts and at every turn; a running turn is never
        stopped.
      </span>
      {error && <span className="text-xs text-danger">{error}</span>}
    </>
  );
});
