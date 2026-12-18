/**
 * Spaces (docs/spaces.md), hidden behind build mode: the space page (chat
 * with the agent on the left, the live diff vs base on the right), the
 * New space dialog, and the "turn done" notices (Settings → Spaces:
 * `settings/SpacesSettingsPage`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, RefObject } from 'react';

import {
  Archive,
  ArrowUpFromLine,
  ArrowUturnCcwLeft,
  BranchesRight,
  ChevronDown,
  ChevronRight,
  CodeMerge,
  CodePullRequest,
  Cloud,
  Display,
  Folder,
  FolderOpen,
  LayoutSideContentRight,
} from '@gravity-ui/icons';
import {
  Alert,
  Button,
  Dropdown,
  Input,
  InputGroup,
  Label,
  Modal,
  Popover,
  TextField,
  ToggleButton,
  Tooltip,
  Typography,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type {
  AgentId,
  FileDiff,
  HunkId,
  Project,
  SetSpaceSettingsRequest,
  ShipAction,
  SkillInfo,
  Space,
  SpaceConfigView,
  SpaceMode,
  SpaceStart,
  FleetMachineSize,
} from '../../gen/contract';
import { api, CommandFailure, HOST_UNSUPPORTED } from '../../core/api';
import { STORAGE_NS } from '../../stores/UiStore';
import { ALL } from '../../core/workspaces';

import { useRootStore, useUi } from '../../stores/context';
import { K, Spinner } from '../bits';
import { CommandHints } from '../commands';
import { DiffPane, type ComposerState } from '../DiffPane';
import { WhitespaceToggle } from '../review/WhitespaceToggle';
import { RevisionError } from '../review/RevisionError';
import { scrollIntoDiff } from '../review/headerClearance';
import type { ReviewMode } from '../GroupsPane';
import { useAttachments } from '../attachments';
import { NEW_SPACE } from '../../stores/DraftStore';
import { SpaceLog } from './SpaceLog';
import {
  MODE_LABEL,
  capMode,
  modesUpTo,
  startableDevices,
} from '../fleet/fleet';
import {
  CLOUD_NAME,
  cloudToSetUp,
  defaultMachine,
  isCloud,
} from '../fleet/cloud';
import { CloudMachinePicker } from '../fleet/CloudMachinePicker';
import { sendToSpace } from './send';
import {
  stopSpaceNow as stopSpace,
  unarchiveSpaceNow,
} from './optimisticActions';
import type { VirtualChatControl } from './VirtualChat';
import { canSendNow } from './queue';
import { attachTerminalMention, stripTerminalMention } from './terminalMention';
import { useSpaceMentions } from './spaceMention';
import { latinKey, useViewKeys } from '../keys';
import {
  AgentChip,
  boxAgent,
  ChipMenu,
  Composer,
  useEnabledAgents,
} from './Composer';
import { SecretWarning } from './SecretWarning';
import { findSecrets } from '../secrets';
import { running } from '../AgentMenu';
import { useAgentModels } from '../useAgentModels';
import { agentModel } from '../agentModel';
import { ReviewMenu } from './ReviewMenu';
import { markSpaceSeen } from './seen';
import { useProjectIssues } from './useProjectIssues';
import {
  parseIssueRef,
  parsePrRef,
  startFooter,
  type StartKind,
} from './newSpaceStart';
import { setTerminalOpenFor, terminalOpenFor } from './terminalOpen';
import { runControl, settingUp } from './commands';
import { SpaceSetupAssistHint } from './ConfigSection';
import { SpaceAgents, SubSpaceBanner } from './SpaceAgents';
import { subtreeOf, unarchiveWithCopy } from './subspaces';
import { SpacePaused } from './SpacePaused';
import { SpaceResuming } from './SpaceResuming';
import { SpaceProgress } from './SpaceProgress';
import { BaseMoved, UpdatingBanner } from './BaseUpdate';
import {
  archive,
  subsGoingAlong,
  MergedChip,
  openSpacePr,
  SpaceMergeButton,
  SpacePrPane,
} from './SpacePr';

// Also used by the sidebar's row menu.
export { archive };
import { revertItems } from './SpaceRewind';
import { ContextMeter } from './ContextRing';
import { LONG_MESSAGE_WARNING, longMessageWarning } from './contextMeter';
import {
  LogsDrawer,
  LogsToggle,
  PortChips,
  RunButton,
  TrustPrompt,
  toggleRun,
  useSpaceConfig,
  useSpaceLogsSeed,
} from './SpaceCommands';
import { TerminalDrawer, TerminalToggle } from './Terminal';
import { reportChat, reportCommand } from '../reportChat';
import { useDrawerHeight } from './drawerHeight';
import { ErrorOrUpgrade } from '../PlanCard';
import { allowedOr, modeBlock, policedItems } from '../team/policy';
import {
  stageLabel,
  autoArchiveDays,
  shipTitle,
  diffStat,
  actionablePlan,
  nextMode,
  spaceKeyAction,
  spaceChatKey,
  spaceStage,
  unshipped,
  liveTurns,
  spaceTitle,
  plainError,
  RUN_ELSEWHERE,
  remoteOf,
  runsOnLabel,
  toggleDrawer,
  sendModel,
  sendEffort,
  remoteStartPicks,
  spaceOwnEffort,
  spaceOwnModel,
  type Drawer,
  type EffortPick,
  type ModelPick,
} from './spaces';
import { SourceBadge } from './SourceBadge';

/** What the agent may do in a turn (docs/spaces.md §5). */
const MODES: { id: SpaceMode; label: string; hint: string }[] = [
  { id: 'ask', label: 'Ask', hint: 'Read only, no edits' },
  {
    id: 'plan',
    label: 'Plan',
    hint: 'Explore, then a plan to approve before any edit',
  },
  { id: 'edit', label: 'Edit', hint: 'Edit files in the space' },
  { id: 'run', label: 'Run', hint: 'Edit and run any command' },
];

/** The whole branch diff, ungrouped — every file of the revision. */
const WHOLE_DIFF: ReviewMode = { mode: 'groups', group: null, file: null };

type Store = ReturnType<typeof useRootStore>;

const LS_SPACE_CHANGES = `${STORAGE_NS}theodore-space-changes`;
type Ui = ReturnType<typeof useUi>;

/** What the page's keys reach inside the chat and the ship controls. */
interface ChatHandle {
  focus: () => void;
  cycleMode: () => void;
}
interface ShipHandle {
  primary: () => void;
  alternate: () => void;
}

async function openGroupedReview(store: Store, ui: Ui, space: Space) {
  const res = await api.spaceReview({ space: space.id, group: true });
  await store.sync.openPr(res.pr);
  ui.go({ name: 'review', pr: res.pr });
}

export function unarchive(
  store: Store,
  space: Pick<Space, 'id'>,
): Promise<void> {
  return unarchiveSpaceNow(store, space);
}

