import { listenMenu } from '../core/menu';
import { looksLikePrUrl } from '../core/prUrl';
import { openPr } from '../actions';
import { NewTab } from './NewTab';
import { useEffect } from 'react';
import { Surface } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import { useRootStore, useUi } from '../stores/context';
import { ask, referenceLine } from '../actions';
import { selectionAnchor } from './diffSelection';
import { ColorPreviewHost } from './ColorPreview';
import { ContextMenuHost, useContextMenu } from './ContextMenu';
import { Inbox } from './List';
import { GateModals, Modals } from './Modals';
import { useGlobalKeys } from './Palette';
import { Branches } from './Branches';
import { PullRequests } from './PullRequests';
import { Review } from './Review';
import { Sidebar } from './Sidebar';
import { SettingsNav, SettingsPage } from './Settings';
import {
  ProjectSettingsNav,
  ProjectSettingsPage,
} from './project/ProjectSettings';
import { SkillsPage } from './Skills';
import { TabBar } from './TabBar';
import { Tasks } from './Tasks';
import { Onboarding } from './Onboarding';
import { SignInGate } from './AccountCard';
import { Island } from './shell/Island';
import { SharingPrompt } from './SharingPrompt';
import { appView } from '../core/accountGate';
import { StatusBanners, statusKind } from './shell/StatusBanners';
import { isBuildMode } from './space/mode';
import { isHostOn } from './settings/labs';
import { SpacePage } from './space/SpacePage';
import { FleetNotices } from './fleet/FleetNotices';
import { useWelcome, Welcome } from './Welcome';

/** Fallback for any surface with no menu of its own: inputs get Cut/Copy/
 *  Paste/Select all, a text selection gets Copy + "Ask agent about
 *  selection", everything else gets nothing (no custom items to show). */
function useRootContextMenu() {
  const store = useRootStore();
  const ui = useUi();
  // ⌘V with a PR link outside a text field opens it.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest('input,textarea,[contenteditable=true]')) return;
      if (store.ephemeral.accountGate !== 'open') return;
      const text = e.clipboardData?.getData('text') ?? '';
      if (!looksLikePrUrl(text, (h) => isHostOn(store, h))) return;
      e.preventDefault();
      void openPr(store, text.trim());
    };
    window.addEventListener('paste', onPaste);
    // ⌘T and the rest of the ⌘ shortcuts come from the native menu.
    const offMenu = listenMenu(store);
    return () => {
      window.removeEventListener('paste', onPaste);
      offMenu();
    };
  }, [store, ui]);

  return useContextMenu(() => {
    const el = document.activeElement as HTMLElement | null;
    const isField =
      !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
    if (isField) {
      const input = el as HTMLInputElement | HTMLTextAreaElement;
      return [
        {
          id: 'cut',
          label: 'Cut',
          onAction: () => document.execCommand('cut'),
        },
        {
          id: 'copy',
          label: 'Copy',
          onAction: () => document.execCommand('copy'),
        },
        {
          id: 'paste',
          label: 'Paste',
          onAction: () => document.execCommand('paste'),
        },
        {
          id: 'select-all',
          label: 'Select all',
          onAction: () => input.select(),
        },
      ];
    }
    const text = document.getSelection()?.toString();
    if (text) {
      return [
        {
          id: 'copy',
          label: 'Copy',
          onAction: () => void navigator.clipboard.writeText(text),
        },
        {
          id: 'ask-agent',
          label: 'Ask agent about selection',
          isDisabled: ui.route.name !== 'review',
          onAction: () => {
            if (ui.route.name !== 'review') return;
            const pr = ui.route.pr;
            // Lines of the diff: they go to the AI panel's composer as the
            // lines asked about, for you to type the question (issue #309).
            const head = store.models.prSummaries.get(pr)?.head_sha;
            const anchor = head
              ? selectionAnchor(document.getSelection(), head)
              : null;
            if (anchor) return referenceLine(store, pr, anchor);
            // Any other text: asked about as a quote, not sent as if it
            // were the question itself.
            const quote = text
              .trim()
              .split('\n')
              .map((l) => `> ${l}`)
              .join('\n');
            void ask(store, {
              pr,
              question: `Explain this part of the PR:\n\n${quote}`,
              about: null,
              group: null,
              agent: null,
            }).catch(() => {
              // toasted by api.ts
            });
          },
        },
      ];
    }
    return [];
  });
}

