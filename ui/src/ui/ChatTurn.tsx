/**
 * One look for every chat with an agent — the review's AI panel and a
 * space's chat: the scrolling log, the empty state, a message (yours as a
 * bubble on the right, the agent's under its tag with copy), and
 * the live reply still being written. Each chat adds its own bits through
 * slots (file:line chips, undo, a turn's check); Stop is the composer's.
 */
import { useState, type ReactNode } from 'react';
import { ArrowDown, Check, Copy, Flag } from '@gravity-ui/icons';
import { Alert, Button, Tooltip, Typography } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type {
  AgentId,
  Attachment,
  ChatMessage as Message,
  ChatNotice,
} from '../gen/contract';
import { useRootStore, useRootStoreOrNull } from '../stores/context';
import { reportChat } from './reportChat';
import { Md, rich } from '../highlight';
import { MessageAttachments } from './attachments';
import { RunIndicator, TurnEndMark } from './AgentMark';
import { noticeText } from './agentLimit';
import { formatTokens } from './space/contextMeter';
import { AgentTag, Btn } from './bits';
import { LiveText } from './RunLive';
import { ToolCalls } from './ToolCalls';
import { ToolRunContext } from './toolPayload';
import {
  LiveTimeline,
  LiveTimer,
  TurnActivity,
  TurnFiles,
  TurnFooter,
} from './TurnTimeline';
import { useChatScroll } from './useChatScroll';

/** The scrolling log (`useChatScroll`). A wide page keeps a reading width; a
 *  narrow panel uses all of it. */
export function ChatLog({
  scope,
  children,
}: {
  /** Keeps the scroll position per this id. */
  scope?: string;
  children: ReactNode;
}) {
  const { scroller, content, away, jump } = useChatScroll(scope);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        className="chat-log flex min-h-0 flex-1 flex-col overflow-auto"
      >
        <div
          ref={content}
          className="mx-auto flex w-full max-w-[860px] flex-1 flex-col gap-5 px-4 py-5"
        >
          {children}
        </div>
      </div>
      {away && (
        <Button
          size="sm"
          variant="secondary"
          className="chat-jump absolute bottom-2 left-1/2 z-10 h-7 -translate-x-1/2 gap-1 rounded-full px-3 text-xs shadow-sm"
          onPress={jump}
        >
          <ArrowDown className="size-3.5" />
          Jump to latest
        </Button>
      )}
    </div>
  );
}

/** Nothing said yet: what the agent can do here, and (`children`) ways to
 *  start. */
export function ChatEmpty({
  icon,
  title,
  hint,
  children,
}: {
  icon: ReactNode;
  title: string;
  hint: string;
  children?: ReactNode;
}) {
  return (
    <div className="chat-empty m-auto flex w-full flex-col gap-4">
      <div className="flex flex-col items-center gap-2 text-center">
        <span className="grid size-10 place-items-center rounded-full bg-default text-muted [&>svg]:size-5">
          {icon}
        </span>
        <Typography.Heading level={6}>{title}</Typography.Heading>
        <Typography.Paragraph size="sm" color="muted" align="center">
          {hint}
        </Typography.Paragraph>
      </div>
      {children}
    </div>
  );
}

/** A run with no output in a while — a note, not a control: Stop is the
 *  composer's. */
