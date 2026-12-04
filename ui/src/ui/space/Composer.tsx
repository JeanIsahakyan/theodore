/**
 * The chat composer: one rounded card holding the text and, under it, a
 * row of chips (agent, mode, base…) with the send / stop control on the
 * right. The same card starts a space (big, in the New space dialog),
 * continues it (in the space's chat) and asks about a PR (the review's AI
 * panel), so every chat with an agent reads the same.
 */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import {
  ArrowRightToLine,
  ArrowUp,
  ChevronDown,
  Square,
} from '@gravity-ui/icons';
import {
  Button,
  Dropdown,
  InputGroup,
  Label,
  TextField,
  Tooltip,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type {
  AgentId,
  AgentStatus,
  FleetAgent,
  SkillInfo,
} from '../../gen/contract';
import { api } from '../../core/api';
import { useRootStore } from '../../stores/context';
import type { RootStore } from '../../stores/RootStore';
import { AgentMenu, type SignedOutAgent } from '../AgentMenu';
import { isAgentEnabled } from '../Settings';
import { K } from '../bits';
import { SkillMenu, matchSkills, skillMenuKey } from '../SkillMenu';
import {
  AttachButton,
  AttachmentStrip,
  fileHandlers,
  type Attachments,
} from '../attachments';

export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder,
  rows = 2,
  autoFocus,
  disabled,
  running,
  onStop,
  onSendNow,
  chips,
  submit,
  inputRef,
  skills,
  onPickSkill,
  skillFooter,
  attachments,
  label,
  strip,
  requireText,
  sendWhileRunning,
  queueWhileRunning,
  onEmptyBackspace,
  quiet,
  canSubmitEmpty,
  menu,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder: string;
  rows?: number;
  autoFocus?: boolean;
  disabled?: boolean;
  /** A turn is running: the arrow becomes Stop. */
  running?: boolean;
  onStop?: () => void;
  /** While running: "Send now" (⌘⏎) into the running turn, when it can
   *  take the message. */
  onSendNow?: () => void;
  /** Left side of the footer row. */
  chips?: ReactNode;
  /** A labelled button instead of the round arrow (e.g. "Create"). */
  submit?: string;
  inputRef?: Ref<HTMLTextAreaElement>;
  /** Offered after `/` (and on the `/` button): picking one puts
   *  `/skill ` in the box, to send as is or with a task after it. */
  skills?: SkillInfo[];
  /** Picking a skill does this instead of putting `/skill ` in the box
   *  (the AI panel runs it on the PR at once). */
  onPickSkill?: (s: SkillInfo) => void;
  /** Under the skills list. */
  skillFooter?: ReactNode;
  /** Files for the next message (📎, paste, drop). */
  attachments?: Attachments;
  /** The box's accessible name; the placeholder by default. */
  label?: string;
  /** Inside the card, above the files: e.g. the line the question is
   *  about. */
  strip?: ReactNode;
  /** Files alone don't make a message. */
  requireText?: boolean;
  /** ⏎ still sends while a run goes (the AI panel's questions run side by
   *  side); the button stays Stop. */
  sendWhileRunning?: boolean;
  /** A space: while its turn runs, ⏎ and the arrow next to Stop queue the
   *  message for after the turn (docs/spaces.md §8). */
  queueWhileRunning?: boolean;
  /** Backspace in an empty box (takes a chip back out). */
  onEmptyBackspace?: () => void;
  /** The big New space box: larger text, no focus ring. */
  quiet?: boolean;
  /** New space "from an issue/branch/PR" (docs/spaces.md §3): something
   *  other than the text already makes this submittable, so the usual
   *  "empty box" check is skipped in favor of this. */
  canSubmitEmpty?: boolean;
  /** Another list over the box (a space's `@` mentions): shown above it,
   *  offered each key first (`true`: it took the key). */
  menu?: { node: ReactNode; onKey: (e: KeyboardEvent) => boolean };
}) {
  const empty =
    !canSubmitEmpty &&
    ((!value.trim() && (requireText || !attachments?.ids.length)) ||
      !!attachments?.busy);
  const files = attachments ? fileHandlers(attachments.add) : null;
  const own = useRef<HTMLTextAreaElement | null>(null);
  const matches = skills ? matchSkills(skills, value) : null;
  // The highlighted skill, back to the first whenever the text changes.
  const [hiAt, setHiAt] = useState({ text: '', i: 0 });
  const hi = hiAt.text === value ? hiAt.i : 0;
  const setHi = (f: (n: number) => number) =>
    setHiAt({ text: value, i: f(hi) });
  const pick = (s: SkillInfo) => {
    if (onPickSkill) {
      onPickSkill(s);
      return;
    }
    onChange(`/${s.id} `);
    own.current?.focus();
  };
  const ref = (el: HTMLTextAreaElement | null) => {
    own.current = el;
    assignRef(inputRef, el);
  };
  return (
    <div
      className="flex w-full flex-col gap-2"
      // The island's pill sits above it, never over it.
      data-island-avoid
      onDragOver={files?.onDragOver}
      onDrop={files?.onDrop}
    >
      {menu?.node}
      {matches && matches.length > 0 && (
        <SkillMenu
          matches={matches}
          hi={hi}
          onHover={(i) => setHi(() => i)}
          onPick={pick}
          footer={skillFooter}
        />
      )}
      <TextField
        fullWidth
        aria-label={label ?? placeholder}
        value={value}
        onChange={onChange}
        isDisabled={disabled}
      >
        {/* Quiet: no focus ring around a box this big — the caret says
          where you are. */}
        <InputGroup
          fullWidth
          className={
            quiet
              ? 'flex h-auto flex-col gap-2 rounded-3xl py-3 focus-within:border-separator focus-within:ring-0 data-[focus-within=true]:ring-0'
              : 'flex h-auto flex-col gap-2 rounded-3xl py-2.5'
          }
        >
          {strip}
          {attachments && <AttachmentStrip at={attachments} />}
          <InputGroup.TextArea
            ref={ref}
            onPaste={files?.onPaste}
            rows={rows}
            autoFocus={autoFocus}
            style={{
              minHeight: quiet ? `${rows * 1.625}em` : `${rows * 1.25}rem`,
            }}
            className={`w-full resize-none px-4 py-0 ${quiet ? 'text-[15px] leading-relaxed' : 'text-sm'}`}
            placeholder={placeholder}
            onKeyDown={(e) => {
              if (menu?.onKey(e)) return;
              if (
                skillMenuKey(e, matches, hi, setHi, pick, () => onChange(''))
              ) {
                return;
              }
              if (e.key === 'Backspace' && !value && onEmptyBackspace) {
                e.preventDefault();
                onEmptyBackspace();
              } else if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (empty || disabled) return;
                if (running && onSendNow && (e.metaKey || e.ctrlKey)) {
                  onSendNow();
                } else if (!running || sendWhileRunning || queueWhileRunning) {
                  onSubmit();
                }
              } else if (e.key === 'Escape') {
                // In a dialog (New space) Esc closes the dialog. On the page
                // it leaves the box, so page keys work again.
                if (e.currentTarget.closest('[role="dialog"]')) return;
                e.stopPropagation();
                e.currentTarget.blur();
              }
            }}
          />
          <InputGroup.Suffix className="composer-suffix flex w-full items-center gap-1.5 px-2.5 py-0">
            {attachments && (
              <AttachButton onFiles={attachments.add} isDisabled={disabled} />
            )}
            {skills && (
              <Tooltip>
                <Button
                  isIconOnly
                  size="sm"
                  variant="tertiary"
                  aria-label="Skills"
                  className="slash-btn shrink-0 rounded-full font-mono"
                  isDisabled={disabled}
                  onPress={() => {
                    onChange(value === '/' ? '' : '/');
                    own.current?.focus();
                  }}
                >
                  /
                </Button>
                <Tooltip.Content>Skills</Tooltip.Content>
              </Tooltip>
            )}
            {chips}
            <span className="flex-1" />
            {running && onSendNow && (
              <Tooltip>
                <Button
                  size="sm"
                  variant="tertiary"
                  aria-label="Send now"
                  className="send-now shrink-0 rounded-full px-3 text-xs"
                  isDisabled={empty || disabled}
                  onPress={onSendNow}
                >
                  <ArrowRightToLine className="send-now-icon size-3.5" />
                  <span className="send-now-label">Send now</span>
                </Button>
                <Tooltip.Content>
                  Send now, into the running turn <K>⌘⏎</K>
                </Tooltip.Content>
              </Tooltip>
            )}
            {running && queueWhileRunning && (
              <Tooltip>
                <Button
                  isIconOnly
                  size="sm"
                  variant="tertiary"
                  aria-label="Queue"
                  className="shrink-0 rounded-full"
                  isDisabled={empty || disabled}
                  onPress={onSubmit}
                >
                  <ArrowUp className="size-4" />
                </Button>
                <Tooltip.Content>
                  Queue for after this turn <K>⏎</K>
                </Tooltip.Content>
              </Tooltip>
            )}
            {running ? (
              <Tooltip>
                <Button
                  isIconOnly
                  size="sm"
                  variant="secondary"
                  aria-label="Stop"
                  className="shrink-0 rounded-full"
                  onPress={onStop}
                >
                  <Square className="size-3.5" />
                </Button>
                <Tooltip.Content>
                  Stop <K>⌘.</K>
                </Tooltip.Content>
              </Tooltip>
            ) : submit ? (
              <Button
                size="sm"
                className="shrink-0 gap-2 rounded-full px-4"
                isDisabled={empty || disabled}
                onPress={onSubmit}
              >
                {submit}
                <span className="text-xs opacity-70">⏎</span>
              </Button>
            ) : (
              <Button
                isIconOnly
                size="sm"
                aria-label="Send"
                className="shrink-0 rounded-full"
                isDisabled={empty || disabled}
                onPress={onSubmit}
              >
                <ArrowUp className="size-4" />
              </Button>
            )}
          </InputGroup.Suffix>
        </InputGroup>
      </TextField>
    </div>
  );
}

