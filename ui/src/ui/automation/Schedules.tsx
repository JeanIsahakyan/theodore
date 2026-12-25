/** A repo's schedules: the list (when, where, next run) and the editor — a
 *  preset ("Every Monday at 9:00") or a cron, a timezone, the task. */
import { useState } from 'react';
import { Pencil, Plus, TrashBin } from '@gravity-ui/icons';
import { Button, Card, Input, Label, TextArea, TextField } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { AutomationRunOn, AutomationSchedule } from '../../gen/contract';
import { useRootStore } from '../../stores/context';
import {
  DEFAULT_CHOICE,
  PRESET_LABEL,
  WEEKDAYS,
  describeCron,
  fromCron,
  localTimezone,
  looksLikeCron,
  timezones,
  toCron,
  untilWords,
  type CronChoice,
  type CronPreset,
} from './automation';
import { Pick, RowText, Toggle } from './bits';

const pad = (n: number) => String(n).padStart(2, '0');

export const Schedules = observer(function Schedules({
  repo,
}: {
  repo: string;
}) {
  const a = useRootStore().automation;
  const [editing, setEditing] = useState<AutomationSchedule | 'new' | null>(
    null,
  );
  const list = a.schedulesFor(repo);
  return (
    <section className="automation-schedules flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-sm font-medium">Schedules</span>
        {editing == null && (
          <Button
            size="sm"
            variant="ghost"
            className="add-schedule gap-1"
            onPress={() => setEditing('new')}
          >
            <Plus className="size-4" /> Add schedule
          </Button>
        )}
      </div>
      <Card variant="secondary" className="gap-0 p-0">
        {list.length === 0 && editing !== 'new' && (
          <span className="px-4 py-3 text-xs text-muted">
            None yet: a schedule runs a task on this repo at set times, e.g.
            “update dependencies and open a PR” every Monday.
          </span>
        )}
        {list.map((s) =>
          editing !== 'new' && editing?.id === s.id ? (
            <ScheduleEditor
              key={s.id}
              repo={repo}
              initial={s}
              onDone={() => setEditing(null)}
            />
          ) : (
            <div
              key={s.id}
              className="schedule-row flex items-center gap-3 border-b border-separator px-4 py-3 last:border-b-0"
            >
              <Toggle
                label={`${describeCron(s.cron)} enabled`}
                isSelected={s.enabled}
                isDisabled={a.isBusy(`schedule:${s.id}`)}
                onChange={(enabled) =>
                  void a.saveSchedule({
                    id: s.id,
                    repo: s.repo,
                    cron: s.cron,
                    timezone: s.timezone,
                    task: s.task,
                    enabled,
                    run_on: s.run_on,
                    device_id: s.device_id,
                  })
                }
              />
              <RowText
                title={s.task}
                hint={
                  <>
                    {describeCron(s.cron)} · {s.timezone}
                    {s.enabled && s.next_run_ms != null && (
                      <> · next {untilWords(s.next_run_ms)}</>
                    )}
                  </>
                }
              />
              <Button
                size="sm"
                variant="ghost"
                isIconOnly
                aria-label="Edit schedule"
                onPress={() => setEditing(s)}
              >
                <Pencil className="size-4" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                isIconOnly
                aria-label="Delete schedule"
                className="text-danger"
                isDisabled={a.isBusy(`schedule:${s.id}`)}
                onPress={() => void a.deleteSchedule(s.id)}
              >
                <TrashBin className="size-4" />
              </Button>
            </div>
          ),
        )}
        {editing === 'new' && (
          <ScheduleEditor repo={repo} onDone={() => setEditing(null)} />
        )}
      </Card>
    </section>
  );
});

export const ScheduleEditor = observer(function ScheduleEditor({
  repo,
  initial,
  onDone,
}: {
  repo: string;
  initial?: AutomationSchedule;
  onDone: () => void;
}) {
  const a = useRootStore().automation;
  const [choice, setChoice] = useState<CronChoice>(() =>
    initial ? fromCron(initial.cron) : DEFAULT_CHOICE,
  );
  const [tz, setTz] = useState(initial?.timezone ?? localTimezone());
  const [task, setTask] = useState(initial?.task ?? '');
  const runOn: AutomationRunOn = initial?.run_on ?? 'cloud_first';
  const set = (p: Partial<CronChoice>) => setChoice((c) => ({ ...c, ...p }));
  const cron = toCron(choice);
  const ok = looksLikeCron(cron) && task.trim().length > 0;
  const busy = a.isBusy(`schedule:${initial?.id ?? 'new'}`);
  const save = async () => {
    const done = await a.saveSchedule({
      id: initial?.id ?? null,
      repo,
      cron,
      timezone: tz,
      task: task.trim(),
      enabled: initial?.enabled ?? true,
      run_on: runOn,
      device_id: initial?.device_id ?? null,
    });
    if (done) onDone();
  };
  return (
    <div className="schedule-editor flex flex-col gap-3 border-b border-separator px-4 py-3 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Pick
          label="Repeat"
          value={choice.preset}
          choices={(Object.keys(PRESET_LABEL) as CronPreset[]).map((id) => ({
            id,
            label: PRESET_LABEL[id],
          }))}
          onChange={(v) => set({ preset: v as CronPreset })}
          className="w-44"
        />
        {choice.preset === 'weekly' && (
          <Pick
            label="Weekday"
            value={String(choice.weekday)}
            choices={WEEKDAYS.map((w, i) => ({ id: String(i), label: w }))}
            onChange={(v) => set({ weekday: +v })}
            className="w-36"
          />
        )}
        {choice.preset === 'monthly' && (
          <Pick
            label="Day of the month"
            value={String(choice.day)}
            choices={Array.from({ length: 28 }, (_, i) => ({
              id: String(i + 1),
              label: `Day ${i + 1}`,
            }))}
            onChange={(v) => set({ day: +v })}
            className="w-28"
          />
        )}
        {choice.preset === 'custom' ? (
          <TextField value={choice.custom} onChange={(v) => set({ custom: v })}>
            <Label className="sr-only">Cron</Label>
            <Input
              placeholder="0 9 * * 1"
              className="cron-input w-40 font-mono text-xs"
            />
          </TextField>
        ) : (
          <TextField
            value={`${pad(choice.hour)}:${pad(choice.minute)}`}
            onChange={(v) => {
              const [h, m] = v.split(':').map(Number);
              if (Number.isInteger(h) && Number.isInteger(m))
                set({ hour: h!, minute: m! });
            }}
          >
            <Label className="sr-only">Time</Label>
            <Input type="time" className="w-28 text-sm" />
          </TextField>
        )}
        <Pick
          label="Timezone"
          value={tz}
          choices={timezones(tz).map((z) => ({ id: z, label: z }))}
          onChange={setTz}
          className="w-56"
        />
      </div>
      <span className="text-xs text-muted">
        {looksLikeCron(cron)
          ? `${describeCron(cron)} (${tz}). At least an hour apart.`
          : 'A cron has five fields: minute hour day month weekday.'}
      </span>
      <TextArea
        rows={2}
        fullWidth
        aria-label="Task"
        placeholder="What the agent should do, e.g. update dependencies and open a PR"
        value={task}
        onChange={(e) => setTask(e.target.value)}
      />
      <div className="flex gap-2">
        <Button size="sm" isDisabled={!ok || busy} onPress={() => void save()}>
          {busy ? 'Saving…' : initial ? 'Save' : 'Add'}
        </Button>
        <Button size="sm" variant="ghost" onPress={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  );
});