export function StalledHint() {
  return (
    <Alert status="warning" className="agent-stalled">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description className="text-xs">
          No response in a while — the agent may be stuck.
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}

/** Under an agent's reply: copy, (`onRetry`) ask again and (`onReport`) report a problem with
 *  it. */
export function MessageActions({
  text,
  onRetry,
  onReport,
}: {
  text: string;
  onRetry?: () => void;
  onReport?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const act = (label: string, icon: ReactNode, onPress: () => void) => (
    <Tooltip key={label}>
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label={label}
        className="size-7 min-w-7 text-muted"
        onPress={onPress}
      >
        {icon}
      </Button>
      <Tooltip.Content>{label}</Tooltip.Content>
    </Tooltip>
  );
  return (
    <div className="message-actions -ms-1.5 flex items-center gap-0.5">
      {act(
        copied ? 'Copied' : 'Copy',
        copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />,
        () => {
          void navigator.clipboard?.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        },
      )}
      {onReport && act('Report this', <Flag className="size-3.5" />, onReport)}
      {onRetry && (
        <Btn tone="ghost" className="ms-1 h-7 px-2 text-xs" onPress={onRetry}>
          Ask again
        </Btn>
      )}
    </div>
  );
}

/** Whether a conversation names the agent on its replies: only when its
 *  replies come from more than one. Computed once per list and passed down,
 *  so a row re-renders only when the answer flips. */
export function mixedAgents(
  agents: Iterable<AgentId | null | undefined>,
): boolean {
  const seen = new Set<AgentId>();
  for (const a of agents) if (a) seen.add(a);
  return seen.size > 1;
}

/** The agent's tag (when `tagged`) and whatever the chat puts beside it. */
function AgentHeader({
  agent,
  tagged,
  badges,
}: {
  agent: AgentId | null | undefined;
  tagged?: boolean;
  badges?: ReactNode;
}) {
  const named = tagged && agent ? agent : null;
  if (!named && !badges) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {named && <AgentTag id={named} />}
      {badges}
    </div>
  );
}

/** What you wrote: a bubble on the right, its chips and files above —
 *  told apart from the agent's reply at a glance. `id`: the stored
 *  message's (the AI panel scrolls to it); none for a question not stored
 *  yet. */
export function UserBubble({
  id,
  text,
  refs,
  attachments,
  badges,
  className = '',
}: {
  id?: string;
  text: string;
  refs?: ReactNode;
  attachments?: Attachment[] | null;
  /** Undo on a Revert, which reads as your own message. */
  badges?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-msg={id}
      data-variant="user"
      className={`chat-message msg user flex justify-end ${className}`}
    >
      <div className="flex max-w-[85%] flex-col items-end gap-1.5">
        {badges && (
          <div className="flex items-center gap-1.5 text-xs">{badges}</div>
        )}
        {refs && (
          <div className="flex max-w-full flex-wrap justify-end gap-1.5">
            {refs}
          </div>
        )}
        <MessageAttachments attachments={attachments} align="end" />
        {(text || !attachments?.length) && (
          <div className="user-bubble rich whitespace-pre-wrap rounded-3xl bg-surface px-4 py-2 text-sm [overflow-wrap:anywhere]">
            {rich(text)}
          </div>
        )}
      </div>
    </div>
  );
}

/** A system row, not a reply (an account switch on a usage limit): one
 *  muted, centered line; no tag, actions or activity. */
export function NoticeRow({ id, notice }: { id: string; notice: ChatNotice }) {
  // Read once: "today" in the reset time is when the row was shown.
  const [now] = useState(() => Date.now());
  if (notice.kind === 'compacted')
    return <CompactedDivider id={id} notice={notice} now={now} />;
  return (
    <div
      data-msg={id}
      data-variant="notice"
      role="note"
      className="chat-notice flex justify-center px-4 text-center text-xs text-muted"
    >
      {noticeText(notice, now)}
    </div>
  );
}

/** A compaction (or a fresh session) as a divider: line, label, line. With a
 *  summary the label opens it; the history above stays. */
export function CompactedDivider({
  id,
  notice,
  now,
}: {
  id: string;
  notice: Extract<ChatNotice, { kind: 'compacted' }>;
  now: number;
}) {
  const [open, setOpen] = useState(false);
  const was =
    notice.pre_tokens != null
      ? `was ${formatTokens(notice.pre_tokens)} tokens`
      : null;
  const text = noticeText(notice, now);
  const label = (
    <>
      {text}
      {was && <span className="ml-1.5 opacity-70">· {was}</span>}
    </>
  );
  return (
    <div
      data-msg={id}
      data-variant="notice"
      data-kind="compacted"
      role="separator"
      aria-label={was ? `${text} (${was})` : text}
      className="chat-notice flex flex-col items-center gap-2 px-4 text-xs text-muted"
    >
      <div className="flex w-full items-center gap-3">
        <span className="h-px flex-1 bg-separator" />
        {notice.summary ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
            className="rounded-full px-2 py-0.5 text-center hover:text-foreground"
          >
            {label} · {open ? 'Hide summary' : 'Show summary'}
          </button>
        ) : (
          <span className="text-center">{label}</span>
        )}
        <span className="h-px flex-1 bg-separator" />
      </div>
      {open && notice.summary && (
        <div className="rich w-full max-w-[760px] rounded-2xl bg-surface px-4 py-2 text-left text-sm text-foreground">
          <Md text={notice.summary} />
        </div>
      )}
    </div>
  );
}