/** Hands `el` to a caller's ref, object or callback. */
function assignRef<T>(ref: Ref<T> | undefined, el: T | null): void {
  if (typeof ref === 'function') ref(el);
  else if (ref) (ref as { current: T | null }).current = el;
}

/** A footer chip that opens a menu: label, chevron. */
export function ChipMenu<T extends string>({
  label,
  icon,
  ariaLabel,
  items,
  selected,
  onSelect,
  isDisabled,
  keep,
}: {
  label: ReactNode;
  icon?: ReactNode;
  ariaLabel: string;
  /** `disabled`: shown, not picked (the org's policy refuses it). */
  items: { id: T; label: string; hint?: string; disabled?: boolean }[];
  selected: T;
  onSelect: (id: T) => void;
  isDisabled?: boolean;
  /** Never squeezed by its neighbours: the label stays whole. */
  keep?: boolean;
}) {
  return (
    <Dropdown>
      <Button
        size="sm"
        variant="tertiary"
        aria-label={ariaLabel}
        isDisabled={isDisabled}
        className={`gap-1.5 rounded-full px-3 text-xs ${keep ? 'shrink-0' : 'min-w-0 shrink'}`}
      >
        {icon}
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDown className="size-3 shrink-0 text-muted" />
      </Button>
      <Dropdown.Popover placement="top start">
        <Dropdown.Menu
          aria-label={ariaLabel}
          selectionMode="single"
          selectedKeys={new Set([selected])}
          onAction={(k) => onSelect(String(k) as T)}
        >
          {items.map((it) => (
            <Dropdown.Item
              key={it.id}
              id={it.id}
              textValue={it.label}
              isDisabled={it.disabled}
            >
              <span className="flex flex-col">
                <Label>{it.label}</Label>
                {it.hint && (
                  <span className="text-xs text-muted">{it.hint}</span>
                )}
              </span>
              <Dropdown.ItemIndicator />
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

/** What this computer offers: `agents`, installed, enabled and not signed
 *  out (a sign-in that couldn't be checked counts); `signedOut`, installed
 *  and enabled but not signed in, shown disabled with how to sign in. */
export type OfferedAgents = {
  agents: AgentId[];
  signedOut: SignedOutAgent[];
};

export const useOfferedAgents = (): OfferedAgents => {
  const store = useRootStore();
  const [all, setAll] = useState<AgentStatus[]>([]);
  useEffect(() => {
    let live = true;
    void api
      .detectAgents()
      .then((list) => {
        if (live) setAll(list);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [store]);
  const on = all.filter((a) => a.installed && isAgentEnabled(store, a.id));
  return {
    agents: on.filter((a) => a.signed_in !== false).map((a) => a.id),
    signedOut: on
      .filter((a) => a.signed_in === false)
      .map((a) => ({ id: a.id, hint: a.sign_in_hint ?? null })),
  };
};

/** The agents offered for a new space: installed, enabled, not signed out. */
export const useEnabledAgents = (): AgentId[] => useOfferedAgents().agents;

/** The agent a box with no pick of its own talks to, among those offered:
 *  `value`, else `agents.chat` for this project, else yours, else the first. */
export function boxAgent(
  store: Pick<RootStore, 'models'>,
  value: AgentId | null,
  agents: AgentId[],
  repo?: string,
): AgentId | null {
  if (value && agents.includes(value)) return value;
  const chat = (scope: string) =>
    store.models.settings.get(`${scope}:agents.chat`)?.value;
  const wanted = [repo ? chat(`repo:${repo}`) : undefined, chat('user')];
  for (const w of wanted) {
    if (agents.includes(w as AgentId)) return w as AgentId;
  }
  return agents[0] ?? null;
}

type AgentChipProps = {
  value: AgentId | null;
  onChange: (a: AgentId) => void;
  isDisabled?: boolean;
  /** A space's box: its own model for an agent, instead of the setting. */
  modelOf?: (agent: AgentId) => string | null;
  /** A space's box: a pick is this space's, not the agent's setting. */
  onPickModel?: (agent: AgentId, model: string) => void;
  /** A space's box: its own effort for an agent, instead of the setting. */
  effortOf?: (agent: AgentId) => string | null;
  /** A space's box: an effort picked is this space's, not the setting. */
  onPickEffort?: (agent: AgentId, effort: string) => void;
  /** `<owner>/<name>`: this project's `agents.chat`, for the default. */
  repo?: string;
  /** A space on another device: the agents it lists (`FleetDevice.agents`)
   *  instead of this device's; none (an older host) hides the chip. */
  host?: FleetAgent[];
  /** A space's box: what the org's policy refuses is disabled. */
  policed?: boolean;
};

/** The agent chip for a new space, with the agent's model and effort.
 *  `null` = the `agents.chat` default (the host's first, on another
 *  device). */
export function AgentChip(props: AgentChipProps) {
  return props.host ? (
    <HostAgentChip {...props} host={props.host} />
  ) : (
    <LocalAgentChip {...props} />
  );
}

const LocalAgentChip = observer(function LocalAgentChip({
  value,
  onChange,
  isDisabled,
  modelOf,
  onPickModel,
  effortOf,
  onPickEffort,
  repo,
  policed,
}: AgentChipProps) {
  const store = useRootStore();
  const { agents, signedOut } = useOfferedAgents();
  if (!agents.length && !signedOut.length) return null;
  const current = boxAgent(store, value, agents, repo);
  return (
    <AgentMenu
      agents={agents}
      signedOut={signedOut}
      selected={current}
      onSelect={onChange}
      isDisabled={isDisabled}
      ultracode
      modelOf={modelOf}
      onPickModel={onPickModel}
      effortOf={effortOf}
      onPickEffort={onPickEffort}
      policed={policed}
    />
  );
});

/** Another device's agents: what it lists, its default first. */
const HostAgentChip = observer(function HostAgentChip({
  value,
  onChange,
  isDisabled,
  modelOf,
  onPickModel,
  effortOf,
  onPickEffort,
  host,
  policed,
}: AgentChipProps & { host: FleetAgent[] }) {
  const agents = host.map((a) => a.id);
  if (!agents.length) return null;
  const current = value && agents.includes(value) ? value : agents[0]!;
  return (
    <AgentMenu
      agents={agents}
      host={host}
      selected={current}
      onSelect={onChange}
      isDisabled={isDisabled}
      ultracode
      modelOf={modelOf}
      onPickModel={onPickModel}
      effortOf={effortOf}
      onPickEffort={onPickEffort}
      policed={policed}
    />
  );
});