export const SpacePage = observer(function SpacePage({ id }: { id: string }) {
  const store = useRootStore();
  const ui = useUi();
  const space = store.models.spaces.get(id);
  // Runs on another device (docs/fleet.md): the same page, without what
  // only this device's worktree has.
  const remote = space ? remoteOf(space) : null;
  const chat = useRef<ChatHandle | null>(null);
  const ship = useRef<ShipHandle | null>(null);
  const { config, refresh: refreshConfig } = useSpaceConfig(
    id,
    remote ? undefined : space,
  );
  // The changes pane can be hidden for a chat-only page; remembered for
  // every space (it's a way of working, not a per-space thing).
  const [changesPicked, setShowChanges] = useState(
    () => localStorage.getItem(LS_SPACE_CHANGES) !== '0',
  );
  const showChanges = changesPicked && !remote;
  const toggleChanges = () =>
    setShowChanges((v) => {
      localStorage.setItem(LS_SPACE_CHANGES, v ? '0' : '1');
      return !v;
    });
  // A changed file's chip in the chat opens the pane; `SpaceChanges` aims it.
  const changesFocus = store.ephemeral.spaceChangesFocus.get(id);
  useEffect(() => {
    if (!changesFocus) return;
    localStorage.setItem(LS_SPACE_CHANGES, '1');
    setShowChanges(true);
  }, [changesFocus]);
  // One drawer at a time under the page, so the chat keeps its height. The
  // terminal one is remembered per space (`terminalOpen.ts`), default
  // closed: its shells live in the core regardless, so reopening it (or
  // navigating back to the page) just re-lists and re-attaches them. The
  // page is keyed by space, so this reads once.
  const [picked, setDrawer] = useState<Drawer | null>(() =>
    terminalOpenFor(id) ? 'terminal' : null,
  );
  const drawer = remote ? null : picked;
  const toggle = useCallback(
    (which: Drawer) =>
      setDrawer((d) => {
        const next = toggleDrawer(d, which);
        setTerminalOpenFor(id, next === 'terminal');
        return next;
      }),
    [id],
  );
  const logsOpen = drawer === 'logs';
  const terminalOpen = drawer === 'terminal';
  // The drawer gives way to the chat: capped by the room left once the chat
  // log keeps ~200 px and the composer its height, re-measured as the
  // window resizes (`drawerHeight.ts`).
  const panes = useRef<HTMLDivElement>(null);
  const drawerH = useDrawerHeight(
    panes,
    terminalOpen ? 300 : 260,
    drawer !== null,
  );
  const toggleTerminal = () => toggle('terminal');
  // ⌃` toggles it from anywhere on the page, composer included — the same
  // reach as ⌘.'s stop, below.
  const isRemote = remote != null;
  useEffect(() => {
    if (isRemote) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.key !== '`') return;
      e.preventDefault();
      toggle('terminal');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [toggle, isRemote]);
  // Only once the row says where it runs: a remote space's logs are on its
  // host, and a space not loaded yet (or gone) has none to read.
  useSpaceLogsSeed(id, space != null && !isRemote);
  const run = space && !remote ? runControl(config, space) : null;

  // Page keys (docs/spaces.md §3) — never while typing in the composer.
  useViewKeys(
    ui,
    (e) => {
      if (!space || e.key === 'Escape') return false;
      const action = spaceKeyAction(latinKey(e), e.shiftKey);
      const archived = space.status === 'archived';
      const running = space.status === 'running';
      // A remote space: the chat, its mode and Archive; the rest is the
      // host's.
      if (
        remoteOf(space) &&
        action !== 'focus' &&
        action !== 'mode' &&
        action !== 'archive'
      )
        return false;
      switch (action) {
        case 'focus':
          chat.current?.focus();
          return;
        case 'mode':
          chat.current?.cycleMode();
          return;
        case 'review':
          if (!archived)
            void openGroupedReview(store, ui, space).catch(() => {});
          return;
        case 'run':
          if (!run) return false;
          void toggleRun(space, !run.running);
          return;
        case 'ship':
          ship.current?.primary();
          return;
        case 'ship-alt':
          ship.current?.alternate();
          return;
        case 'open-pr':
          if (space.pr) openSpacePr(store, ui, space);
          return;
        case 'changes':
          toggleChanges();
          return;
        case 'whitespace':
          if (!showChanges) return false;
          ui.toggleHideWhitespace();
          return;
        case 'archive':
          if (!running && !archived)
            archive(store, space, subsGoingAlong(store, space));
          return;
        default:
          return false;
      }
    },
    [space?.id, space?.status, space?.pr, run?.running, !!run, showChanges],
  );

  // ⌘. stops the turn — from anywhere on the page, the composer included.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || latinKey(e) !== '.') return;
      const current = store.models.spaces.get(id);
      if (current?.status !== 'running') return;
      e.preventDefault();
      stopSpace(store, current);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [store, id]);

  useEffect(() => {
    void store.sync.openPr(spaceChatKey(id));
  }, [store, id]);

  // Open the live diff without grouping before anything asks for its
  // revision (a cold `get_revision` would open it grouped).
  const [opened, setOpened] = useState(false);
  const live = space && space.status !== 'archived';
  useEffect(() => {
    if (!live || isRemote) return;
    let on = true;
    api
      .spaceReview({ space: id, group: false })
      .then(() => on && setOpened(true))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [id, live, isRemote]);

  // Seen only when you can see it: a turn that ends with the window in the
  // background still counts on the dock badge until you come back.
  const updatedAt = space?.updated_at;
  useEffect(() => {
    if (updatedAt == null) return;
    const mark = () => markSpaceSeen(id, updatedAt);
    if (document.hasFocus()) mark();
    window.addEventListener('focus', mark);
    return () => window.removeEventListener('focus', mark);
  }, [id, updatedAt]);

  if (!space) return <NoSpace id={id} />;
  return (
    <div className="view space-page flex min-w-0 flex-1 flex-col">
      <SpaceHeader
        space={space}
        ship={ship}
        config={config}
        logsOpen={logsOpen}
        onToggleLogs={() => toggle('logs')}
        terminalOpen={terminalOpen}
        onToggleTerminal={toggleTerminal}
        showChanges={showChanges}
        onToggleChanges={toggleChanges}
      />
      <SubSpaceBanner space={space} />
      {!remote && <UpdatingBanner space={space} />}
      {/* The panes clip to this row, so a drawer below never sits under them;
          the drawer is capped by the room left, so the chat keeps a usable
          height. */}
      <div ref={panes} className="flex min-h-0 flex-1 overflow-hidden">
        <section
          className={
            showChanges
              ? 'flex min-h-0 w-[40%] min-w-[340px] flex-col border-r border-separator bg-background'
              : 'flex min-h-0 w-full min-w-0 flex-col bg-background'
          }
        >
          {!remote && (
            <div className="mx-auto w-full max-w-[860px]">
              <TrustPrompt
                space={space}
                config={config}
                onChanged={refreshConfig}
              />
            </div>
          )}
          <SpaceChat space={space} config={config} handle={chat} />
        </section>
        {showChanges && (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {opened || !live ? (
              space.pr ? (
                <SpacePrPane
                  space={space.id}
                  pr={space.pr}
                  changes={<SpaceChanges space={space} />}
                  showChanges={changesFocus}
                />
              ) : (
                <SpaceChanges space={space} />
              )
            ) : (
              <div className="grid flex-1 place-items-center text-muted">
                <Spinner />
              </div>
            )}
          </section>
        )}
      </div>
      {logsOpen && (
        <LogsDrawer
          space={space}
          onClose={() => toggle('logs')}
          height={drawerH}
        />
      )}
      {terminalOpen && live && (
        <TerminalDrawer
          space={space.id}
          open={terminalOpen}
          onClose={() => toggle('terminal')}
          height={drawerH}
        />
      )}
      {space.mirror && !remote && (
        <MirrorBanner
          space={space}
          folder={
            store.models.projects.get(space.project)?.path ?? 'the folder'
          }
        />
      )}
      {space.status === 'archived' && (
        <ArchivedBanner space={space} canUnarchive={!remote} />
      )}
      <CommandHints
        ids={
          remote
            ? [
                'space.message',
                'space.mode',
                'space.stop',
                'space.archive',
                'back',
              ]
            : [
                'space.message',
                'space.mode',
                'space.changes',
                'space.terminal',
                'space.stop',
                'space.review',
                ['space.ship', space.pr ? 'push' : 'ship'],
                !!space.pr && 'space.open-pr',
                !!run && ['space.run', run.running ? 'stop' : 'run'],
                'space.archive',
                'back',
              ]
        }
      />
    </div>
  );
});

/** No row for `id`: a space just started on another device whose row
 *  hasn't come yet (or failed to start), else one that is gone. */
const NoSpace = observer(function NoSpace({ id }: { id: string }) {
  const started = useRootStore().fleet.spaces.get(id);
  return (
    <div className="view grid flex-1 place-items-center text-muted">
      {!started ? (
        'This space no longer exists.'
      ) : started.error || started.status === 'failed' ? (
        <span role="alert" className="text-danger">
          {started.error ? (
            <ErrorOrUpgrade text={started.error} />
          ) : (
            `It didn't start on ${started.host_name}.`
          )}
        </span>
      ) : (
        <span className="flex items-center gap-2">
          <Spinner />
          Starting on {started.host_name}…
        </span>
      )}
    </div>
  );
});

/** Unarchive the space, then the sub-spaces that were archived under it,
 *  nearest first (a child needs its parent's worktree base). */
export function unarchiveWithSubs(
  store: Store,
  space: Pick<Space, 'id'>,
  subs: Pick<Space, 'id'>[],
): Promise<void> {
  return unarchiveSpaceNow(store, space, subs);
}

