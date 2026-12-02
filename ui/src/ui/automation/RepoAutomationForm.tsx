/** One repo's automation settings (`PUT /v1/automation/repos/{repo}`):
 *  where runs go first, which computer, the agent and model, and the
 *  Linear team and Slack channels mapped to it. Used by Integrations and by
 *  a project's Automation section. */
import { useEffect, useState } from 'react';
import {
  Button,
  Input,
  Label,
  Radio,
  RadioGroup,
  TextField,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type {
  AgentId,
  AutomationRepo,
  AutomationRunOn,
} from '../../gen/contract';
import { useRootStore } from '../../stores/context';
import { AGENT_NAME } from '../agentModel';
import { parseChannels } from './automation';
import { Pick } from './bits';

const ANY = '__any';
const DEFAULT = '__default';

const RUN_ON: [AutomationRunOn, string, string][] = [
  [
    'cloud_first',
    'Cloud first',
    'A cloud machine; your computer if the cloud can’t.',
  ],
  [
    'computer_first',
    'My computer first',
    'Your computer when it’s online; the cloud otherwise.',
  ],
];

interface Draft {
  run_on: AutomationRunOn;
  device_id: string | null;
  agent: string | null;
  model: string;
  linear_team: string;
  slack: string;
}

const draftOf = (r: AutomationRepo): Draft => ({
  run_on: r.run_on,
  device_id: r.device_id,
  agent: r.agent,
  model: r.model ?? '',
  linear_team: r.linear_team ?? '',
  slack: r.slack_channels.map((c) => `#${c}`).join(', '),
});

export const RepoAutomationForm = observer(function RepoAutomationForm({
  row,
}: {
  row: AutomationRepo;
}) {
  const store = useRootStore();
  const a = store.automation;
  const [d, setD] = useState<Draft>(() => draftOf(row));
  useEffect(() => setD(draftOf(row)), [row]);
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  const connected = (p: string) =>
    (a.status?.connections ?? []).some((c) => c.provider === p);
  const computers = store.fleet.devices.filter(
    (dev) => dev.kind === 'desktop' || dev.kind === 'daemon',
  );
  const busy = a.isBusy(`repo:${row.repo}`);
  const changed = JSON.stringify(d) !== JSON.stringify(draftOf(row));
  const save = () =>
    void a.saveRepo({
      repo: row.repo,
      enabled: row.enabled,
      run_on: d.run_on,
      device_id: d.device_id,
      agent: d.agent,
      model: d.model.trim() || null,
      linear_team: d.linear_team.trim() || null,
      slack_channels: parseChannels(d.slack),
    });

  return (
    <div className="repo-automation-form flex flex-col gap-4 px-4 py-3">
      <RadioGroup
        value={d.run_on}
        onChange={(v) => set({ run_on: v as AutomationRunOn })}
        orientation="horizontal"
        aria-label="Where runs go first"
      >
        {RUN_ON.map(([v, t, hint]) => (
          <Radio
            key={v}
            value={v}
            className={`run-on flex-1 rounded-2xl border p-2.5 ${d.run_on === v ? 'border-accent bg-accent-soft' : 'border-separator'}`}
          >
            <Radio.Content>
              <Radio.Control>
                <Radio.Indicator />
              </Radio.Control>
              <div>
                <b className="text-sm">{t}</b>
                <div className="text-xs text-muted">{hint}</div>
              </div>
            </Radio.Content>
          </Radio>
        ))}
      </RadioGroup>
      <div className="grid grid-cols-[8rem_1fr] items-center gap-x-4 gap-y-3 text-sm">
        <span className="text-muted">Computer</span>
        <Pick
          label="Computer"
          value={d.device_id ?? ANY}
          choices={[
            { id: ANY, label: 'Any of mine that runs automation' },
            ...computers.map((c) => ({
              id: c.device_id,
              label: c.this_device ? `${c.name} (this computer)` : c.name,
            })),
          ]}
          onChange={(v) => set({ device_id: v === ANY ? null : v })}
          className="w-72"
        />
        <span className="text-muted">Agent</span>
        <Pick
          label="Agent"
          value={d.agent ?? DEFAULT}
          choices={[
            { id: DEFAULT, label: 'Default' },
            ...(Object.keys(AGENT_NAME) as AgentId[]).map((id) => ({
              id,
              label: AGENT_NAME[id],
            })),
          ]}
          onChange={(v) => set({ agent: v === DEFAULT ? null : v })}
        />
        <span className="text-muted">Model</span>
        <TextField value={d.model} onChange={(v) => set({ model: v })}>
          <Label className="sr-only">Model</Label>
          <Input placeholder="default" className="w-48 font-mono text-xs" />
        </TextField>
        {connected('linear') && (
          <>
            <span className="text-muted">Linear team</span>
            <TextField
              value={d.linear_team}
              onChange={(v) => set({ linear_team: v })}
            >
              <Label className="sr-only">Linear team</Label>
              <Input placeholder="ENG" className="w-48 font-mono text-xs" />
            </TextField>
          </>
        )}
        {connected('slack') && (
          <>
            <span className="text-muted">Slack channels</span>
            <TextField value={d.slack} onChange={(v) => set({ slack: v })}>
              <Label className="sr-only">Slack channels</Label>
              <Input
                placeholder="#dev, #ops"
                className="w-72 font-mono text-xs"
              />
            </TextField>
          </>
        )}
      </div>
      <div className="flex gap-2">
        <Button size="sm" isDisabled={!changed || busy} onPress={save}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
        {changed && (
          <Button size="sm" variant="ghost" onPress={() => setD(draftOf(row))}>
            Revert
          </Button>
        )}
      </div>
    </div>
  );
});