/** `ChatMessage.failed` of a run you stopped (the core's "stopped"). */
const STOPPED = 'stopped';
/** `ChatMessage.failed` of a turn Theodore paused to restart (the core's
 *  `PAUSED_FOR_RESTART`); the next launch resumes it. */
const PAUSED = 'paused for the restart';

/** One stored message. Yours: a `UserBubble`. The agent's: its tag, a space
 *  turn's activity, the markdown reply, its chips and files, `after` (a turn's
 *  check), then how long it took, copy and the files it changed. A run
 *  that failed shows why instead, with Retry when `onRetryFailed` is given. */
/** Above a reply the CLI wrote on its own: what started it. */
function fromTasksLabel(tasks: readonly string[]): string {
  if (tasks.length > 1)
    return `Started by ${tasks.length} finished background tasks`;
  return tasks[0]
    ? `Started by a finished background task: ${tasks[0]}`
    : 'Started by a finished background task';
}

export function ChatMessage({
  m,
  refs,
  badges,
  tagged,
  after,
  onAskAgain,
  onRetryFailed,
  onOpenFile,
  className = '',
}: {
  m: Message;
  /** File:line chips (the AI panel's). */
  refs?: ReactNode;
  /** Beside the agent's tag (undone, Undo). */
  badges?: ReactNode;
  /** Name the agent: this chat has replies from more than one. */
  tagged?: boolean;
  /** Under the agent's reply, before its actions. */
  after?: ReactNode;
  /** "Ask again" under the agent's reply. */
  onAskAgain?: () => void;
  onRetryFailed?: () => void;
  /** A changed file's chip: the Changes pane on it; `null`: just the pane. */
  onOpenFile?: (path: string | null) => void;
  className?: string;
}) {
  // "Report this" (docs/telemetry.md "Report from a chat"): wherever the
  // message is shown with the app around it.
  const store = useRootStoreOrNull();
  const onReport = store ? () => void reportChat(store, m.pr, m.id) : undefined;
  if (m.notice) return <NoticeRow id={m.id} notice={m.notice} />;
  if (m.author.kind === 'me') {
    return (
      <UserBubble
        id={m.id}
        text={m.text}
        refs={refs}
        attachments={m.attachments}
        badges={badges}
        className={className}
      />
    );
  }
  return (
    <div
      data-msg={m.id}
      data-variant="agent"
      className={`chat-message msg agent flex gap-3 ${className}`}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
        <AgentHeader agent={m.author.agent} tagged={tagged} badges={badges} />
        {!!m.from_tasks?.length && (
          <span
            className="chat-from-tasks truncate text-xs text-muted"
            title={m.from_tasks.join('\n')}
          >
            {fromTasksLabel(m.from_tasks)}
          </span>
        )}
        {!!m.activity?.length && (
          <ToolRunContext.Provider value={m.run ?? null}>
            <TurnActivity
              reply={m.id}
              steps={m.activity}
              pinLastText={!!m.text_in_steps || !m.text.trim()}
              keepText={!!m.failed}
            />
          </ToolRunContext.Provider>
        )}
        {m.failed && m.text && !m.text_in_steps && (
          <div className="text-sm leading-relaxed">
            <Md text={m.text} />
          </div>
        )}
        {m.failed === STOPPED ? (
          // You stopped it: no failure, just where it ended.
          <span className="agent-stopped text-xs text-muted">Stopped</span>
        ) : m.failed === PAUSED ? (
          // Theodore restarted: the turn went on after it.
          <span className="agent-stopped text-xs text-muted">
            Paused for the restart
          </span>
        ) : m.failed ? (
          <Alert status="danger" className="agent-failed">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description className="text-xs [overflow-wrap:anywhere]">
                {m.failed}
              </Alert.Description>
              {(onRetryFailed || onReport) && (
                <div className="mt-2 flex gap-1.5">
                  {onRetryFailed && (
                    <Button
                      size="sm"
                      variant="tertiary"
                      onPress={onRetryFailed}
                    >
                      Retry
                    </Button>
                  )}
                  {onReport && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="report-this"
                      onPress={onReport}
                    >
                      Report this
                    </Button>
                  )}
                  <TurnEndMark run={m.run} end="error" />
                </div>
              )}
            </Alert.Content>
          </Alert>
        ) : (
          <>
            {!m.text_in_steps && (
              <div className="text-sm leading-relaxed">
                <Md text={m.text} />
              </div>
            )}
            {refs && <div className="flex flex-wrap gap-1.5">{refs}</div>}
            <MessageAttachments attachments={m.attachments} />
          </>
        )}
        {after}
        {(!m.failed || m.duration_ms != null) && (
          <div className="flex flex-wrap items-center gap-2">
            {m.duration_ms != null && (
              <TurnFooter
                at={m.at}
                durationMs={m.duration_ms}
                model={m.model}
                agent={m.author.agent}
              />
            )}
            {!m.failed && (
              <MessageActions
                text={m.text}
                onRetry={onAskAgain}
                onReport={onReport}
              />
            )}
            {!!m.changed_files?.length && (
              <TurnFiles files={m.changed_files} onOpen={onOpenFile} />
            )}
            {!m.failed && <TurnEndMark run={m.run} end="done" />}
          </div>
        )}
      </div>
    </div>
  );
}

