/** "Assign reviewer" in the PR header (docs/team.md): a member, or
 *  Theodore's AI review run on a member's computer, for a PR of a repo the
 *  team shares. Shows who has it now. */
import { useState } from 'react';
import { Check, PersonPlus } from '@gravity-ui/icons';
import { Button, Dropdown, Header, Separator } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { PrId, TeamAssignee } from '../../gen/contract';
import { api } from '../../core/api';
import { useRootStore } from '../../stores/context';
import { Spinner } from '../bits';
import { assignmentChip, assignmentOf, isTeamRepo, memberName } from './team';
import { useTeamMembers } from './useTeamMembers';

/** The menu's keys: `user:<id>`, `agent:<runner id>`, `none`. */
export function assigneeOfKey(key: string): TeamAssignee | null {
  if (key.startsWith('user:')) return { kind: 'user', user_id: key.slice(5) };
  if (key.startsWith('agent:')) {
    return { kind: 'agent', runner_user_id: key.slice(6) };
  }
  return null;
}

export const AssignReviewer = observer(function AssignReviewer({
  pr,
  compact = false,
}: {
  pr: PrId;
  compact?: boolean;
}) {
  const store = useRootStore();
  const team = store.team;
  const state = team.state;
  const [open, setOpen] = useState(false);
  const me = team.view?.me ?? null;
  const members = useTeamMembers(team.view?.org_id ?? null, open);
  if (!state || !isTeamRepo(state, pr)) return null;
  const current = assignmentOf(state, pr);
  const chip = assignmentChip(current, me, members);
  const assigned = current?.state === 'open' ? current.assignee : null;
  const runner = assigned?.kind === 'agent' ? assigned.runner_user_id : me;
  // Your own computer first: the default runner.
  const runners = [...(members ?? [])].sort(
    (a, b) => Number(b.user_id === me) - Number(a.user_id === me),
  );
  const assign = (assignee: TeamAssignee | null) =>
    void api
      .teamAssign({ pr, assignee })
      .then((v) => team.setView(v))
      .catch(() => {
        // toasted by api.ts
      });
  return (
    <Dropdown isOpen={open} onOpenChange={setOpen}>
      <Button
        size="sm"
        variant="tertiary"
        className="assign-reviewer shrink-0 gap-1.5"
        isIconOnly={compact}
        aria-label="Assign reviewer"
      >
        <PersonPlus className="size-4" />
        {!compact && (chip ?? 'Assign reviewer')}
      </Button>
      <Dropdown.Popover placement="bottom end" className="min-w-56">
        {members === null ? (
          <div className="flex items-center gap-2 px-4 py-3 text-sm text-muted">
            <Spinner /> Loading…
          </div>
        ) : (
          <Dropdown.Menu
            aria-label="Assign reviewer"
            onAction={(k) => assign(assigneeOfKey(String(k)))}
          >
            <Dropdown.Section id="members">
              <Header className="px-2 pt-1.5 text-xs text-muted">
                Members
              </Header>
              {members.map((m) => (
                <Dropdown.Item
                  key={m.user_id}
                  id={`user:${m.user_id}`}
                  textValue={memberName(members, m.user_id)}
                  className="gap-2"
                >
                  <span className="flex-1 truncate">
                    {m.user_id === me ? 'You' : memberName(members, m.user_id)}
                  </span>
                  {assigned?.kind === 'user' &&
                    assigned.user_id === m.user_id && (
                      <Check className="size-3.5 shrink-0" />
                    )}
                </Dropdown.Item>
              ))}
            </Dropdown.Section>
            <Dropdown.Section id="agent">
              <Header className="px-2 pt-1.5 text-xs text-muted">
                Agent review, run on
              </Header>
              {runners.map((m) => (
                <Dropdown.Item
                  key={`agent:${m.user_id}`}
                  id={`agent:${m.user_id}`}
                  textValue={`Agent review on ${memberName(members, m.user_id)}`}
                  className="gap-2"
                >
                  <span className="flex-1 truncate">
                    {m.user_id === me
                      ? 'My computer'
                      : `${memberName(members, m.user_id)}’s computer`}
                  </span>
                  {assigned?.kind === 'agent' && runner === m.user_id && (
                    <Check className="size-3.5 shrink-0" />
                  )}
                </Dropdown.Item>
              ))}
            </Dropdown.Section>
            {current ? <Separator className="my-1" /> : null}
            {current ? (
              <Dropdown.Item id="none" textValue="Unassign">
                Unassign
              </Dropdown.Item>
            ) : null}
          </Dropdown.Menu>
        )}
      </Dropdown.Popover>
    </Dropdown>
  );
});
