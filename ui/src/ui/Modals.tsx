import { SignInModal } from './AccountCard';
import { useState } from 'react';
import {
  Alert,
  Button,
  Label,
  Radio,
  RadioGroup,
  Table,
  TextArea,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { ReviewEvent } from '../gen/contract';
import { submitReview } from '../actions';
import { useRootStore, useUi } from '../stores/context';
import { AgentTag, Shell } from './bits';
import { Keys, sheetSections } from './commands';
import { AssignMenu, CommandMenu, SnoozeMenu } from './Palette';
import { AddProjectModal } from './Projects';
import { ManageProjectsModal } from './project/ManageProjects';
import { isBuildMode } from './space/mode';
import { NewSpaceModal } from './space/SpacePage';
import { ArchiveSpaceModal } from './space/ArchiveSpaceModal';
import { ReportProblemModal } from './ReportProblem';
import { WhatsCollectedModal } from './WhatsCollected';

const EVENT_OPTS: [ReviewEvent, string, string][] = [
  ['COMMENT', 'Comment', 'no verdict'],
  ['APPROVE', 'Approve', 'ready to merge'],
  ['REQUEST_CHANGES', 'Request changes', 'blocks merge'],
];

const SubmitReviewModal = observer(function SubmitReviewModal() {
  const store = useRootStore();
  const ui = useUi();
  const [event, setEvent] = useState<ReviewEvent>('COMMENT');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  if (ui.route.name !== 'review') return null;
  const pr = ui.route.pr;
  const summary = store.models.prSummaries.get(pr);
  const local = summary?.pr.repo.host === 'local';
  // Your own PR takes no verdict from you on the host: Comment only.
  const viewer = store.ephemeral.viewer?.login;
  const mine = !!viewer && viewer === summary?.author?.login;
  const events = mine
    ? EVENT_OPTS.filter(([v]) => v === 'COMMENT')
    : EVENT_OPTS;
  const drafts = store.models.drafts.byPr(pr);
  const reads = new Set(store.models.hunkReads.byPr(pr).map((r) => r.hunk));
  // This PR's groups only — `groups.all()` spans every open PR.
  const unread = store.models
    .groupsOf(pr)
    .filter((g) => g.kind !== 'hidden')
    .flatMap((g) => g.hunks)
    .filter((h) => !reads.has(h)).length;
  return (
    <Shell
      title={`Review · ${prLabel(store.models.prSummaries.get(pr), pr)}`}
      size="lg"
      onClose={() => ui.closeModal()}
    >
      {unread > 0 && (
        <div className="text-xs text-warning">Unread hunks: {unread}</div>
      )}
      <TextArea
        rows={3}
        fullWidth
        aria-label="Overall comment"
        placeholder="Overall comment (optional)"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      {local ? (
        <Alert status="accent">
          <Alert.Content>
            <Alert.Title>Local review — comments stay in Theodore.</Alert.Title>
            <Alert.Description>
              No host to send a verdict to; pending comments below are kept
              here.
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : (
        <RadioGroup
          value={event}
          onChange={(v) => setEvent(v as ReviewEvent)}
          orientation="horizontal"
          aria-label="Verdict"
        >
          {events.map(([v, t, d]) => (
            <Radio
              key={v}
              value={v}
              className={`event flex-1 rounded-2xl border p-2.5 ${event === v ? 'border-accent bg-accent-soft' : 'border-separator'}`}
            >
              <Radio.Content>
                <Radio.Control>
                  <Radio.Indicator />
                </Radio.Control>
                <div>
                  <b>{t}</b>
                  <div className="text-xs text-muted">{d}</div>
                </div>
              </Radio.Content>
            </Radio>
          ))}
        </RadioGroup>
      )}
      {drafts.length === 0 ? (
        <span className="text-xs text-muted">
          No pending comments: only the verdict will be sent.
        </span>
      ) : (
        <>
          <Label className="text-sm font-medium">
            Pending comments ({drafts.length})
          </Label>
          <Table variant="secondary">
            <Table.ScrollContainer>
              <Table.Content aria-label="Pending comments">
                <Table.Header>
                  <Table.Column isRowHeader>where</Table.Column>
                  <Table.Column>who</Table.Column>
                  <Table.Column>text</Table.Column>
                </Table.Header>
                <Table.Body>
                  {drafts.map((d) => (
                    <Table.Row key={d.id} id={d.id}>
                      <Table.Cell className="max-w-[200px] font-mono text-xs">
                        <span
                          className="block truncate"
                          title={`${d.anchor.path}:${d.anchor.line}`}
                        >
                          {d.anchor.path}:{d.anchor.line}
                        </span>
                      </Table.Cell>
                      <Table.Cell className="shrink-0">
                        {d.source.kind === 'agent' ? (
                          <AgentTag id={d.source.agent} />
                        ) : (
                          <span className="text-xs text-muted">you</span>
                        )}
                      </Table.Cell>
                      <Table.Cell className="max-w-[320px] text-xs">
                        <span className="line-clamp-2">
                          {d.body.slice(0, 110)}
                        </span>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table>
        </>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="tertiary" onPress={() => ui.closeModal()}>
          Cancel
        </Button>
        <Button
          variant={!local && event === 'REQUEST_CHANGES' ? 'danger' : 'primary'}
          isDisabled={sending}
          onPress={() => {
            setSending(true);
            // Close only once the host accepted it: on a failure the modal
            // stays open (the toast comes from api.ts) so the overall
            // comment and verdict aren't lost.
            void submitReview(store, pr, local ? 'COMMENT' : event, body.trim())
              .then(() => {
                ui.closeModal();
                ui.goBack();
              })
              .catch(() => {
                setSending(false);
              });
          }}
        >
          {sending ? 'Sending…' : local ? 'Done' : 'Submit'}
        </Button>
      </div>
    </Shell>
  );
});

/** The keyboard shortcuts sheet (⌘/, ?, Help → Keyboard Shortcuts): every
 *  command of the table the hints bars read (`commands.tsx`). */
function HelpModalInner() {
  const ui = useUi();
  const store = useRootStore();
  const sections = sheetSections(isBuildMode(store));
  return (
    <Shell title="Keyboard shortcuts" onClose={() => ui.closeModal()}>
      <Table variant="secondary">
        <Table.ScrollContainer>
          <Table.Content aria-label="Keyboard shortcuts">
            <Table.Header>
              <Table.Column isRowHeader>shortcut</Table.Column>
              <Table.Column>action</Table.Column>
            </Table.Header>
            <Table.Body>
              {sections.flatMap((s) => [
                <Table.Row key={s.title} id={s.title}>
                  <Table.Cell>
                    <b className="text-sm font-medium">{s.title}</b>
                  </Table.Cell>
                  <Table.Cell>{''}</Table.Cell>
                </Table.Row>,
                ...s.commands.map((c) => (
                  <Table.Row key={c.id} id={c.id} data-command={c.id}>
                    <Table.Cell>
                      <Keys keys={c.keys} />
                    </Table.Cell>
                    <Table.Cell>{c.does}</Table.Cell>
                  </Table.Row>
                )),
              ])}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
    </Shell>
  );
}

/** "migratro #77" for a host PR, the branch for a branch review. */
function prLabel(
  p:
    | {
        pr: { repo: { name: string }; number: number };
        url: string;
        head_ref: string;
      }
    | undefined,
  id: string,
): string {
  if (!p) return id;
  return p.url ? `${p.pr.repo.name} #${p.pr.number}` : p.head_ref;
}

export const Modals = observer(function Modals() {
  const ui = useUi();
  const store = useRootStore();
  switch (ui.modal) {
    case 'cmdk':
      return <CommandMenu />;
    case 'snooze':
      return <SnoozeMenu />;
    case 'assign':
      return <AssignMenu />;
    case 'submit':
      return <SubmitReviewModal />;
    case 'help':
      return <HelpModal />;
    case 'add-project':
      return <AddProjectModal />;
    case 'manage-projects':
      return <ManageProjectsModal />;
    case 'new-space':
      return isBuildMode(store) ? <NewSpaceModal /> : null;
    case 'archive-space':
      return <ArchiveSpaceModal />;
    case 'sign-in':
      return <SignInModal />;
    case 'report-problem':
      return <ReportProblemModal />;
    case 'whats-collected':
      return <WhatsCollectedModal />;
    default:
      return null;
  }
});

/** Onboarding and the sign-in screen: only the modals that work before
 *  the app opens (Help → Report a Problem…, "What's collected"). */
export const GateModals = observer(function GateModals() {
  const ui = useUi();
  switch (ui.modal) {
    case 'report-problem':
      return <ReportProblemModal />;
    case 'whats-collected':
      return <WhatsCollectedModal />;
    default:
      return null;
  }
});

const HelpModal = observer(HelpModalInner);