const ArchivedBanner = observer(function ArchivedBanner({
  space,
  canUnarchive,
}: {
  space: Space;
  /** Not a remote space: archiving forgot its copy here. */
  canUnarchive: boolean;
}) {
  const store = useRootStore();
  const [busy, setBusy] = useState(false);
  // Archive took these along; they come back on request, not on their own.
  const subs = canUnarchive
    ? subtreeOf(space.id, store.models.spaces.all(), true).filter(
        (s) => !s.remote,
      )
    : [];
  return (
    <Alert status="accent" className="m-3 w-auto shrink-0 items-center">
      <Alert.Content>
        <Alert.Description>
          Archived. The transcript and the checkpoint ref are kept.
        </Alert.Description>
      </Alert.Content>
      {canUnarchive && (
        <Button
          size="sm"
          variant="secondary"
          className="space-unarchive shrink-0"
          isPending={busy}
          onPress={() => {
            setBusy(true);
            void unarchive(store, space).finally(() => setBusy(false));
          }}
        >
          <ArrowUturnCcwLeft className="size-3.5" />
          Unarchive
        </Button>
      )}
      {canUnarchive && subs.length > 0 && (
        <Button
          size="sm"
          variant="secondary"
          className="space-unarchive-with-subs shrink-0"
          isPending={busy}
          onPress={() => {
            setBusy(true);
            void unarchiveWithSubs(store, space, subs).finally(() =>
              setBusy(false),
            );
          }}
        >
          <ArrowUturnCcwLeft className="size-3.5" />
          {unarchiveWithCopy(subs.length)}
        </Button>
      )}
    </Alert>
  );
});

const SpaceHeader = observer(function SpaceHeader({
  space,
  ship,
  config,
  logsOpen,
  onToggleLogs,
  terminalOpen,
  onToggleTerminal,
  showChanges,
  onToggleChanges,
}: {
  space: Space;
  ship: MutableRefObject<ShipHandle | null>;
  config: SpaceConfigView | null;
  logsOpen: boolean;
  onToggleLogs: () => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  showChanges: boolean;
  onToggleChanges: () => void;
}) {
  const store = useRootStore();
  const running = space.status === 'running';
  const archived = space.status === 'archived';
  const remote = remoteOf(space);
  // A remote space's project is the host's, even when one here has its id.
  const project = remote ? undefined : store.models.projects.get(space.project);
  const pr =
    space.pr && !remote ? store.models.prSummaries.get(space.pr) : undefined;
  const stage = spaceStage(space, pr?.state);
  // A sub-space merged by its parent's agent names that parent.
  const mergedInto =
    stage === 'merged_into_parent' && space.parent
      ? store.models.spaces.get(space.parent.space)
      : undefined;
  const days = autoArchiveDays(store.models.settings.all(), space.project);
  return (
    // Just what you act on: the name, and the stage only once it says
    // something (in review, done). Branch, base and agent are in the
    // name's tooltip.
    // The title keeps 9rem (plus the stage chip's room) on the first line;
    // the actions drop to a line of their own when they don't fit beside
    // it, and give up their labels first (`.space-header`, styles.css).
    <header className="space-header flex min-h-14 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-separator px-6 py-2 [&>button]:shrink-0">
      <div
        className={`flex flex-1 basis-0 items-center gap-2 ${stage === 'drafting' ? 'min-w-[9rem]' : 'min-w-[18rem]'}`}
      >
        <Typography.Heading
          level={6}
          className="min-w-[9rem] shrink truncate"
          title={`${space.branch} ← ${space.base} · ${space.agent}`}
        >
          {spaceTitle(space)}
        </Typography.Heading>
        {space.source && <SourceBadge source={space.source} />}
        {stage === 'done' && <MergedChip space={space} />}
        {stage !== 'drafting' && stage !== 'done' && (
          <span
            className="space-stage shrink-0 rounded-full bg-default px-2 py-0.5 text-xs"
            title={
              space.done_at && days > 0
                ? `Archives itself ${days} day${days === 1 ? '' : 's'} after it was done`
                : undefined
            }
          >
            {stageLabel(stage, mergedInto ? spaceTitle(mergedInto) : null)}
            {pr ? ` · #${pr.pr.number}` : ''}
          </span>
        )}
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 [&>button]:shrink-0">
        {remote ? (
          // Its worktree, diff, terminal and shipping are on the host:
          // one quiet note instead of buttons that could only fail here.
          <span
            className="space-runs-on px-1 text-xs text-muted"
            title={`${remote.project_name} · ${space.branch}`}
          >
            {runsOnLabel(remote)}
          </span>
        ) : (
          <SpaceLocalActions
            space={space}
            ship={ship}
            config={config}
            logsOpen={logsOpen}
            onToggleLogs={onToggleLogs}
            terminalOpen={terminalOpen}
            onToggleTerminal={onToggleTerminal}
            project={project}
            stage={stage}
          />
        )}
        <Tooltip>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Archive space"
            isIconOnly
            className="space-archive shrink-0"
            isDisabled={running || archived}
            onPress={() => archive(store, space, subsGoingAlong(store, space))}
          >
            <Archive className="size-4" />
          </Button>
          <Tooltip.Content>
            {remote ? (
              <>
                Archive <K>⇧E</K> — forgets it here; it stays on{' '}
                {remote.host_name}
              </>
            ) : (
              <>
                Archive <K>⇧E</K> — removes the worktree; the transcript and
                checkpoints are kept
              </>
            )}
          </Tooltip.Content>
        </Tooltip>
        {!remote && (
          <Tooltip>
            <ToggleButton
              isIconOnly
              size="sm"
              aria-label="Changes"
              className="shrink-0"
              isSelected={showChanges}
              onChange={onToggleChanges}
            >
              <LayoutSideContentRight className="size-4" />
            </ToggleButton>
            <Tooltip.Content>
              {showChanges ? 'Hide' : 'Show'} the changes <K>D</K>
            </Tooltip.Content>
          </Tooltip>
        )}
      </div>
    </header>
  );
});

/** The header's buttons that act on this device's worktree: base update,
 *  run, ports, logs, terminal, review, ship, the PR, mirror. */
const SpaceLocalActions = observer(function SpaceLocalActions({
  space,
  ship,
  config,
  logsOpen,
  onToggleLogs,
  terminalOpen,
  onToggleTerminal,
  project,
  stage,
}: {
  space: Space;
  ship: MutableRefObject<ShipHandle | null>;
  config: SpaceConfigView | null;
  logsOpen: boolean;
  onToggleLogs: () => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  project: Project | undefined;
  stage: ReturnType<typeof spaceStage>;
}) {
  const store = useRootStore();
  const ui = useUi();
  const archived = space.status === 'archived';
  return (
    <>
      {/* Once its PR merged, Continue moves it onto the new base. */}
      {!(space.pr && stage === 'done') && <BaseMoved space={space} />}
      <RunButton space={space} config={config} />
      <PortChips space={space} />
      <LogsToggle open={logsOpen} onToggle={onToggleLogs} />
      {!archived && (
        <TerminalToggle open={terminalOpen} onToggle={onToggleTerminal} />
      )}
      <ReviewMenu space={space} />
      {!archived && project && (
        <ShipControls
          space={space}
          local={project.path != null}
          handle={ship}
        />
      )}
      {!archived && space.pr && <SpaceMergeButton space={space} />}
      {space.pr && (
        <Button
          size="sm"
          variant="ghost"
          className="btn-collapsible"
          aria-label="Open the PR"
          onPress={() => openSpacePr(store, ui, space)}
        >
          <CodePullRequest className="size-3.5" />
          <span className="btn-label">PR</span>
        </Button>
      )}
      {!archived && project?.path != null && (
        <MirrorToggle space={space} folder={project.path} />
      )}
    </>
  );
});

interface ShipChoice {
  action: ShipAction;
  label: string;
  /** One line under the title field: what happens on confirm. */
  hint: string;
}

/** Open PR (▾ Open as draft) / Push on a host project; Merge locally
 *  (▾ Keep as branch) on a local folder. Confirming lets you edit the
 *  commit / PR title first. */