/** The reply still being written: the agent's tag, then its text as it
 *  streams and its steps, or with `timeline` both as one list in the order
 *  they came; under them the agent's indicator and the time so far. Stalled: a
 *  note under them, with Retry when `onRetry` is given. No Stop here — the
 *  composer has it. */
export const ChatLive = observer(function ChatLive({
  run,
  agent,
  badges,
  tagged,
  timeline = false,
  since,
  onRetry,
  className = '',
  data,
}: {
  /** `null`: not started yet (the ask is on its way). */
  run: string | null;
  agent?: AgentId | null;
  badges?: ReactNode;
  /** Name the agent: this chat has replies from more than one. */
  tagged?: boolean;
  /** A space turn: text and steps chronological. */
  timeline?: boolean;
  /** When a space turn started, for its timer. */
  since?: number;
  onRetry?: () => void;
  className?: string;
  /** `data-*` attributes for the bubble. */
  data?: Record<`data-${string}`, string>;
}) {
  const store = useRootStore();
  const stalled = run != null && store.ephemeral.stalled.has(run);
  const tools = (!timeline && run && store.ephemeral.runLog.get(run)) || [];
  return (
    <div
      data-variant="agent"
      className={`chat-live msg agent flex gap-3 ${className}`}
      {...data}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
        <AgentHeader agent={agent} tagged={tagged} badges={badges} />
        {run &&
          (timeline ? (
            <ToolRunContext.Provider value={run}>
              <LiveTimeline run={run} />
            </ToolRunContext.Provider>
          ) : (
            <LiveText run={run} />
          ))}
        {run && tools.length > 0 && (
          <ToolCalls tools={tools} running turn={run} />
        )}
        <div className="chat-status flex h-5 items-center gap-1.5">
          <RunIndicator run={run} />
          {timeline && (run != null || since != null) && (
            <LiveTimer run={run} since={since} />
          )}
        </div>
        {stalled && <StalledHint />}
        {stalled && onRetry && (
          <Button
            size="sm"
            variant="tertiary"
            className="h-7 w-fit px-2 text-xs"
            onPress={onRetry}
          >
            Retry
          </Button>
        )}
      </div>
    </div>
  );
});
