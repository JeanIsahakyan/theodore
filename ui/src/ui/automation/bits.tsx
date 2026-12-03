/** Small pieces the automation pages share: a failure said in place, a
 *  labelled select, a switch, and the gate (signed out, not on the plan). */
import type { ReactNode } from 'react';
import { CircleExclamation } from '@gravity-ui/icons';
import { Button, Card, ListBox, Select, Switch } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import { openExternal } from '../../core/openExternal';
import { useRootStore, useUi } from '../../stores/context';
import { errorSentence, type AutomationError } from './automation';

/** A failure: the sentence, then the code in small mono type. */
export function ErrorNote({
  error,
  onRetry,
}: {
  error: AutomationError;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="automation-error flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/5 px-3 py-2 text-sm"
    >
      <CircleExclamation className="mt-0.5 size-4 shrink-0 text-danger" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span>{errorSentence(error)}</span>
        <span className="automation-error-code font-mono text-xs text-muted">
          {error.code}
        </span>
      </div>
      {onRetry && (
        <Button size="sm" variant="ghost" onPress={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** One select over `choices`. */
export function Pick({
  label,
  value,
  choices,
  onChange,
  isDisabled,
  className = 'w-48',
}: {
  label: string;
  value: string;
  choices: { id: string; label: string }[];
  onChange: (v: string) => void;
  isDisabled?: boolean;
  className?: string;
}) {
  return (
    <Select
      aria-label={label}
      value={value}
      isDisabled={isDisabled}
      onChange={(v) => {
        if (v != null) onChange(String(v));
      }}
      className={className}
    >
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox selectionMode="single">
          {choices.map((c) => (
            <ListBox.Item key={c.id} id={c.id} textValue={c.label}>
              {c.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export function Toggle({
  label,
  isSelected,
  onChange,
  isDisabled,
}: {
  label: string;
  isSelected: boolean;
  onChange: (v: boolean) => void;
  isDisabled?: boolean;
}) {
  return (
    <Switch
      size="sm"
      aria-label={label}
      isSelected={isSelected}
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

/** A row label with a hint under it. */
export function RowText({
  title,
  hint,
}: {
  title: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-sm font-medium">{title}</span>
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </div>
  );
}

/** What stands before automation can be used: the status failing to load,
 *  being signed out, or a plan without it (an upgrade card, with
 *  `children` shown disabled under it). `null` while the status loads. */
export const AutomationGate = observer(function AutomationGate({
  children,
}: {
  children: ReactNode;
}) {
  const a = useRootStore().automation;
  const ui = useUi();
  if (a.statusError && !a.status)
    return (
      <ErrorNote error={a.statusError} onRetry={() => void a.loadStatus()} />
    );
  if (!a.status) return null;
  if (!a.available)
    return (
      <span className="text-sm text-muted">
        Automation needs a Theodore cloud, which this build doesn’t have.
      </span>
    );
  if (!a.signedIn)
    return (
      <Card
        variant="secondary"
        className="automation-signed-out flex flex-row items-center gap-3 p-4"
      >
        <RowText
          title="Sign in to use automation"
          hint="Automation runs under your Theodore account."
        />
        <Button
          size="sm"
          onPress={() => ui.go({ name: 'settings', page: 'account' })}
        >
          Account…
        </Button>
      </Card>
    );
  return (
    <>
      {a.statusError && (
        <ErrorNote error={a.statusError} onRetry={() => void a.loadStatus()} />
      )}
      {!a.status.entitled && (
        <Card
          variant="secondary"
          className="automation-upgrade flex flex-row items-center gap-3 border border-accent/30 p-4"
        >
          <RowText
            title="Automation comes with Pro and Team"
            hint="An agent picks up issues, Slack requests and schedules, and opens the PR."
          />
          {a.status.upgrade_url && (
            <Button
              size="sm"
              onPress={() => openExternal(a.status!.upgrade_url!)}
            >
              Upgrade
            </Button>
          )}
        </Card>
      )}
      <fieldset
        disabled={!a.usable}
        aria-disabled={!a.usable}
        className={`flex min-w-0 flex-col gap-6 ${a.usable ? '' : 'pointer-events-none opacity-50'}`}
      >
        {children}
      </fieldset>
    </>
  );
});