const ShipControls = observer(function ShipControls({
  space,
  local,
  handle,
}: {
  space: Space;
  local: boolean;
  /** `P` / `⇧P` on the page. */
  handle: MutableRefObject<ShipHandle | null>;
}) {
  const store = useRootStore();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<ShipChoice | null>(null);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const running = space.status === 'running';
  const changed = space.head_sha !== space.base_sha;

  const ship = async (action: ShipAction, t: string | null) => {
    setBusy(true);
    try {
      const s = await api.shipSpace({ space: space.id, action, title: t });
      setOpen(false);
      const where = s.shipped?.branch ?? s.branch;
      store.notify({
        kind: 'done',
        title:
          action === 'merge_locally'
            ? `Merged into ${where}`
            : action === 'keep_branch'
              ? `Wrote branch ${where}`
              : action === 'push'
                ? `Pushed to ${where}`
                : `Pushed ${where}; opening the PR…`,
      });
    } catch {
      // toasted by api.ts; the popover stays open to retry
    } finally {
      setBusy(false);
    }
  };

  if (space.pr) {
    const pending = unshipped(space);
    handle.current = {
      primary: () => {
        if (!running && !busy && pending) void ship('push', null);
      },
      alternate: () => {},
    };
    return (
      <Tooltip>
        <Button
          size="sm"
          variant="secondary"
          className="space-push btn-collapsible-narrow"
          aria-label="Push"
          isDisabled={running || busy || !pending}
          isPending={busy}
          onPress={() => void ship('push', null)}
        >
          <ArrowUpFromLine className="size-3.5" />
          <span className="btn-label-narrow">Push</span>
        </Button>
        <Tooltip.Content>
          {pending
            ? 'One new commit on the PR branch with the turns since the last push'
            : 'Nothing new since the last push'}
        </Tooltip.Content>
      </Tooltip>
    );
  }

  const primary: ShipChoice = local
    ? {
        action: 'merge_locally',
        label: 'Merge locally',
        hint: "One commit by you, merged into the folder's checked-out branch. Refused if the folder has uncommitted changes or the merge conflicts.",
      }
    : {
        action: 'open_pr',
        label: 'Open PR',
        hint: `One commit by you, pushed to ${space.branch}, opened as a PR into ${space.base}.`,
      };
  const alternate: ShipChoice = local
    ? {
        action: 'keep_branch',
        label: 'Keep as branch',
        hint: `One commit by you, written as branch ${space.branch} in the folder. Nothing is checked out or merged.`,
      }
    : {
        action: 'open_draft_pr',
        label: 'Open as draft',
        hint: `One commit by you, pushed to ${space.branch}, opened as a draft PR into ${space.base}.`,
      };
  const shippedLocally =
    space.shipped != null && space.shipped.how !== 'pr' && !unshipped(space);
  const disabled = running || busy || !changed || shippedLocally;
  const start = (c: ShipChoice) => {
    setChoice(c);
    setTitle(shipTitle(space));
    setOpen(true);
  };
  const current = choice ?? primary;
  handle.current = {
    primary: () => !disabled && start(primary),
    alternate: () => !disabled && start(alternate),
  };

  return (
    <div className="space-ship flex items-center">
      <Popover isOpen={open} onOpenChange={setOpen}>
        <Button
          size="sm"
          variant="primary"
          className="rounded-r-none"
          isDisabled={disabled}
          onPress={() => start(primary)}
        >
          {local ? (
            <CodeMerge className="size-3.5" />
          ) : (
            <CodePullRequest className="size-3.5" />
          )}
          {space.shipped?.how === 'pr' ? 'Open PR again' : primary.label}
        </Button>
        <Popover.Content
          placement="bottom end"
          offset={8}
          className="w-[380px]"
        >
          <Popover.Dialog className="flex flex-col gap-3 p-4">
            <Popover.Heading className="text-sm font-semibold">
              {current.label}
            </Popover.Heading>
            <TextField value={title} onChange={setTitle} autoFocus>
              <Label>Title</Label>
              <Input
                className="text-sm"
                placeholder="Left empty, written from the change"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void ship(current.action, title.trim() || null);
                  }
                }}
              />
            </TextField>
            <span className="text-xs text-muted">{current.hint}</span>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onPress={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                isPending={busy}
                onPress={() => void ship(current.action, title.trim() || null)}
              >
                {current.label}
              </Button>
            </div>
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
      <Dropdown>
        <Button
          size="sm"
          variant="primary"
          isIconOnly
          className="rounded-l-none border-l border-separator"
          aria-label="More ways to ship"
          isDisabled={disabled}
        >
          <ChevronDown className="size-3.5" />
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu aria-label="Ship" onAction={() => start(alternate)}>
            <Dropdown.Item id={alternate.action} textValue={alternate.label}>
              {alternate.label}…
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </div>
  );
});

/** "Mirror into `<folder>`" (docs/spaces.md "Mirror into a local folder"):
 *  turns it on, fresh or resuming a paused one. Once it's on, the banner
 *  below the header is where you sync or turn it off — this button just
 *  shows that it's on. */
const MirrorToggle = observer(function MirrorToggle({
  space,
  folder,
}: {
  space: Space;
  folder: string;
}) {
  const [busy, setBusy] = useState(false);
  const mirror = space.mirror;
  const on = mirror != null;
  const name = folder.split('/').filter(Boolean).pop() ?? folder;
  return (
    <Tooltip>
      <ToggleButton
        isIconOnly
        size="sm"
        aria-label="Mirror into the folder"
        className="space-mirror shrink-0"
        isSelected={on}
        isDisabled={busy || on}
        onChange={() => {
          if (on) return;
          setBusy(true);
          void api
            .mirrorSpace(space.id)
            .catch(() => {
              // toasted by api.ts
            })
            .finally(() => setBusy(false));
        }}
      >
        {on ? <FolderOpen className="size-4" /> : <Folder className="size-4" />}
      </ToggleButton>
      <Tooltip.Content>
        {on
          ? mirror?.status === 'paused'
            ? `Mirroring into ${name} is paused`
            : `Mirroring into ${name} — see the banner below`
          : `Mirror into ${name}: write this space's changes into your own checkout so you can run it there`}
      </Tooltip.Content>
    </Tooltip>
  );
});

/** While a space mirrors into a local folder: its state, "Sync now" /
 *  "Resume", and "Mirror off" — refused, with the edited paths named, if
 *  the folder disagrees with what mirroring wrote there, until you
 *  Discard. Edits made in the folder are never synced back into the
 *  space. */
const MirrorBanner = observer(function MirrorBanner({
  space,
  folder,
}: {
  space: Space;
  folder: string;
}) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const mirror = space.mirror;
  if (!mirror) return null;
  const paused = mirror.status === 'paused';

  const off = async (discard: boolean) => {
    setBusy(true);
    try {
      await api.unmirrorSpace({ space: space.id, discard });
      setRefusal(null);
    } catch (e) {
      setRefusal(
        e instanceof CommandFailure ? e.message : 'Mirror off failed.',
      );
    } finally {
      setBusy(false);
    }
  };
  const resumeOrSync = async () => {
    setBusy(true);
    try {
      await (paused ? api.mirrorSpace(space.id) : api.syncMirror(space.id));
    } catch {
      // toasted by api.ts
    } finally {
      setBusy(false);
    }
  };

  return (
    <Alert
      status={refusal ? 'danger' : 'accent'}
      className="m-3 w-auto shrink-0 items-center"
    >
      <Alert.Content>
        <Alert.Description>
          {refusal ??
            (paused
              ? `Mirroring into ${folder} is paused — nothing is written until you resume it.`
              : `Mirroring into ${folder}. Edits made there aren't synced back.`)}
        </Alert.Description>
      </Alert.Content>
      {refusal ? (
        <Button
          size="sm"
          variant="danger"
          isPending={busy}
          onPress={() => void off(true)}
        >
          Discard and turn off
        </Button>
      ) : (
        <>
          <Button
            size="sm"
            variant="secondary"
            isPending={busy}
            onPress={() => void resumeOrSync()}
          >
            {paused ? 'Resume' : 'Sync now'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            isPending={busy}
            onPress={() => void off(false)}
          >
            Mirror off
          </Button>
        </>
      )}
    </Alert>
  );
});

/** The space's chat: its turns, the live one, the composer. The two are
 *  siblings: what you type re-renders the composer, never the turns. */
export const SpaceChat = observer(function SpaceChat({
  space,
  config,
  handle,
}: {
  space: Space;
  config: SpaceConfigView | null;
  /** `C` / `M` on the page. */
  handle: MutableRefObject<ChatHandle | null>;
}) {
  const revise = useRef<(() => void) | null>(null);
  const onRevise = useCallback(() => revise.current?.(), []);
  const log = useRef<VirtualChatControl | null>(null);
  return (
    <>
      <SpaceLog space={space} onRevise={onRevise} control={log} />
      <div className="px-4">
        <div className="mx-auto w-full max-w-[860px]">
          <SpacePaused space={space} />
          <SpaceResuming space={space} />
          <SpaceSetupAssistHint space={space} config={config} />
        </div>
      </div>
      <SpaceComposer space={space} handle={handle} revise={revise} log={log} />
    </>
  );
});

