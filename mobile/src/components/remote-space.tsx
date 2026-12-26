/**
 * A space read from its computer by its local id, not followed here: a
 * sub-space (`/sub-space/<space or computer>/<child>`, pushed with Back,
 * docs/mobile.md "Sub-spaces") or a computer's own space opened from the
 * list (`/computer/<dev_…>/<id>`, a root screen like `/space/<id>`: the
 * main header, ☰ not Back). Nothing is mirrored, so the screen polls
 * `read_space` every 3 s while it is in front, and keeps what it last
 * loaded when the host can't be reached.
 *
 * ```text
 * [‹]      Fix the flaky test                        sub-space: PushedHeader (Back)
 *          sub-space of Retry on 429 · on mac-A · Waiting for you
 * [☰]      Port the parser                    [✎]    computer's space: MainHeader
 *          on mac-A · Running
 *  ... its last messages (read_space, up to 50) ...
 *  ⟳ Running: Edit tests/flaky.rs              32s   its running text
 *  ╭ ? Which fixture should it use? ─────────╮       its question ─▶ answer_space
 *  │ (fixtures/a)  (fixtures/b)  [Reply…]    │
 *  ╰─────────────────────────────────────────╯
 *                     Sending…  ╭ and the tests ╮  your send, at once
 * ╭──────────────────────────────────────────────╮
 * │ Message this sub-space…                 (↑) │  ─▶ send_to (its own mode: no chips)
 * ╰──────────────────────────────────────────────╯
 *
 * focused ─▶ readSpace now, then every 3 s ─▶ the host's signed, shape-checked
 *   answer ─▶ drawn        refused / offline ─▶ one line, the last read stays
 * blurred ─▶ the polling stops
 * send ─▶ the field cleared, your bubble "Sending…" (src/state/pending.ts)
 *   ─▶ ok ─▶ "Queued" while it runs, else kept until a read message of yours
 *      with that text (close in time) stands for it; refused ─▶ Retry / Edit
 * ```
 */
import { Stack, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View, type TextInputInstance } from 'react-native';
import {
  AttachButton,
  AttachmentStrip,
  ComposerDock,
  DraftHint,
  Conversation,
  ConversationScrollButton,
  Message,
  PromptInput,
  useAttach,
  useDraft,
  type ConversationHandle,
} from './chat';
import { FileLinkProvider } from './chat/file-link';
import { ChatMarkdown } from './markdown';
import type { BlobRef } from '../gen/fleet';
import type { SubSpaceMessage, SubSpaceRead } from '../fleet/types';
import { computerDraftKey } from '../fleet/drafts';
import { validDeviceId } from '../fleet/rules';
import { useServices } from '../services';
import { useGlassHeaderInset } from '../shell/glassHeader';
import { useFleetState } from '../state/fleet';
import {
  addSend,
  deliveryOf,
  dropSend,
  dropSends,
  selectSends,
  sendFailed,
  sendRetried,
  sendSettled,
  usePending,
} from '../state/pending';
import { log, track } from '../telemetry/log';
import { canSendWith } from '../ui/attachments';
import { Button, Empty, Notice } from '../ui/kit';
import {
  useRegisterContextMeter,
  useRegisterSpaceTree,
} from '../state/spaceTree';
import { contextMeter } from '../ui/contextMeter';
import { hasSubSpaces, rootState, type TreeSource } from '../ui/spaceTree';
import { computerSpaceHref, spaceHref } from '../shell/navigate';
import { subTreeUnder } from '../ui/subSpaceTree';
import { errorText, refusalCode, spaceTitle } from '../ui/logic';
import { Glass } from '../ui/native';
import { MainHeader } from './main-header';
import { SpaceTools } from './space-tools';
import { rowOfSubSpaceMessage, sentMs, unmatched } from '../ui/pending';
import { QuestionCard } from '../ui/QuestionCard';
import { PendingRow } from '../ui/SpaceChat';
import { Spinner } from '../ui/Spinner';
import {
  loadingText,
  messageFrom,
  messageKey,
  messageSide,
  openView,
  readErrorText,
  subSpaceQuestion,
  subSpaceSendable,
  subSpaceSubtitle,
} from '../ui/subSpaceScreen';
import { usePalette } from '../ui/theme';
import { formatDuration } from '../ui/turnRows';
import { useNow } from '../ui/useActivity';

