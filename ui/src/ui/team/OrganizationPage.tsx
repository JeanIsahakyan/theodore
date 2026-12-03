/**
 * Settings → Organization (docs/team.md): the team org's members, shared
 * repos, skills, config, policies and audit log. A personal org, or an org
 * without the Team plan, gets only "Create a team" and the upgrade link.
 * A member (not an owner or admin) sees every tab read-only.
 */
import { useEffect, useState } from 'react';
import { ArrowUpRightFromSquare, Persons } from '@gravity-ui/icons';
import {
  Button,
  Card,
  Input,
  Label,
  Tabs,
  TextField,
  Typography,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { TeamMembers } from '../../gen/contract';
import { api } from '../../core/api';
import { openExternal } from '../../core/openExternal';
import { useRootStore } from '../../stores/context';
import { Btn } from '../bits';
import { AuditTab } from './AuditTab';
import { MembersTab } from './MembersTab';
import { ConfigTab, ReposTab, SkillsTab } from './OrgTabs';
import { PoliciesTab } from './PoliciesTab';
import { canEdit, headerText, isPlanRequired, teamErrorText } from './team';

type Tab = 'members' | 'repos' | 'skills' | 'config' | 'policies' | 'audit';

const TABS: { id: Tab; title: string }[] = [
  { id: 'members', title: 'Members' },
  { id: 'repos', title: 'Repos' },
  { id: 'skills', title: 'Skills' },
  { id: 'config', title: 'Config' },
  { id: 'policies', title: 'Policies' },
  { id: 'audit', title: 'Audit' },
];

export const OrganizationPage = observer(function OrganizationPage() {
  const store = useRootStore();
  const team = store.team;
  const view = team.view;
  const [tab, setTab] = useState<Tab>('members');
  const [members, setMembers] = useState<TeamMembers | null>(null);
  const [planRequired, setPlanRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Opening the page asks the cloud again.
  useEffect(() => {
    void team.refresh();
  }, [team]);

  const isTeam = team.isTeam;
  const orgId = view?.org_id ?? null;
  const loadMembers = () =>
    api
      .teamMembers()
      .then((m) => {
        setMembers(m);
        setError(null);
      })
      .catch((e) => {
        if (isPlanRequired(e)) {
          setPlanRequired(true);
          void team.load();
        } else setError(teamErrorText(e));
      });
  useEffect(() => {
    setMembers(null);
    setPlanRequired(false);
    if (isTeam) void loadMembers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTeam, orgId]);

  if (!view || view.status === 'off') return null;
  if (view.status === 'personal' || planRequired) {
    return <CreateTeam upgradeUrl={view.upgrade_url} />;
  }
  const state = team.state;
  const editable = canEdit(state?.role);
  return (
    <>
      <Card
        variant="secondary"
        className="flex-row items-center gap-3 px-4 py-3"
      >
        <Persons className="size-4 text-muted" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="org-header text-sm font-medium">
            {headerText(view.org_name, members?.seats)}
          </span>
          <span className="text-xs text-muted">
            {state
              ? `You are ${state.role === 'admin' ? 'an' : 'a'} ${state.role}${editable ? '' : ': read-only'}`
              : 'Loading the team…'}
            {view.stale ? ' · offline, showing the last synced state' : ''}
          </span>
        </div>
      </Card>
      {error && <span className="text-xs text-danger">{error}</span>}
      <Tabs
        selectedKey={tab}
        onSelectionChange={(k) => setTab(k as Tab)}
        className="org-tabs"
      >
        <Tabs.ListContainer>
          <Tabs.List aria-label="Organization sections">
            {TABS.map((t) => (
              <Tabs.Tab key={t.id} id={t.id}>
                {t.title}
                <Tabs.Indicator />
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>
      {!state ? null : tab === 'members' ? (
        <MembersTab
          members={members}
          me={view.me}
          orgName={team.orgName}
          editable={editable}
          reload={loadMembers}
        />
      ) : tab === 'repos' ? (
        <ReposTab state={state} editable={editable} />
      ) : tab === 'skills' ? (
        <SkillsTab state={state} editable={editable} />
      ) : tab === 'config' ? (
        <ConfigTab state={state} editable={editable} />
      ) : tab === 'policies' ? (
        <PoliciesTab
          state={state}
          members={members?.members ?? []}
          editable={editable}
        />
      ) : (
        <AuditTab members={members?.members ?? []} />
      )}
    </>
  );
});

/** A personal org, or no Team plan: name a team, or buy the plan. */
const CreateTeam = observer(function CreateTeam({
  upgradeUrl,
}: {
  upgradeUrl: string | null;
}) {
  const store = useRootStore();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsPlan, setNeedsPlan] = useState(false);
  const create = () => {
    setBusy(true);
    setError(null);
    void api
      .teamCreate({ name: name.trim() })
      .then((v) => store.team.setView(v))
      .catch((e) => {
        if (isPlanRequired(e)) {
          setNeedsPlan(true);
          // The refusal holds the upgrade link: read it again.
          void store.team.load();
        } else setError(teamErrorText(e));
      })
      .finally(() => setBusy(false));
  };
  return (
    <section className="flex flex-col gap-2">
      <Typography.Heading level={6}>Create a team</Typography.Heading>
      <Card variant="secondary" className="gap-0 p-0">
        <div className="flex flex-col gap-1 px-4 py-3">
          <span className="text-sm text-muted">
            A team shares repos, skills, a config and policies, and assigns
            reviews. Creating one switches your account to it.
          </span>
        </div>
        <div className="flex items-center gap-2 border-t border-separator px-4 py-3">
          <TextField value={name} onChange={setName} className="flex-1">
            <Label className="sr-only">Team name</Label>
            <Input placeholder="Acme" />
          </TextField>
          <Btn
            tone="primary"
            className="team-create"
            isDisabled={!name.trim()}
            isPending={busy}
            onPress={create}
          >
            Create a team
          </Btn>
        </div>
      </Card>
      {needsPlan && (
        <span className="text-xs text-muted">Teams need the Team plan.</span>
      )}
      {upgradeUrl && (
        <Button
          variant="ghost"
          size="sm"
          className="team-upgrade self-start gap-1.5"
          onPress={() => openExternal(upgradeUrl)}
        >
          <ArrowUpRightFromSquare className="size-3.5" />
          Upgrade to Team
        </Button>
      )}
      {error && <span className="text-xs text-danger">{error}</span>}
    </section>
  );
});