export const App = observer(function App() {
  const ui = useUi();
  const store = useRootStore();
  const buildMode = isBuildMode(store);
  useGlobalKeys();
  const onContextMenu = useRootContextMenu();
  // Onboarding just finished: the logo, then *whoosh* into the app.
  const welcome = useWelcome(ui.onboarded);

  // Signed out where sign-in is required: the sign-in and nothing else
  // (plan §6.12). Onboarding's first step is that sign-in.
  const view = appView(ui.onboarded, store.ephemeral.accountGate);
  if (view === 'loading') {
    return <div className="h-full bg-background" />;
  }
  if (view === 'onboarding' || view === 'sign-in') {
    return (
      <>
        {view === 'onboarding' ? <Onboarding /> : <SignInGate />}
        <GateModals />
        <Island />
      </>
    );
  }

  const r = ui.route;
  return (
    <div
      className={`flex h-full flex-col bg-background text-sm text-foreground ${welcome ? 'app-enter' : ''}`}
      onContextMenu={onContextMenu}
    >
      <div className="flex min-h-0 flex-1">
        {/* Settings (and a project's settings) always show their own
            sections: with the sidebar collapsed there'd be no way between
            its pages. */}
        {r.name === 'settings' ? (
          <SettingsNav page={r.page} />
        ) : r.name === 'project-settings' ? (
          <ProjectSettingsNav project={r.project} section={r.section} />
        ) : (
          ui.sidebar && <Sidebar />
        )}
        <Surface className="relative flex min-w-0 flex-1 flex-col rounded-none">
          {/* Settings shows its own nav in the sidebar's place. */}
          <TabBar
            showOpen={
              !ui.sidebar &&
              r.name !== 'settings' &&
              r.name !== 'project-settings'
            }
          />
          <div className="flex min-h-0 flex-1">
            {r.name === 'inbox' ? (
              <Inbox />
            ) : r.name === 'prs' ? (
              <PullRequests />
            ) : r.name === 'branches' ? (
              <Branches key={ui.workspace} />
            ) : r.name === 'tasks' ? (
              <Tasks />
            ) : r.name === 'skills' ? (
              <SkillsPage />
            ) : r.name === 'settings' ? (
              <SettingsPage page={r.page} />
            ) : r.name === 'project-settings' ? (
              <ProjectSettingsPage project={r.project} section={r.section} />
            ) : r.name === 'new' ? (
              <NewTab key={r.id} route={r} />
            ) : r.name === 'space' ? (
              // A tab left over from when build mode was on shows nothing.
              buildMode ? (
                <SpacePage key={r.id} id={r.id} />
              ) : null
            ) : (
              <Review key={r.pr} pr={r.pr} />
            )}
          </div>
          {/* What is broken gets a strip of its own under the page, so it
              never sits over the page's content or its footer. */}
          {statusKind(
            store.sync.status,
            store.ephemeral.hostStatus,
            Date.now(),
          ) !== null && (
            <div
              data-island-avoid
              className="status-strip flex shrink-0 justify-center border-t border-separator px-4 py-1.5"
            >
              <StatusBanners />
            </div>
          )}
          <FleetNotices />
        </Surface>
      </div>
      <Modals />
      <SharingPrompt />
      <ContextMenuHost />
      <ColorPreviewHost />
      {/* Every notice, the update included: one pill, bottom centre. */}
      <Island />
      {welcome && <Welcome />}
    </div>
  );
});