/** How often the host is read while the screen is in front. */
export const SUB_SPACE_POLL_MS = 3000;
const DOCK_GUESS = 72;

function Row({ m }: { m: SubSpaceMessage }) {
  const p = usePalette();
  const side = messageSide(m);
  const from = messageFrom(m);
  return (
    <View style={styles.row}>
      {from ? (
        <Text style={[styles.small, styles.end, { color: p.muted }]}>
          {from}
        </Text>
      ) : null}
      {side === 'user' ? (
        <Message from="user">{m.text}</Message>
      ) : (
        <Message from="assistant">
          <ChatMarkdown>{m.text}</ChatMarkdown>
        </Message>
      )}
      {m.truncated ? (
        <Text style={[styles.small, { color: p.muted }]}>
          Cut: the whole message is on the computer.
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The screen's header: a root screen's is the main header (☰, new space;
 * the title over "on mac-A · Running"), a sub-space's the pushed one.
 */
function ScreenTitle({
  root,
  title,
  subtitle,
}: {
  root: boolean;
  title: string;
  subtitle?: string;
}) {
  if (root) return <MainHeader title={title} subtitle={subtitle} />;
  // A sub-space: Back, and the ring and tree button at the right.
  return (
    <Stack.Screen options={{ title, headerRight: () => <SpaceTools /> }} />
  );
}

/** Its running turn's text so far, with a timer since this screen saw it run. */
function Running({ text }: { text: string | null }) {
  const p = usePalette();
  const now = useNow(true);
  const [since] = useState(now);
  const s = Math.floor((now - since) / 1000);
  return (
    <Message from="assistant" accessibilityLabel="The sub-space is working">
      <View style={styles.running}>
        <Spinner color={p.accent} />
        <Text numberOfLines={3} style={[styles.runningText, { color: p.text }]}>
          {text ? `Running: ${text}` : 'Running'}
        </Text>
        <Text style={[styles.small, { color: p.muted }]}>
          {s < 60 ? `${s}s` : formatDuration(s * 1000)}
        </Text>
      </View>
    </Message>
  );
}

export function RemoteSpaceScreen({
  parent,
  child,
  root = false,
}: {
  /** The followed space it is under, or the computer (`dev_…`) it runs on. */
  parent: string;
  /** Its local id on the host. */
  child: string;
  /** Opened from the list: a root screen with the main header (☰). */
  root?: boolean;
}) {
  const { fleet } = useServices();
  const p = usePalette();
  const host = useFleetState((s) => s.spaces.find((x) => x.space === parent));
  // `/sub-space/<dev_…>/<id>`: a computer's own space, not a sub-space.
  const computer = useFleetState((s) =>
    validDeviceId(parent)
      ? s.devices.find((d) => d.deviceId === parent && d.trusted)
      : undefined,
  );
  const computerRows = useFleetState((s) => s.computerSpaces);
  const listed = useMemo(
    () =>
      computerRows.find((c) => c.hostDevice === parent && c.space === child),
    [computerRows, parent, child],
  );
  const mirrors = useFleetState((s) => s.mirrors[parent]?.subSpaces);
  const mirrored = mirrors?.[child];
  const connected = useFleetState((s) => s.connection === 'connected');
  const welcomed = useFleetState((s) => s.welcomed);
  // Read state of one space: another one opened in place starts afresh.
  const [readOf, setReadOf] = useState<{
    key: string;
    read: SubSpaceRead;
  } | null>(null);
  const [errorOf, setErrorOf] = useState<{
    key: string;
    text: string;
  } | null>(null);
  const key = `${parent}/${child}`;
  const read = readOf?.key === key ? readOf.read : null;
  const error = errorOf?.key === key ? errorOf.text : null;
  const setRead = useCallback(
    (r: SubSpaceRead) => setReadOf({ key, read: r }),
    [key],
  );
  const setError = useCallback(
    (t: string | null) => setErrorOf(t === null ? null : { key, text: t }),
    [key],
  );
  const [dock, setDock] = useState(DOCK_GUESS);
  const list = useRef<ConversationHandle>(null);
  const input = useRef<TextInputInstance>(null);
  const top = useGlassHeaderInset();
  // Before this run's devices list, a computer's space listed last time is
  // read on its saved row's word (the request still needs the pin).
  const hostDevice =
    host?.hostDevice ??
    computer?.deviceId ??
    (listed && validDeviceId(parent) ? parent : null);
  const hostName =
    host?.hostName ?? computer?.name ?? listed?.hostName ?? 'its computer';
  // Its draft: the space's rs_ id when the computer names one, else
  // <computer>/<local id> (docs/mobile.md "Drafts").
  const draft = useDraft(
    computerDraftKey(hostDevice, child, listed?.fleetSpace ?? null),
  );
  const text = draft.text;
  const setText = draft.setText;
  // Files for its .context/, sealed for the host (docs/mobile.md "Files").
  const attach = useAttach(child, hostDevice);
  // Your messages the host hasn't shown yet, under the child's id
  // (src/state/pending.ts); a read message of yours with the same text,
  // close in time, stands for one.
  const pending = usePending(selectSends(child));
  const shown = useMemo(
    () =>
      pending.length && read
        ? unmatched(pending, read.messages.map(rowOfSubSpaceMessage))
        : pending,
    [pending, read],
  );
  useEffect(() => {
    if (shown.length === pending.length) return;
    dropSends(
      child,
      pending.filter((x) => !shown.includes(x)).map((x) => x.key),
    );
  }, [child, pending, shown]);

  // Read now and every 3 s while in front; a read under way isn't doubled.
  // A failing poll is counted once per failing streak, not per tick.
  const busy = useRef(false);
  const failing = useRef(false);
  const poll = useCallback(async () => {
    if (!hostDevice || busy.current) return;
    busy.current = true;
    try {
      const r = await fleet.readSpace(hostDevice, child);
      setRead(r);
      setError(null);
      failing.current = false;
    } catch (e: unknown) {
      if (!failing.current) {
        failing.current = true;
        const code = refusalCode(e);
        track('sub_space_read_failed', { code });
        log.warn('sub-space read failed', {
          host_device: hostDevice,
          'error.code': code ?? 'fleet.read_failed',
        });
      }
      setError(readErrorText(hostName, errorText(e)));
    } finally {
      busy.current = false;
    }
  }, [fleet, hostDevice, hostName, child, setRead, setError]);
  const focused = useRef(false);
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      track('sub_space_opened', { from: 'screen' });
      void poll();
      const timer = setInterval(() => void poll(), SUB_SPACE_POLL_MS);
      return () => {
        focused.current = false;
        clearInterval(timer);
      };
    }, [poll]),
  );
  // Connected again: read at once, not at the next tick.
  useEffect(() => {
    if (connected && focused.current) void poll();
  }, [connected, poll]);
  const status =
    read?.status ?? mirrored?.status ?? listed?.status ?? 'unknown';

  const title =
    read?.title ||
    mirrored?.title ||
    listed?.title ||
    computerRows
      .filter((c) => c.hostDevice === parent)
      .flatMap((c) => c.subSpaces)
      .find((s) => s.space === child)?.title ||
    child;
  const toEnd = useCallback(() => list.current?.scrollToEnd(), []);
  const view = openView({ read, error });

  // The header's ring and the right drawer's whole tree: the followed
  // space's, or the computer's row the space is in.
  const context = read?.context;
  const meter = useMemo(() => contextMeter(context), [context]);
  useRegisterContextMeter(meter);
  const tree = useMemo<TreeSource | null>(() => {
    if (host) {
      return hasSubSpaces(mirrors)
        ? {
            root: parent,
            rootTitle: spaceTitle(host),
            rootState: rootState(host.status),
            current: child,
            openFrom: parent,
            rootPath: String(spaceHref(parent)),
            subs: mirrors ?? {},
          }
        : null;
    }
    const row = computerRows.find(
      (r) =>
        r.hostDevice === parent &&
        (r.space === child || r.subSpaces.some((s) => s.space === child)),
    );
    if (!row) return null;
    const under = subTreeUnder(row.space, row.subSpaces);
    return hasSubSpaces(under)
      ? {
          root: row.space,
          rootTitle: row.title || row.space,
          rootState: rootState(row.status),
          current: child,
          openFrom: parent,
          rootPath: String(computerSpaceHref(parent, row.space)),
          subs: under,
        }
      : null;
  }, [host, mirrors, computerRows, parent, child]);
  useRegisterSpaceTree(tree);

  if (!hostDevice && !welcomed) {
    // The fleet isn't there yet: nothing says the space is gone.
    return (
      <View style={[styles.loading, { paddingTop: top + 24 }]}>
        <ScreenTitle root={root} title={listed?.title || 'Space'} />
        <Spinner color={p.muted} />
        <Text style={[styles.small, styles.center, { color: p.muted }]}>
          {loadingText(hostName, false)}
        </Text>
      </View>
    );
  }

  if (!hostDevice) {
    return (
      <View style={{ paddingTop: top }}>
        <ScreenTitle root={root} title={root ? 'Space' : 'Sub-space'} />
        <Empty
          title={
            validDeviceId(parent)
              ? "This space's computer isn't trusted here any more"
              : "This sub-space's space isn't in your fleet any more"
          }
          hint={
            validDeviceId(parent)
              ? 'Trust it again in Devices.'
              : 'It was removed, or you no longer follow it.'
          }
        />
      </View>
    );
  }

  const sendable = subSpaceSendable(status);
  const canSubmit = sendable && !!hostDevice && canSendWith(text, attach.list);
  const fileTarget = hostDevice
    ? { space: child, hostDevice, hostName, spaceName: title }
    : null;
  /** The request behind a bubble: its answer settles or fails the bubble. */
  const dispatch = (key: string, t: string, attachments: BlobRef[] = []) => {
    if (!hostDevice) return;
    const row = () => pending.find((x) => x.key === key);
    const delivery = deliveryOf(child, key);
    fleet
      .sendTo(hostDevice, child, t, attachments, key, delivery)
      .then((r) => {
        track('message_sent', {
          surface: 'sub_space',
          kind: 'send',
          queued: r.queued,
          ms: sentMs(row()),
          retries: row()?.retries ?? 0,
          outcome: 'ok',
          code: null,
        });
        sendSettled(child, key, r);
        void poll();
      })
      .catch((e: unknown) => {
        // Its row arrived, or you took it back.
        if (delivery.signal?.aborted) return;
        track('message_sent', {
          surface: 'sub_space',
          kind: 'send',
          queued: false,
          ms: sentMs(row()),
          retries: row()?.retries ?? 0,
          outcome: 'failed',
          code: refusalCode(e),
        });
        sendFailed(child, key, errorText(e));
      });
  };
  const send = () => {
    const t = text.trim();
    if (!t || !canSubmit) return;
    const { refs, files } = attach.take();
    draft.clear();
    const key = addSend({
      space: child,
      text: t,
      at: Date.now(),
      files,
      attachments: refs,
    });
    toEnd();
    dispatch(key, t, refs);
  };
  const retry = (key: string) => {
    const again = sendRetried(child, key);
    if (again) dispatch(key, again.text, again.attachments);
  };
  const edit = (key: string) => {
    const back = pending.find((x) => x.key === key);
    dropSend(child, key);
    if (back) {
      setText(back.text);
      input.current?.focus();
    }
  };

  const question = read ? subSpaceQuestion(read) : null;
  const header = (
    <View style={styles.details}>
      {root ? null : (
        <Text
          selectable
          style={[styles.small, styles.center, { color: p.muted }]}
        >
          {subSpaceSubtitle({
            parentTitle: host ? spaceTitle(host) : null,
            hostName,
            status,
            done: read?.done ?? mirrored?.done ?? false,
          })}
        </Text>
      )}
      {read?.goal ? (
        <Text selectable style={[styles.goal, { color: p.text }]}>
          {read.goal}
        </Text>
      ) : null}
      {read?.error ? <Notice tone="danger">{read.error}</Notice> : null}
    </View>
  );
  const footer = (
    <View style={styles.tail}>
      {status === 'running' ? <Running text={read?.live ?? null} /> : null}
      {shown.map((x) => (
        <PendingRow
          key={x.key}
          p={x}
          onRetry={() => retry(x.key)}
          onEdit={() => edit(x.key)}
        />
      ))}
      {question && hostDevice ? (
        <QuestionCard
          key={question.askId}
          question={question}
          from={`${hostName} · ${title}`}
          surface="sub_space"
          answer={(answers) =>
            fleet
              .answerSpace(hostDevice, child, question.askId, answers)
              .then(() => void poll())
          }
          onFocusAnswer={toEnd}
        />
      ) : null}
    </View>
  );
  const empty = shown.length ? null : view === 'chat' ? (
    <Text style={[styles.small, styles.center, { color: p.muted }]}>
      Nothing said yet.
    </Text>
  ) : view === 'failed' ? (
    <Empty title="Couldn't open this space" hint={error ?? undefined}>
      <Button
        label="Retry"
        onPress={() => void poll()}
        accessibilityLabel={`Retry reading it from ${hostName}`}
      />
    </Empty>
  ) : (
    <View
      style={styles.loading}
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={loadingText(hostName, connected)}
    >
      <Spinner color={p.muted} />
      <Text style={[styles.small, styles.center, { color: p.muted }]}>
        {loadingText(hostName, connected)}
      </Text>
    </View>
  );
  const notes = [
    // Before the first read the body says it, with Retry.
    error && view === 'chat' ? (
      <Text
        key="error"
        numberOfLines={3}
        selectable
        style={[styles.small, { color: p.danger }]}
      >
        {error}
      </Text>
    ) : null,
  ].filter((n) => n !== null);

  return (
    <FileLinkProvider target={fileTarget}>
      <View className="flex-1 bg-background">
        <ScreenTitle
          root={root}
          title={title}
          subtitle={subSpaceSubtitle({
            parentTitle: null,
            hostName,
            status,
            done: read?.done ?? false,
          })}
        />
        <Conversation
          // Mounted again once the first read lands: the list starts at
          // its end with the messages there, never empty and scrolled off.
          key={`${key}:${view === 'chat' ? 'chat' : 'wait'}`}
          ref={list}
          data={read?.messages ?? []}
          keyExtractor={(m) => messageKey(m, read?.messages.indexOf(m) ?? 0)}
          renderItem={({ item }) => <Row m={item} />}
          header={header}
          footer={footer}
          empty={empty}
          composerHeight={dock}
          topInset={top}
        >
          <ConversationScrollButton />
        </Conversation>
        <ComposerDock floating onHeight={setDock}>
          {notes.length > 0 ? (
            <Glass radius={20} style={styles.notes}>
              {notes}
            </Glass>
          ) : null}
          <PromptInput
            value={text}
            onChangeText={setText}
            onFocus={draft.onFocus}
            onBlur={draft.onBlur}
            hint={
              draft.hint ? (
                <DraftHint from={draft.hint.from} onUse={draft.use} />
              ) : null
            }
            onSubmit={send}
            placeholder={
              status === 'running'
                ? 'Add to its queue…'
                : 'Message this sub-space…'
            }
            disabled={!sendable || !hostDevice}
            editable={sendable}
            canSubmit={canSubmit}
            above={
              <AttachmentStrip
                list={attach.list}
                notice={attach.notice}
                onRetry={attach.retry}
                onRemove={attach.remove}
              />
            }
            leading={
              <AttachButton
                onPick={(s) => void attach.pick(s)}
                disabled={!sendable || !hostDevice}
                busy={attach.picking}
                testID="sub-space-attach"
              />
            }
            inputRef={input}
            testID="sub-space-composer"
          />
        </ComposerDock>
      </View>
    </FileLinkProvider>
  );
}

const styles = StyleSheet.create({
  row: { paddingBottom: 20, gap: 4 },
  tail: { gap: 20, paddingBottom: 4 },
  details: { gap: 8, paddingBottom: 20, alignItems: 'center' },
  goal: { fontSize: 15, lineHeight: 20, textAlign: 'center' },
  small: { fontSize: 13 },
  center: { textAlign: 'center' },
  end: { textAlign: 'right' },
  running: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  runningText: { flexShrink: 1, flex: 1, fontSize: 15 },
  loading: { paddingVertical: 24, alignItems: 'center', gap: 12 },
  notes: { gap: 8, padding: 12, marginBottom: 8 },
});
