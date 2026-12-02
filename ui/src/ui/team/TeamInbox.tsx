/** Inbox → Team (docs/team.md): the open PRs of the repos the team shares,
 *  read with this member's own host token, by repo, each with who reviews
 *  it. Shown only in a team org with repos. */
import { useEffect, useState } from 'react';
import { ArrowRotateLeft, ChevronDown, ChevronRight } from '@gravity-ui/icons';
import { Button, Chip } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { PrId, PrSummary, TeamRepoPrs } from '../../gen/contract';
import { openPr } from '../../actions';
import { api } from '../../core/api';
import { useRootStore, useUi } from '../../stores/context';
import { Avatar } from '../bits';
import { ago } from '../List';
import { PrStatusIcon } from '../StatusIcon';
import {
  assignmentChip,
  assignmentOf,
  groupTeamInbox,
  prKey,
  teamErrorText,
} from './team';
import { useTeamMembers } from './useTeamMembers';

export const TeamInbox = observer(function TeamInbox() {
  const store = useRootStore();
  const team = store.team;
  const state = team.state;
  const repos = state?.repos ?? [];
  const reposKey = repos.join(',');
  const [data, setData] = useState<TeamRepoPrs[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(true);
  const assigned = (state?.assignments ?? []).some(
    (a) => a.assignee.kind === 'user' && a.assignee.user_id !== team.view?.me,
  );
  const members = useTeamMembers(team.view?.org_id ?? null, assigned);

  const load = () => {
    setLoading(true);
    void api
      .teamInbox()
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(teamErrorText(e)))
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    if (reposKey) load();
  }, [reposKey]);

  if (!team.isTeam || !repos.length) return null;
  const groups = groupTeamInbox(data ?? [], repos);
  const count = groups.reduce((n, g) => n + g.prs.length, 0);
  return (
    <section className="team-inbox flex max-h-[45%] shrink-0 flex-col overflow-auto border-t border-separator">
      <div className="ghead sticky top-0 z-[1] flex h-10 select-none items-center gap-2 border-b border-separator bg-surface/95 pl-[18px] pr-6 text-sm backdrop-blur">
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={open ? 'collapse' : 'expand'}
          className="size-6 min-w-6 text-muted"
          onPress={() => setOpen(!open)}
        >
          {open ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <ChevronRight className="size-3.5" />
          )}
        </Button>
        <span className="font-medium">Team</span>
        <span className="tabular-nums text-muted">{count}</span>
        <span className="flex-1" />
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label="Refresh team PRs"
          className="size-6 min-w-6 text-muted"
          isPending={loading}
          onPress={load}
        >
          <ArrowRotateLeft className="size-3.5" />
        </Button>
      </div>
      {open && error && (
        <span className="px-6 py-2 text-xs text-danger">{error}</span>
      )}
      {open &&
        groups.map((g) => (
          <div key={g.repo} className="flex flex-col">
            <div className="flex h-8 items-center gap-2 border-b border-separator px-6 text-xs text-muted">
              <span className="font-mono">{g.title}</span>
              {g.note ? (
                <span className="text-warning">{g.note}</span>
              ) : (
                <span className="tabular-nums">{g.prs.length}</span>
              )}
            </div>
            {g.prs.map((p) => (
              <TeamPrRow
                key={prKey(p)}
                pr={p}
                chip={assignmentChip(
                  assignmentOf(state, prKey(p)),
                  team.view?.me ?? null,
                  members,
                )}
              />
            ))}
          </div>
        ))}
    </section>
  );
});

const TeamPrRow = observer(function TeamPrRow({
  pr,
  chip,
}: {
  pr: PrSummary;
  chip: string | null;
}) {
  const store = useRootStore();
  const ui = useUi();
  const id = prKey(pr) as PrId;
  // In the pool already: opened as an inbox row is; else by its link.
  const open = () => {
    if (store.models.prSummaries.get(id)) ui.go({ name: 'review', pr: id });
    else void openPr(store, pr.url);
  };
  return (
    <button
      type="button"
      className="team-pr grid h-11 w-full items-center gap-3 border-b border-separator px-6 text-left text-sm hover:bg-default"
      style={{ gridTemplateColumns: 'auto auto minmax(0,1fr) auto auto auto' }}
      onClick={open}
    >
      <PrStatusIcon summary={pr} />
      <span className="text-xs tabular-nums text-muted">#{pr.pr.number}</span>
      <span className="min-w-0 truncate font-medium" title={pr.title}>
        {pr.title}
      </span>
      {chip ? (
        <Chip
          size="sm"
          variant="soft"
          color={
            chip === 'Done' ? 'success' : chip === 'You' ? 'accent' : 'default'
          }
        >
          {chip}
        </Chip>
      ) : (
        <span />
      )}
      <Avatar person={pr.author} size={22} />
      <span className="text-right text-xs text-muted">
        {ago(pr.updated_at)}
      </span>
    </button>
  );
});