/** The box under the chat, and everything that changes as you type in it. */
const SpaceComposer = observer(function SpaceComposer({
  space,
  handle,
  revise,
  log,
}: {
  space: Space;
  handle: MutableRefObject<ChatHandle | null>;
  /** Revise on a plan: asks here what should change. */
  revise: MutableRefObject<(() => void) | null>;
  /** The chat above: sending goes to the bottom of it. */
  log: RefObject<VirtualChatControl | null>;
}) {
  const store = useRootStore();
  // Kept per space, here and on your other devices (docs/fleet.md
  // "Drafts"): leaving the space and coming back finds it as it was.
  const drafts = store.drafts;
  const text = drafts.text(space.id);
  const setText = (t: string) => drafts.edit(space.id, t);
  const hint = drafts.hint(space.id);
  const files = useAttachments(drafts, space.id);
  const input = useRef<HTMLTextAreaElement>(null);
  const run = space.status === 'running' ? space.run : null;
  // On another device: text, mode and an agent, model or effort from the
  // host's own list go to its host, nothing else (no files), and only
  // between turns — a host never queues a remote send (docs/fleet.md).
  const remote = remoteOf(space);
  const host = remote ? store.fleet.device(remote.host_device) : undefined;
  const hostMax = host?.max_mode;
  // None from a host too old to list them: the chip stays hidden.
  const hostAgents = host?.agents ?? [];
  const policy = store.team.policy;
  const org = store.team.orgName;
  const modes = policedItems(
    hostMax ? MODES.filter((m) => modesUpTo(hostMax).includes(m.id)) : MODES,
    policy ? (m) => modeBlock(org, policy, m) : null,
    org,
  );
  const planHere = actionablePlan(space);
  const [revising, setRevising] = useState(false);
  useEffect(() => {
    if (planHere == null) setRevising(false);
  }, [planHere]);

  // A space owns what it runs with: a pick is written to it at once, so
  // it's still there after you leave the page, and changes nothing else.
  // During a turn a pick waits and goes with the next send instead.
  const own = (settings: Omit<SetSpaceSettingsRequest, 'space'>) => {
    // A remote space's settings are its host's: the mode goes with the send.
    if (!run && space.status !== 'archived' && !remote) {
      void api
        .setSpaceSettings({ space: space.id, ...settings })
        .catch(() => {});
    }
  };
  // Sticky per space: the next turn starts in the space's last mode.
  const [mode, setMode] = useState<SpaceMode>(space.mode);
  useEffect(() => setMode(space.mode), [space.mode]);
  // Open while a turn runs: a queued message keeps the picks it was sent
  // with.
  const locked = space.status === 'archived';
  // `/skill` in the box: your Claude skills and the repo's.
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const isRemote = remote != null;
  useEffect(() => {
    if (isRemote) return;
    let live = true;
    void api
      .spaceSkills(space.id)
      .then((list) => live && setSkills(list))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [space.id, isRemote]);
  // The agent for the next turn, with its model and effort (the chip).
  const [agent, setAgent] = useState<AgentId>(space.agent);
  useEffect(() => setAgent(space.agent), [space.agent]);
  // The effort picked here, until the space holds it, as for the model.
  const [pickedEffort, setPickedEffort] = useState<EffortPick | null>(null);
  useEffect(() => setPickedEffort(null), [space.id]);
  useEffect(() => {
    if (
      pickedEffort?.agent === space.agent &&
      pickedEffort.effort === space.effort
    ) {
      setPickedEffort(null);
    }
  }, [pickedEffort, space.agent, space.effort]);
  // A model picked here is this space's; the space's own otherwise. Done
  // once the space holds it.
  const [picked, setPicked] = useState<ModelPick | null>(null);
  useEffect(() => setPicked(null), [space.id]);
  useEffect(() => {
    if (picked?.agent === space.agent && picked.model === space.model) {
      setPicked(null);
    }
  }, [picked, space.agent, space.model]);
  const pickMode = (m: SpaceMode) => {
    setMode(m);
    own({ mode: m });
  };
  handle.current = {
    focus: () => input.current?.focus(),
    cycleMode: () => {
      if (locked) return;
      // Past what the host (or the org) allows, back to the first mode.
      const next = nextMode(mode);
      pickMode(
        modes.some((m) => m.id === next && !m.disabled)
          ? next
          : allowedOr(modes[0]!.id, modes),
      );
    },
  };
  // A blank space is waiting for you: focus lands in the box the moment it
  // can be typed in (setup done).
  const waitingForYou = !!space.blank && !settingUp(space) && !locked;
  useEffect(() => {
    if (waitingForYou) input.current?.focus();
  }, [waitingForYou]);
  revise.current = () => {
    setMode('plan');
    setRevising(true);
    input.current?.focus();
  };

  const attachTerminal = () =>
    void attachTerminalMention(space.id, files, (text) =>
      store.notify({ kind: 'info', warn: true, title: text }),
    );
  // `@` mentions another space (docs/spaces.md "Mentions"); a space on
  // another device takes none, like files.
  const mentions = useSpaceMentions({
    space: space.id,
    spaces: () => store.models.spaces.all(),
    projectName: (id) => store.models.projects.get(id)?.repo.name,
    text,
    setText,
    onTerminal: remote ? undefined : attachTerminal,
    focus: () => input.current?.focus(),
  });
  // Something that looks like a key in the message: warned about, and held
  // until it's stored as a secret, edited out or sent anyway.
  const secretHits = useMemo(() => findSecrets(text), [text]);
  const [secretOk, setSecretOk] = useState<string | null>(null);
  // The text sent raw, after the second confirmation: this one only.
  const [rawOk, setRawOk] = useState<string | null>(null);
  const holdSecret = secretHits.length > 0 && secretOk !== text;
  const send = (now = false) => {
    const t = text.trim();
    if (holdSecret) return;
    // `/report …`: a problem report about this chat, not a turn.
    const report = reportCommand(t, skills);
    if (report != null) {
      drafts.clear(space.id);
      void reportChat(store, spaceChatKey(space.id), null, report);
      return;
    }
    const mentioned = remote ? [] : mentions.mentions;
    if ((!t && !files.ids.length && !mentioned.length) || files.busy) return;
    if (space.status === 'archived') return;
    if (remote) {
      if (!t || run) return;
      drafts.clear(space.id);
      setRevising(false);
      log.current?.jumpToLatest();
      sendToSpace(
        store,
        space,
        {
          space: space.id,
          text: t,
          // Picks from the host's own list (the chip); it checks them.
          agent: agent === space.agent ? null : agent,
          model: sendModel(space, agent, picked, null),
          effort: sendEffort(agent, pickedEffort),
          mode: mode === space.mode ? null : mode,
          attachments: null,
        },
        { now: false, agent, attachments: [] },
      ).catch(() => setText(t));
      return;
    }
    const attached = files.saved;
    drafts.clear(space.id);
    setRevising(false);
    files.clear();
    mentions.clear();
    log.current?.jumpToLatest();
    sendToSpace(
      store,
      space,
      {
        space: space.id,
        text: t,
        agent: agent === space.agent ? null : agent,
        // A pick reaches the next turn; otherwise the space keeps its model
        // (and "Send now" the running turn's).
        model: now
          ? null
          : sendModel(space, agent, picked, agentModel(store, agent)),
        effort: now ? null : sendEffort(agent, pickedEffort),
        mode: mode === space.mode ? null : mode,
        attachments: attached.length ? attached.map((a) => a.id) : null,
        mentions: mentioned.length ? mentioned.map((m) => m.space) : null,
      },
      {
        now,
        agent,
        attachments: attached,
        mentions: mentioned,
        raw: secretHits.length > 0 && rawOk === text,
      },
    ).catch(() => {
      setText(t);
      attached.forEach(files.addSaved);
      mentions.restore(mentioned);
    });
  };
  const sendNow =
    !remote &&
    canSendNow(space, {
      agent,
      mode,
      // A mention, like a file, can't join a running turn.
      files: files.ids.length + mentions.mentions.length,
    })
      ? () => send(true)
      : undefined;
  // `@terminal ` attaches the space's most recently active terminal's
  // tail (docs/spaces.md §3, §11) the way a dropped file would, instead
  // of becoming literal message text.
  const onComposerChange = (next: string) => {
    const stripped = stripTerminalMention(next);
    if (stripped.found && !remote) {
      setText(stripped.text);
      attachTerminal();
      return;
    }
    setText(next);
  };

  return (
    <div
      className="chat-input px-4 pb-3 pt-1"
      onFocus={(e) => {
        if (e.target instanceof HTMLTextAreaElement)
          drafts.setFocused(space.id);
      }}
      onBlur={(e) => {
        if (
          e.target instanceof HTMLTextAreaElement &&
          drafts.focused === space.id
        )
          drafts.setFocused(null);
      }}
    >
      <div className="mx-auto flex w-full max-w-[860px] flex-col gap-2">
        {space.status === 'failed' && space.error && (
          <span
            className="truncate px-2 text-xs text-danger"
            title={plainError(space.error)}
          >
            {plainError(space.error)}
          </span>
        )}
        <SpaceProgress space={space} />
        <SpaceAgents space={space} log={log} />
        {holdSecret && (
          <SecretWarning
            project={space.project}
            space={space.id}
            remote={!!remote}
            text={text}
            hits={secretHits}
            canStore
            onReplace={setText}
            onSendRedacted={() => setSecretOk(text)}
            onSendRaw={
              remote
                ? undefined
                : () => {
                    setSecretOk(text);
                    setRawOk(text);
                  }
            }
          />
        )}
        {hint && (
          <span className="draft-hint flex items-center gap-1 px-2 text-xs text-muted">
            Newer draft from {hint.deviceName} ·
            <button
              type="button"
              className="text-accent hover:underline"
              onClick={() => drafts.useHint(space.id)}
            >
              Use
            </button>
          </span>
        )}
        {longMessageWarning(space.context, text) && (
          <span
            role="status"
            className="context-warning px-2 text-xs text-warning"
          >
            {LONG_MESSAGE_WARNING}
          </span>
        )}
        <Composer
          inputRef={input}
          value={text}
          onChange={onComposerChange}
          onSubmit={() => send()}
          placeholder={
            space.status === 'archived'
              ? 'Archived'
              : settingUp(space)
                ? 'Setting up…'
                : run
                  ? remote
                    ? `Running on ${remote.host_name}: stop it to say something else`
                    : 'Queue a message for after this turn…'
                  : revising
                    ? 'What should change in the plan?'
                    : 'Ask the agent to change something…'
          }
          disabled={space.status === 'archived' || settingUp(space)}
          running={!!run}
          onStop={() => stopSpace(store, space)}
          onSendNow={sendNow}
          queueWhileRunning={!remote}
          skills={skills}
          attachments={remote ? undefined : files}
          menu={remote ? undefined : mentions.menu}
          strip={remote ? undefined : mentions.chips}
          canSubmitEmpty={!remote && mentions.mentions.length > 0}
          onEmptyBackspace={remote ? undefined : () => void mentions.popLast()}
          chips={
            <>
              <AgentChip
                host={remote ? hostAgents : undefined}
                value={agent}
                onChange={(a) => {
                  setAgent(a);
                  own({ agent: a });
                }}
                isDisabled={locked}
                policed
                modelOf={(a) => spaceOwnModel(space, a, picked)}
                onPickModel={(a, model) => {
                  setPicked({ agent: a, model });
                  own({ agent: a, model });
                }}
                effortOf={(a) => spaceOwnEffort(space, a, pickedEffort)}
                onPickEffort={(a, effort) => {
                  setPickedEffort({ agent: a, effort });
                  own({ agent: a, effort });
                }}
              />
              <ContextMeter context={space.context} />
              <ChipMenu
                ariaLabel="Mode"
                label={MODES.find((m) => m.id === mode)?.label ?? mode}
                items={modes}
                selected={mode}
                onSelect={pickMode}
                isDisabled={locked}
                keep
              />
            </>
          }
        />
      </div>
    </div>
  );
});

/** Scrolls to `id` at once, then again while what's above it mounts and moves
 *  it. Returns how to stop. */
function aimAt(id: string, frames = 30): () => void {
  let frame = 0;
  let left = frames;
  const tick = () => {
    scrollIntoDiff(document.getElementById(id), { block: 'center' });
    left -= 1;
    if (left > 0) frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(frame);
}

const SpaceChanges = observer(function SpaceChanges({
  space,
}: {
  space: Space;
}) {
  const store = useRootStore();
  const review = space.review_pr;
  const summary = review ? store.models.prSummaries.get(review) : undefined;
  const revKey = review && summary ? `${review}@${summary.head_sha}` : null;
  // Bumped by Retry so the page calls `get()` again after `invalidate`.
  const [, setRetries] = useState(0);
  const revision =
    review && summary && revKey
      ? store.revisions.get(revKey, () =>
          api.getRevision({ pr: review, head: summary.head_sha }),
        )
      : null;
  const [focusHunk, setFocusHunk] = useState<HunkId | null>(null);
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const setMode = useMemo(() => () => {}, []);
  // Read when a file's menu opens, so the space's state is current then.
  const fileItems = useMemo(
    () => (file: FileDiff) => revertItems(space, file),
    [space],
  );
  const rev = revision?.status === 'ready' ? revision.data : null;
  // A changed file's chip in the chat, once the diff it aims at is here. A
  // file with no hunks (binary) has nothing to aim at: the pane is open.
  const focus = store.ephemeral.spaceChangesFocus.get(space.id);
  const stopAiming = useRef<(() => void) | null>(null);
  useEffect(() => () => stopAiming.current?.(), []);
  useEffect(() => {
    if (!focus || !rev) return;
    store.ephemeral.spaceChangesOpened(space.id);
    const file = rev.files.find((f) => f.path === focus.path);
    const hunk = file?.hunks[0];
    if (!hunk) return;
    setFocusHunk(hunk.id);
    stopAiming.current?.();
    stopAiming.current = aimAt(`H-${hunk.id}`);
  }, [store, space.id, focus, rev]);
  return (
    <>
      <div className="flex items-center gap-3 border-b border-separator px-5 py-2.5 text-xs text-muted">
        <span className="tabular-nums text-foreground">
          {rev ? diffStat(rev.files) : '…'}
        </span>
        <span>
          vs {space.base} ·{' '}
          {liveTurns(space) ? `after turn ${liveTurns(space)}` : 'no turns yet'}
        </span>
        {space.status === 'running' && (
          <span>· live, follows the agent's edits</span>
        )}
        <span className="ms-auto -my-1">
          <WhitespaceToggle />
        </span>
      </div>
      {!review || !summary || !revision ? (
        <div className="grid flex-1 place-items-center text-muted">
          No changes yet.
        </div>
      ) : revision.status === 'error' ? (
        <RevisionError
          error={revision.error}
          onRetry={() => {
            if (revKey) store.revisions.invalidate(revKey);
            setRetries((n) => n + 1);
          }}
        />
      ) : !rev ? (
        <div className="grid flex-1 place-items-center text-muted">
          <Spinner />
        </div>
      ) : rev.files.length === 0 ? (
        <div className="grid flex-1 place-items-center text-muted">
          No changes yet.
        </div>
      ) : (
        <DiffPane
          pr={review}
          rev={rev}
          mode={WHOLE_DIFF}
          setMode={setMode}
          focusHunk={focusHunk}
          setFocusHunk={setFocusHunk}
          composer={composer}
          setComposer={setComposer}
          nextGroup={false}
          askAi={false}
          fileItems={fileItems}
        />
      )}
    </>
  );
});

/** What Create says when the field can't name a start. */
const START_NEEDS: Record<Exclude<StartKind, 'goal'>, string> = {
  issue: 'Enter an issue as #123 or its URL.',
  branch: 'Enter a branch name.',
  pr: 'Enter a PR as #123 or its URL.',
};

const START_KIND_ITEMS: { id: StartKind; label: string; hint?: string }[] = [
  { id: 'goal', label: 'A new branch', hint: 'from the goal' },
  { id: 'issue', label: 'An existing issue' },
  { id: 'branch', label: 'An existing branch' },
  { id: 'pr', label: 'An existing PR' },
];

/** "Run on" this device, not one of the fleet. */
const HERE = 'here';
/** "Set up Theodore Cloud": the cloud device isn't trusted yet. */
const SETUP_CLOUD = 'setup-cloud';

/** New space: a composer, not a form — say what you want; the project,
 *  agent and base sit as chips around it. ⏎ creates it and sends what you
 *  typed as the first turn; nothing typed, a blank space opens instead,
 *  waiting for its first message. Picking "An existing issue / branch / PR"
 *  adopts it instead: the worktree starts on its tip, and shipping pushes
 *  back to it rather than a fresh `<login>/<slug>`. What the chips pick is
 *  this space's alone; they start from your settings and write none.
 *
 *  "Run on" another computer of the fleet (docs/fleet.md) — one you trust,
 *  online, taking remote spaces: one of its projects, a goal and a mode up
 *  to what it allows; it opens as an ordinary space once started. */
export const NewSpaceModal = observer(function NewSpaceModal() {
  const store = useRootStore();
  const ui = useUi();
  const ready = store.models.projects.where((p) => p.status === 'ready');
  const devices = store.fleet.enabled
    ? startableDevices(store.fleet.devices)
    : [];
  const [runOn, setRunOn] = useState<string>(() =>
    ui.modalTargets[0] === RUN_ELSEWHERE && devices[0]
      ? devices[0].device_id
      : HERE,
  );
  // The device picked, while it can still take one; else this device.
  const target = devices.find((d) => d.device_id === runOn) ?? null;
  // Theodore Cloud, listed but not trusted yet: offered as "Set up".
  const cloudSetup = store.fleet.enabled
    ? cloudToSetUp(store.fleet.devices)
    : null;
  const cloudOffer = target && isCloud(target) ? (target.cloud ?? null) : null;
  const [pickedMachine, setPickedMachine] = useState<FleetMachineSize | null>(
    null,
  );
  // What's shown is what goes: a size the plan allows, else its first.
  const machine =
    cloudOffer &&
    pickedMachine &&
    cloudOffer.machines.some((m) => m.size === pickedMachine && m.allowed)
      ? pickedMachine
      : defaultMachine(cloudOffer);
  // The cloud runs only the agents whose token is stored there.
  const noCloudAgent = !!target && isCloud(target) && !target.agents?.length;
  const [remoteProjectId, setRemoteProjectId] = useState<string | null>(null);
  const remoteProject =
    target?.projects.find((p) => p.id === remoteProjectId) ??
    target?.projects[0] ??
    null;
  const [project, setProject] = useState<string | null>(
    ui.workspace !== ALL && ready.some((p) => p.id === ui.workspace)
      ? ui.workspace
      : (ready[0]?.id ?? null),
  );
  // Kept on this device until it starts a space (never synced).
  const goal = store.drafts.text(NEW_SPACE);
  const setGoal = (t: string) => store.drafts.edit(NEW_SPACE, t);
  const [agent, setAgent] = useState<AgentId | null>(null);
  const [pickedModel, setPickedModel] = useState<ModelPick | null>(null);
  const [pickedEffort, setPickedEffort] = useState<EffortPick | null>(null);
  const [mode, setMode] = useState<SpaceMode>('edit');
  const policy = store.team.policy;
  const org = store.team.orgName;
  const modeItems = policedItems(
    target
      ? MODES.filter((m) => modesUpTo(target.max_mode).includes(m.id))
      : MODES,
    policy ? (m) => modeBlock(org, policy, m) : null,
    org,
  );
  // A mode the org refuses gives way to the first it allows.
  const shownMode = allowedOr(
    target ? capMode(mode, target.max_mode) : mode,
    modeItems,
  );
  const offered = useEnabledAgents();
  const catalog = useAgentModels(offered);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [startKind, setStartKind] = useState<StartKind>('goal');
  const [issueId, setIssueId] = useState<string | null>(null);
  const [startText, setStartText] = useState('');
  // Create was pressed on a start that isn't one yet: say so.
  const [startRefused, setStartRefused] = useState(false);
  const chosen = ready.find((p) => p.id === project);
  const { issues, unsupported: pickerNoIssues } = useProjectIssues(
    startKind === 'issue' ? project : null,
  );
  // Create with a typed `#12` can beat the picker's answer: the host's
  // "no issues here" then comes back from create_space instead.
  const [noIssuesFor, setNoIssuesFor] = useState<string | null>(null);
  const noIssues =
    pickerNoIssues || (project !== null && noIssuesFor === project);
  // A local folder has no host issues to start from.
  const kindItems = START_KIND_ITEMS.filter(
    (i) => i.id !== 'issue' || chosen?.repo.host !== 'local',
  );
  const kindOffered = kindItems.some((i) => i.id === startKind);
  useEffect(() => {
    if (!kindOffered) setStartKind('goal');
  }, [kindOffered]);
  // Switching project, or away from "issue"/"branch"/"PR", drops whatever
  // was picked/typed for the previous one rather than silently reusing it.
  useEffect(() => {
    setIssueId(null);
    setStartText('');
    setStartRefused(false);
  }, [project, startKind]);
  const prNumber = parsePrRef(startText);
  // A picked issue, else a typed `#n` / URL (docs: it resolves directly).
  const issueNumber = issueId ? Number(issueId) : parseIssueRef(startText);
  const startFrom: SpaceStart | null =
    startKind === 'issue' && issueNumber && !noIssues
      ? { kind: 'issue', value: String(issueNumber) }
      : startKind === 'branch' && startText.trim()
        ? { kind: 'branch', value: startText.trim() }
        : startKind === 'pr' && prNumber
          ? { kind: 'pr', value: prNumber }
          : null;
  // A plain goal needs the text; an adopted issue/branch/PR needs that
  // picked/typed instead — the goal becomes an optional extra note.
  const canStart = startKind === 'goal' || startFrom !== null;
  // Text the start can't use still gets a Create, for it to say why.
  const startTyped = startKind !== 'goal' && startText.trim() !== '';
  // The issue field's own note already says why Create can't start.
  const noIssuesShown = startKind === 'issue' && noIssues;
  // `/` in the box: what a space of this project would see.
  useEffect(() => {
    if (!project) return;
    let live = true;
    void api
      .projectSkills(project)
      .then((list) => live && setSkills(list))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [project]);
  const repo = chosen ? `${chosen.repo.owner}/${chosen.repo.name}` : undefined;
  const modelOf = (a: AgentId) =>
    pickedModel?.agent === a ? pickedModel.model : null;
  const effortOf = (a: AgentId) =>
    pickedEffort?.agent === a ? pickedEffort.effort : null;
  // On another device: only what was picked from its list goes; the rest
  // is its own defaults (an older host lists nothing: nothing goes).
  const remotePicks = remoteStartPicks(
    target?.agents ?? [],
    agent,
    modelOf,
    effortOf,
  );
  const startElsewhere = async () => {
    const typed = goal.trim();
    if (!target || !remoteProject || !typed || busy) return;
    setBusy(true);
    try {
      const s = await store.fleet.start(
        {
          device_id: target.device_id,
          project_id: remoteProject.id,
          goal: typed,
          mode: shownMode,
          ...remotePicks,
        },
        cloudOffer ? machine : null,
      );
      store.drafts.clear(NEW_SPACE);
      ui.closeModal();
      // Its mirrored row comes from the host; the page waits for it.
      ui.go({ name: 'space', id: s.space });
    } catch {
      // toasted by api.ts; the dialog stays to try again
    } finally {
      setBusy(false);
    }
  };
  const start = async () => {
    if (target) return startElsewhere();
    if (!project || busy) return;
    if (!canStart) {
      setStartRefused(true);
      return;
    }
    setBusy(true);
    // What's shown is what runs.
    const current = boxAgent(store, agent, offered, repo);
    const shown = current
      ? running(
          store,
          current,
          catalog[current],
          modelOf(current),
          effortOf(current),
        )
      : null;
    const typed = goal.trim();
    // `/report …`: as in a space's box, a report about this chat, not a turn.
    const report = reportCommand(typed, skills);
    try {
      const s = await api.createSpace({
        project,
        goal: report == null ? typed : '',
        name: null,
        branch: null,
        base: null,
        agent: current,
        model: shown?.model?.id ?? null,
        effort: shown?.effort ?? null,
        mode: shownMode,
        start_from: startFrom,
      });
      store.drafts.clear(NEW_SPACE);
      ui.closeModal();
      ui.go({ name: 'space', id: s.id });
      if (report != null) {
        void reportChat(store, spaceChatKey(s.id), null, report);
      }
    } catch (e) {
      // Anything else is toasted by api.ts.
      if (e instanceof CommandFailure && e.code === HOST_UNSUPPORTED)
        setNoIssuesFor(project);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && ui.closeModal()}>
      <Modal.Container placement="top" className="mt-[14vh]">
        <Modal.Dialog
          aria-label="New space"
          className="modal new-space flex w-[680px] max-w-[92vw] flex-col gap-3 p-3"
        >
          <header className="flex items-center gap-1.5 px-1 text-sm">
            {target ? (
              target.projects.length > 1 ? (
                <ChipMenu
                  ariaLabel="Project"
                  label={remoteProject?.name ?? 'Project'}
                  icon={<Folder className="size-3.5" />}
                  items={target.projects.map((p) => ({
                    id: p.id,
                    label: p.name,
                  }))}
                  selected={remoteProject?.id ?? ''}
                  onSelect={setRemoteProjectId}
                />
              ) : (
                <span className="flex items-center gap-1.5 px-2 text-xs">
                  <Folder className="size-3.5 text-muted" />
                  {remoteProject?.name}
                </span>
              )
            ) : ready.length > 1 ? (
              <ChipMenu
                ariaLabel="Project"
                label={chosen ? chosen.repo.name : 'Project'}
                icon={<Folder className="size-3.5" />}
                items={ready.map((p) => ({
                  id: p.id,
                  label: p.repo.name,
                  hint: p.path ?? `${p.repo.owner}/${p.repo.name}`,
                }))}
                selected={project ?? ''}
                onSelect={setProject}
              />
            ) : (
              <span className="flex items-center gap-1.5 px-2 text-xs">
                <Folder className="size-3.5 text-muted" />
                {chosen?.repo.name}
              </span>
            )}
            <ChevronRight className="size-3 text-muted" />
            <span className="font-medium">New space</span>
            <span className="flex-1" />
            <Modal.CloseTrigger aria-label="Close" className="static" />
          </header>
          <Composer
            value={goal}
            onChange={setGoal}
            onSubmit={() => void start()}
            placeholder={
              target || startKind === 'goal'
                ? 'What do you want to work on?'
                : 'Anything else the agent should know? (optional)'
            }
            rows={5}
            quiet
            autoFocus
            disabled={busy || (target ? !remoteProject : !project)}
            // A space elsewhere starts from its goal.
            canSubmitEmpty={!target && (canStart || startTyped)}
            submit={busy ? 'Creating…' : 'Create'}
            skills={target ? [] : skills}
            chips={
              <>
                {(devices.length > 0 || cloudSetup) && (
                  <ChipMenu
                    ariaLabel="Run on"
                    label={
                      target
                        ? isCloud(target)
                          ? CLOUD_NAME
                          : target.name
                        : 'This device'
                    }
                    icon={
                      target && isCloud(target) ? (
                        <Cloud className="size-3.5" />
                      ) : (
                        <Display className="size-3.5" />
                      )
                    }
                    items={[
                      { id: HERE, label: 'This device' },
                      ...devices.map((d) =>
                        isCloud(d)
                          ? {
                              id: d.device_id,
                              label: CLOUD_NAME,
                              hint: 'Run in the cloud',
                            }
                          : {
                              id: d.device_id,
                              label: d.name,
                              hint: `up to ${MODE_LABEL[d.max_mode]}`,
                            },
                      ),
                      ...(cloudSetup
                        ? [
                            {
                              id: SETUP_CLOUD,
                              label: 'Set up Theodore Cloud',
                              hint: 'Trust it in Settings → Devices',
                            },
                          ]
                        : []),
                    ]}
                    selected={target?.device_id ?? HERE}
                    onSelect={(id) => {
                      if (id === SETUP_CLOUD) {
                        ui.closeModal();
                        ui.go({ name: 'settings', page: 'devices' });
                        return;
                      }
                      setRunOn(id);
                      setPickedMachine(null);
                      setRemoteProjectId(null);
                      // Another device lists its own agents and models.
                      setAgent(null);
                      setPickedModel(null);
                      setPickedEffort(null);
                    }}
                  />
                )}
                <AgentChip
                  host={target ? (target.agents ?? []) : undefined}
                  value={agent}
                  onChange={setAgent}
                  repo={repo}
                  policed
                  modelOf={modelOf}
                  onPickModel={(a, model) =>
                    setPickedModel({ agent: a, model })
                  }
                  effortOf={effortOf}
                  onPickEffort={(a, effort) =>
                    setPickedEffort({ agent: a, effort })
                  }
                />
                <ChipMenu
                  ariaLabel="Mode"
                  label={
                    MODES.find((m) => m.id === shownMode)?.label ?? shownMode
                  }
                  items={modeItems}
                  selected={shownMode}
                  onSelect={setMode}
                  keep
                />
                {!target && (
                  <ChipMenu
                    ariaLabel="Start from"
                    label={
                      START_KIND_ITEMS.find((i) => i.id === startKind)?.label
                    }
                    items={kindItems}
                    selected={startKind}
                    onSelect={setStartKind}
                  />
                )}
                {!target && startKind === 'goal' && chosen?.default_branch && (
                  <span className="flex items-center gap-1 px-2 text-xs text-muted">
                    <BranchesRight className="size-3.5" />
                    from {chosen.default_branch}
                  </span>
                )}
              </>
            }
          />
          {cloudOffer && (
            <CloudMachinePicker
              offer={cloudOffer}
              value={machine}
              onChange={setPickedMachine}
            />
          )}
          {noCloudAgent && (
            <span className="cloud-no-agent flex items-center gap-2 px-2 text-xs text-muted">
              No agent is connected to Theodore Cloud.
              <Button
                size="sm"
                variant="ghost"
                className="cloud-connect-agent"
                onPress={() => {
                  ui.closeModal();
                  ui.go({ name: 'settings', page: 'cloud' });
                }}
              >
                Connect an agent
              </Button>
            </span>
          )}
          {!target &&
            startKind === 'issue' &&
            (noIssues ? (
              <span className="px-2 text-xs text-muted">
                This project's host has no issues to start from. Start from a
                branch or a PR instead.
              </span>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5 px-2">
                <TextField
                  value={issueId ? `#${issueId}` : startText}
                  onChange={(v) => {
                    setIssueId(null);
                    setStartText(v);
                  }}
                  aria-label="Issue number or URL"
                  autoFocus
                >
                  <InputGroup className="w-72 rounded-xl">
                    <InputGroup.Input
                      placeholder="#123 or an issue URL"
                      className="w-full text-sm"
                    />
                  </InputGroup>
                </TextField>
                {issues.length > 0 && (
                  <ChipMenu
                    ariaLabel="Open issues"
                    label={
                      issueId
                        ? (issues.find((i) => String(i.number) === issueId)
                            ?.title ?? 'Open issues')
                        : 'Open issues'
                    }
                    items={issues.map((i) => ({
                      id: String(i.number),
                      label: `#${i.number} ${i.title}`,
                    }))}
                    selected={issueId ?? ''}
                    onSelect={(id) => {
                      setIssueId(id);
                      setStartText('');
                    }}
                  />
                )}
              </div>
            ))}
          {!target && (startKind === 'branch' || startKind === 'pr') && (
            <div className="flex items-center gap-1.5 px-2">
              <TextField
                value={startText}
                onChange={setStartText}
                aria-label={
                  startKind === 'branch' ? 'Branch name' : 'PR number or URL'
                }
                autoFocus
              >
                <InputGroup className="w-72 rounded-xl">
                  <InputGroup.Input
                    placeholder={
                      startKind === 'branch'
                        ? 'feature/retry-export'
                        : '#123 or a PR URL'
                    }
                    className="w-full text-sm"
                  />
                </InputGroup>
              </TextField>
            </div>
          )}
          {!target && startRefused && !canStart && !noIssuesShown && (
            <span role="alert" className="px-2 text-xs text-danger">
              {START_NEEDS[startKind]}
            </span>
          )}
          <span className="px-2 text-xs text-muted">
            {target
              ? isCloud(target)
                ? "Runs in Theodore's cloud, in a container of its own."
                : `Runs on ${target.name}, which allows up to ${MODE_LABEL[target.max_mode]}.`
              : startFooter(startKind, chosen?.default_branch ?? undefined)}
            {(target || startKind === 'goal') && (
              <>
                {' '}
                <K>⇧⏎</K> new line.
              </>
            )}
          </span>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
});
