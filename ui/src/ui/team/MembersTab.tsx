/** Settings → Organization → Members: roles, invites, Leave. */
import { useState } from 'react';
import { ArrowRightFromSquare, PersonPlus } from '@gravity-ui/icons';
import {
  Button,
  Card,
  Input,
  Label,
  ListBox,
  Select,
  TextField,
  Typography,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { TeamMembers, TeamRole } from '../../gen/contract';
import { api } from '../../core/api';
import { useRootStore } from '../../stores/context';
import { Btn, Spinner } from '../bits';
import { ROLES, ROLE_LABEL, teamErrorText } from './team';

export function RoleSelect({
  label,
  value,
  onChange,
  isDisabled,
}: {
  label: string;
  value: TeamRole;
  onChange: (r: TeamRole) => void;
  isDisabled?: boolean;
}) {
  return (
    <Select
      aria-label={label}
      value={value}
      isDisabled={isDisabled}
      onChange={(v) => v != null && onChange(String(v) as TeamRole)}
      className="w-32"
    >
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox selectionMode="single">
          {ROLES.map((r) => (
            <ListBox.Item key={r} id={r} textValue={ROLE_LABEL[r]}>
              {ROLE_LABEL[r]}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export const MembersTab = observer(function MembersTab({
  members,
  me,
  orgName,
  editable,
  reload,
}: {
  members: TeamMembers | null;
  me: string | null;
  orgName: string;
  editable: boolean;
  reload: () => Promise<void>;
}) {
  const store = useRootStore();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<TeamRole>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  const run = (job: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void job()
      .then(() => reload())
      .catch((e) => setError(teamErrorText(e)))
      .finally(() => setBusy(false));
  };
  const invite = () =>
    run(async () => {
      await api.teamInvite({ email: email.trim(), role });
      setEmail('');
    });
  const leave = () => {
    setBusy(true);
    void api
      .teamLeave()
      .then((v) => store.team.setView(v))
      .catch((e) => setError(teamErrorText(e)))
      .finally(() => {
        setBusy(false);
        setLeaving(false);
      });
  };

  if (!members) return <Spinner />;
  const list = members.members ?? [];
  const invites = members.invites ?? [];
  return (
    <>
      <section className="flex flex-col gap-2">
        <Typography.Heading level={6}>Members</Typography.Heading>
        <Card variant="secondary" className="org-members gap-0 p-0">
          {list.map((m) => (
            <div
              key={m.user_id}
              className="flex items-center gap-3 border-b border-separator px-4 py-2.5 last:border-b-0"
            >
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium">
                  {m.name || m.email || m.user_id}
                  {m.user_id === me && (
                    <span className="text-muted"> · you</span>
                  )}
                </span>
                {m.name && m.email && (
                  <span className="truncate text-xs text-muted">{m.email}</span>
                )}
              </div>
              {editable ? (
                <RoleSelect
                  label={`Role of ${m.email ?? m.user_id}`}
                  value={m.role}
                  isDisabled={busy}
                  onChange={(r) =>
                    r !== m.role &&
                    run(() => api.teamSetRole({ user_id: m.user_id, role: r }))
                  }
                />
              ) : (
                <span className="text-xs text-muted">{ROLE_LABEL[m.role]}</span>
              )}
              {editable && m.user_id !== me && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger"
                  isDisabled={busy}
                  onPress={() => run(() => api.teamRemoveMember(m.user_id))}
                >
                  Remove
                </Button>
              )}
            </div>
          ))}
        </Card>
      </section>
      {(invites.length > 0 || editable) && (
        <section className="flex flex-col gap-2">
          <Typography.Heading level={6}>Invites</Typography.Heading>
          <Card variant="secondary" className="org-invites gap-0 p-0">
            {invites.map((i) => (
              <div
                key={i.id}
                className="flex items-center gap-3 border-b border-separator px-4 py-2.5"
              >
                <span className="min-w-0 flex-1 truncate text-sm">
                  {i.email}
                </span>
                <span className="text-xs text-muted">
                  {ROLE_LABEL[i.role]}
                  {i.expires_at
                    ? ` · expires ${new Date(i.expires_at).toLocaleDateString()}`
                    : ''}
                </span>
                {editable && (
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={busy}
                    onPress={() => run(() => api.teamRevokeInvite(i.id))}
                  >
                    Revoke
                  </Button>
                )}
              </div>
            ))}
            {invites.length === 0 && (
              <span className="border-b border-separator px-4 py-2.5 text-sm text-muted">
                No pending invites.
              </span>
            )}
            {editable && (
              <div className="flex items-center gap-2 px-4 py-3">
                <TextField
                  value={email}
                  onChange={setEmail}
                  type="email"
                  className="flex-1"
                >
                  <Label className="sr-only">Email to invite</Label>
                  <Input placeholder="name@company.com" />
                </TextField>
                <RoleSelect
                  label="Role to invite as"
                  value={role}
                  onChange={setRole}
                />
                <Btn
                  tone="primary"
                  icon={<PersonPlus className="size-4" />}
                  isDisabled={!/^\S+@\S+\.\S+$/.test(email.trim())}
                  isPending={busy}
                  onPress={invite}
                >
                  Invite
                </Btn>
              </div>
            )}
          </Card>
        </section>
      )}
      {error && <span className="text-xs text-danger">{error}</span>}
      <section className="flex flex-col gap-2">
        {leaving ? (
          <Card
            variant="secondary"
            className="flex-row items-center gap-3 px-4 py-3"
          >
            <span className="flex-1 text-sm">
              Leave {orgName}? Your account goes back to your personal
              organization.
            </span>
            <Button size="sm" variant="danger" isPending={busy} onPress={leave}>
              Leave
            </Button>
            <Button size="sm" variant="ghost" onPress={() => setLeaving(false)}>
              Cancel
            </Button>
          </Card>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="org-leave self-start gap-1.5 text-danger"
            onPress={() => setLeaving(true)}
          >
            <ArrowRightFromSquare className="size-3.5" />
            Leave {orgName}
          </Button>
        )}
      </section>
    </>
  );
});
