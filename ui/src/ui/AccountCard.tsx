import { openExternal } from '../core/openExternal';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowRightFromSquare,
  ArrowUpRightFromSquare,
  CircleCheckFill,
  Copy,
  Display,
  Envelope,
  Person,
  Persons,
  Plus,
  TrashBin,
} from '@gravity-ui/icons';
import {
  Button,
  Card,
  Input,
  Label,
  ListBox,
  Modal,
  Select,
  TextField,
  Typography,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type {
  AccountEntry,
  AccountOrganization,
  AccountStatus,
  AccountUser,
} from '../gen/contract';
import { api } from '../core/api';
import {
  currentOrgLabel,
  runningByAccount,
  runningLabel,
  shortName,
} from '../core/accounts';
import {
  accountLabel,
  looksLikeEmail,
  signInErrorText,
} from '../core/accountFlow';
import { useAccountSignIn, type AccountSignIn } from '../core/accountSignIn';
import { useRootStore, useUi } from '../stores/context';
import { Avatar, Spinner } from './bits';
import { Logo } from './Logo';
import { PlanCard } from './PlanCard';

function AccountAvatar({ user, size }: { user: AccountUser; size: number }) {
  return (
    <Avatar
      person={{
        login: user.email,
        name: user.name,
        avatar_url: user.avatar_url,
      }}
      size={size}
    />
  );
}

/** Loads `account_status` into the store once per mount; the
 *  `account_status` event keeps it current afterwards. */
export function useAccountStatus(): AccountStatus | null {
  const store = useRootStore();
  useEffect(() => {
    let live = true;
    void api
      .accountStatus()
      .then((s) => live && store.ephemeral.setAccount(s))
      .catch(() => {
        // the sign-in stays hidden
      });
    return () => {
      live = false;
    };
  }, [store]);
  return store.ephemeral.account;
}

/** One centred stage of the sign-in: a mark, a title, a line, then the
 *  stage's own controls. Every stage has the same shape, so the dialog
 *  doesn't jump as the sign-in moves along. */
function Stage({
  mark,
  title,
  text,
  children,
}: {
  mark: ReactNode;
  title: string;
  text?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="stage flex w-full flex-col items-center gap-5 text-center [&_button]:w-full">
      {mark && <div className="grid size-12 place-items-center">{mark}</div>}
      <div className="flex w-full flex-col items-center gap-1.5">
        <Typography.Heading level={4} className="text-center">
          {title}
        </Typography.Heading>
        {text && (
          <Typography.Paragraph size="sm" color="muted" className="text-center">
            {text}
          </Typography.Paragraph>
        )}
      </div>
      {children && (
        <div className="flex w-full flex-col items-stretch gap-2">
          {children}
        </div>
      )}
    </div>
  );
}

const roundMark = (icon: ReactNode, tone = 'text-muted') => (
  <span
    className={`grid size-12 place-items-center rounded-full bg-default ${tone} [&>svg]:size-5`}
  >
    {icon}
  </span>
);

/** The sign-in itself, stage by stage: email → hosted page in the browser
 *  (the code is typed there; Theodore picks the sign-in up), or a code to
 *  confirm on another device. Shared by the sign-in screen, the dialog and
 *  Onboarding. */
export function SignInView({
  signIn,
  user,
  logo = true,
  ended = false,
  deleted = false,
  initialEmail = '',
}: {
  signIn: AccountSignIn;
  user: AccountUser | null;
  /** Off where the logo is already on screen (Onboarding's header); the
   *  title then drops the name too. */
  logo?: boolean;
  /** The provider ended the last session: say so on the first stage. */
  ended?: boolean;
  /** The last account was deleted here: say so on the first stage. */
  deleted?: boolean;
  /** Pre-filled email: "Sign in again" on an account whose session ended. */
  initialEmail?: string;
}) {
  const { flow, start, cancel, chooseOrganization, reopen } = signIn;
  const [email, setEmail] = useState(initialEmail);
  const [copied, setCopied] = useState(false);

  if (user) {
    return (
      <Stage
        mark={roundMark(<CircleCheckFill />, 'text-success')}
        title="You're in"
        text={
          <span className="inline-flex items-center gap-1.5">
            <AccountAvatar user={user} size={18} />
            {accountLabel(user)}
          </span>
        }
      />
    );
  }

  if (flow.phase === 'starting') {
    return (
      <Stage
        mark={roundMark(<Spinner />)}
        title={
          flow.method === 'device_code'
            ? 'Getting a code…'
            : 'Opening your browser…'
        }
      >
        <Button variant="ghost" onPress={cancel}>
          Cancel
        </Button>
      </Stage>
    );
  }

  if (flow.phase === 'browser') {
    return (
      <Stage
        mark={roundMark(<Envelope />)}
        title={email ? 'Check your email' : 'Finish in your browser'}
        text={
          email ? (
            <>
              We sent a code to <b className="text-foreground">{email}</b>.
              Enter it on the page that opened in your browser — Theodore signs
              you in as soon as you do.
            </>
          ) : (
            'Sign in on the page that opened in your browser — Theodore picks it up as soon as you do.'
          )
        }
      >
        <div className="flex items-center justify-center gap-2 py-1 text-sm text-muted">
          <Spinner /> Waiting for the browser…
        </div>
        <Button variant="secondary" onPress={reopen}>
          <ArrowUpRightFromSquare className="size-4" /> Open the page again
        </Button>
        <Button variant="ghost" onPress={cancel}>
          {email ? 'Use a different email' : 'Back'}
        </Button>
      </Stage>
    );
  }

  if (flow.phase === 'device' && flow.device) {
    const d = flow.device;
    const copy = () => {
      void navigator.clipboard.writeText(d.userCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    };
    return (
      <Stage
        mark={roundMark(<Display />)}
        title="Sign in on another device"
        text={
          <>
            Open{' '}
            <b className="text-foreground">
              {d.verificationUri.replace(/^https?:\/\//, '')}
            </b>{' '}
            anywhere, sign in, and confirm this code:
          </>
        }
      >
        <button
          type="button"
          onClick={copy}
          title="Copy"
          className="rounded-xl bg-default py-3 font-mono text-3xl font-semibold tracking-[0.25em] tabular-nums"
        >
          {d.userCode}
        </button>
        <div className="flex items-center justify-center gap-2 py-1 text-sm text-muted">
          <Spinner /> Waiting for confirmation…
        </div>
        <Button
          variant="primary"
          onPress={() =>
            openExternal(d.verificationUriComplete ?? d.verificationUri)
          }
        >
          <ArrowUpRightFromSquare className="size-4" /> Open the page
        </Button>
        <Button variant="ghost" onPress={copy}>
          <Copy className="size-4" /> {copied ? 'Copied' : 'Copy code'}
        </Button>
        <Button variant="ghost" onPress={cancel}>
          Back
        </Button>
      </Stage>
    );
  }

  if (flow.phase === 'choose_organization') {
    return (
      <Stage
        mark={roundMark(<Persons />)}
        title="Choose an organization"
        text="You can switch later in Settings."
      >
        <div className="organization-choices flex flex-col gap-2">
          {flow.organizations.map((o) => (
            <Button
              key={o.id}
              variant="secondary"
              isDisabled={flow.choosing}
              onPress={() => chooseOrganization(o.id)}
            >
              <span className="truncate">{o.name}</span>
            </Button>
          ))}
        </div>
        {flow.choosing && (
          <div className="flex items-center justify-center gap-2 py-1 text-sm text-muted">
            <Spinner /> Signing you in…
          </div>
        )}
        <Button variant="ghost" onPress={cancel}>
          Cancel
        </Button>
      </Stage>
    );
  }

  if (
    flow.phase === 'denied' ||
    flow.phase === 'expired' ||
    flow.phase === 'error'
  ) {
    const title =
      flow.phase === 'denied'
        ? 'Sign-in cancelled'
        : flow.phase === 'expired'
          ? 'Sign-in timed out'
          : "Couldn't sign in";
    const raw = flow.error ?? '';
    const words = signInErrorText(raw);
    const text =
      flow.phase === 'denied' ? (
        'The request was declined on the sign-in page.'
      ) : flow.phase === 'expired' ? (
        'That sign-in waited too long.'
      ) : (
        <>
          {words}
          {/* The service's own words, for whoever has to fix it. */}
          {words !== raw && (
            <span className="mt-2 block font-mono text-[11px] text-muted [overflow-wrap:anywhere]">
              {raw}
            </span>
          )}
        </>
      );
    return (
      <Stage
        mark={roundMark(<Person />, 'text-danger')}
        title={title}
        text={text}
      >
        <Button
          variant="primary"
          onPress={() => start(flow.method ?? 'browser', email)}
        >
          Try again
        </Button>
        <Button variant="ghost" onPress={cancel}>
          Back
        </Button>
      </Stage>
    );
  }

  // idle (and `done`, until the account status arrives)
  const valid = looksLikeEmail(email);
  return (
    <Stage
      mark={logo ? <Logo size={44} /> : null}
      title={
        deleted
          ? 'Your account was deleted'
          : ended
            ? 'Your session ended — sign in again'
            : logo
              ? 'Sign in to Theodore'
              : 'Sign in'
      }
      text={
        deleted
          ? 'Your projects and spaces on this computer are still here. Sign in with another account, or create a new one, to keep using Theodore.'
          : ended
            ? 'Your projects, reviews and drafts are all still here.'
            : 'Your code hosts stay connected.'
      }
    >
      <form
        className="flex w-full flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) start('browser', email);
        }}
      >
        <TextField
          value={email}
          onChange={setEmail}
          type="email"
          aria-label="Email"
          autoFocus
        >
          <Label className="sr-only">Email</Label>
          <Input placeholder="you@company.com" autoComplete="email" />
        </TextField>
        <Button
          type="submit"
          variant="primary"
          isDisabled={!valid}
          className="account-sign-in-email"
        >
          Continue with email
        </Button>
      </form>
      <div className="flex items-center gap-3 py-1 text-xs text-muted">
        <span className="h-px flex-1 bg-separator" />
        or
        <span className="h-px flex-1 bg-separator" />
      </div>
      <Button
        variant="secondary"
        className="account-sign-in-browser"
        onPress={() => start('browser')}
      >
        <ArrowUpRightFromSquare className="size-4" /> Continue in browser
      </Button>
      <Button
        variant="ghost"
        className="account-sign-in-device"
        onPress={() => start('device_code')}
      >
        Sign in on another device
      </Button>
    </Stage>
  );
}

/** The sign-in dialog (`ui.openModal('sign-in')`): no title bar, just the
 *  stages. Closing it drops a sign-in in progress; it closes itself a
 *  moment after "You're in". Also "Add another account" and "Sign in
 *  again" while someone is signed in: the form shows until this sign-in
 *  itself is done, whoever is active meanwhile. A modal target is the
 *  email to pre-fill. */
export const SignInModal = observer(function SignInModal() {
  const store = useRootStore();
  const ui = useUi();
  useAccountStatus();
  const signIn = useAccountSignIn((s) => store.ephemeral.setAccount(s));
  const [initialEmail] = useState(ui.modalTargets[0] ?? '');
  const user =
    signIn.flow.phase === 'done' ? (signIn.flow.status?.user ?? null) : null;
  const waiting = signIn.flow.phase !== 'idle' && signIn.flow.phase !== 'done';

  useEffect(() => {
    if (!user) return;
    const t = setTimeout(() => ui.closeModal(), 1200);
    return () => clearTimeout(t);
  }, [user, ui]);

  const close = () => {
    if (waiting) signIn.cancel();
    ui.closeModal();
  };

  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && close()}>
      <Modal.Container placement="center">
        <Modal.Dialog
          aria-label="Sign in to Theodore"
          className="modal sign-in w-[380px] max-w-[92vw] px-8 pb-8 pt-10"
        >
          <Modal.CloseTrigger aria-label="Close" />
          <SignInView signIn={signIn} user={user} initialEmail={initialEmail} />
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
});

/** The signed-in user's organizations, re-read whenever the user or the
 *  session's organization changes (sign-in, switch). `null` while loading
 *  and when the core can't say — callers then show no switcher. */
function useOrganizations(
  userId: string | null,
  organizationId: string | null,
): AccountOrganization[] | null {
  const key = userId && organizationId ? `${userId}/${organizationId}` : null;
  const [loaded, setLoaded] = useState<{
    key: string;
    list: AccountOrganization[];
  } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    void api
      .accountOrganizations()
      .then((list) => live && setLoaded({ key, list }))
      .catch(() => {
        // the switcher stays hidden
      });
    return () => {
      live = false;
    };
  }, [key]);
  return key && loaded?.key === key ? loaded.list : null;
}

const orgLabel = (o: AccountOrganization) => (o.personal ? 'Personal' : o.name);

/** A failed switch, said plainly. The core's message carries its layers
 *  (`account: rejected: organization_not_found: Organization not found.`):
 *  keep the provider's sentence, drop the lowercase `area:` prefixes. */
export function switchErrorText(raw: string): string {
  let s = raw.trim();
  if (/^account: network\b/.test(s)) {
    return "Couldn't switch organization: no connection. Try again.";
  }
  for (
    let m = /^[a-z][a-z_]*\s*:\s*/.exec(s);
    m;
    m = /^[a-z][a-z_]*\s*:\s*/.exec(s)
  ) {
    s = s.slice(m[0].length);
  }
  if (!s) return "Couldn't switch organization.";
  return `Couldn't switch organization. ${s.charAt(0).toUpperCase()}${s.slice(1)}`;
}

/** "admin" → "Admin". */
const roleLabel = (role: string) =>
  role.charAt(0).toUpperCase() + role.slice(1).replace(/[_-]+/g, ' ');

/** The session's organization under the account row: its name and the
 *  user's role in it, and — in 2+ organizations — a switcher. Nothing
 *  until the session has an organization. A failed switch is said here and
 *  the old organization stays selected. */
const OrganizationRow = observer(function OrganizationRow({
  status,
}: {
  status: AccountStatus;
}) {
  const store = useRootStore();
  const current = status.organization;
  const orgs = useOrganizations(status.user?.id ?? null, current?.id ?? null);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!current) return null;
  const known = orgs?.find((o) => o.id === current.id);

  const switchTo = (id: string) => {
    if (id === current.id || switching) return;
    setSwitching(true);
    setError(null);
    void api
      .accountSwitchOrganization(id)
      .then((s) => store.ephemeral.setAccount(s))
      .catch((e) => setError(switchErrorText(String(e?.message ?? e))))
      .finally(() => setSwitching(false));
  };

  return (
    <>
      <Card
        variant="secondary"
        className="account-organization flex-row items-center gap-3 px-4 py-3"
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-default">
          <Persons className="size-4 text-muted" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium">
            {known ? orgLabel(known) : 'Organization'}
          </span>
          <span className="truncate text-xs text-muted">
            {[known && 'Organization', current.role && roleLabel(current.role)]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
        {switching && <Spinner />}
        {orgs && orgs.length > 1 && (
          <Select
            aria-label="Switch organization"
            value={current.id}
            isDisabled={switching}
            onChange={(v) => v != null && switchTo(String(v))}
            className="account-organization-switch w-44"
          >
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox selectionMode="single">
                {orgs.map((o) => (
                  <ListBox.Item key={o.id} id={o.id} textValue={orgLabel(o)}>
                    {orgLabel(o)}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>
        )}
      </Card>
      {error && (
        <span className="account-organization-error text-xs text-danger">
          {error}
        </span>
      )}
    </>
  );
});

/** One account's row in Settings → Account: who, the organization its
 *  session is in, and the actions the sidebar's popover has — Switch (or
 *  "Active"), Sign in again when its session ended, Sign out. */
const AccountRow = observer(function AccountRow({
  entry,
  running,
  onError,
}: {
  entry: AccountEntry;
  running: number | undefined;
  onError: (message: string | null) => void;
}) {
  const store = useRootStore();
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const user = entry.user;
  const org = currentOrgLabel(entry);
  const sub = entry.sign_in_required
    ? 'Session ended — sign in again'
    : [
        user.name ? user.email : null,
        org,
        entry.organization?.role && roleLabel(entry.organization.role),
        runningLabel(running),
      ]
        .filter(Boolean)
        .join(' · ') || 'Signed in';

  const run = (p: Promise<AccountStatus>) => {
    setBusy(true);
    onError(null);
    void p
      .then((s) => store.ephemeral.setAccount(s))
      .catch((e) => onError(switchErrorText(String(e?.message ?? e))))
      .finally(() => setBusy(false));
  };

  return (
    <Card
      variant="secondary"
      className={`account-row flex-row items-center gap-3 px-4 py-3 ${
        entry.active ? 'account-row-active' : ''
      }`}
      data-user={user.id}
    >
      <AccountAvatar user={user} size={28} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">
          {accountLabel(user)}
        </span>
        <span className="truncate text-xs text-muted">{sub}</span>
      </div>
      {busy && <Spinner />}
      {entry.active ? (
        <span className="account-active shrink-0 rounded-full bg-default px-2 py-0.5 text-xs text-muted">
          Active
        </span>
      ) : entry.sign_in_required ? (
        <Button
          size="sm"
          variant="secondary"
          className="account-sign-in-again"
          isDisabled={busy}
          onPress={() => ui.openModal('sign-in', [user.email])}
        >
          Sign in again
        </Button>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          className="account-switch"
          isDisabled={busy}
          onPress={() =>
            run(
              api.accountSwitch({
                user_id: user.id,
                organization_id: null,
              }),
            )
          }
        >
          Switch
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="account-sign-out text-danger"
        aria-label={`Sign out of ${shortName(user)}`}
        isDisabled={busy}
        onPress={() => run(api.accountSignOutOf(user.id))}
      >
        <ArrowRightFromSquare className="size-4" /> Sign out
      </Button>
    </Card>
  );
});

/** Settings → Account: the Theodore accounts signed in here, above the
 *  host cards — each with Switch / Sign out, the active one's
 *  organization switcher under them, and Add another account (the sign-in
 *  dialog). Signed out of every account: a Sign in button. Hidden while
 *  the feature isn't configured (no client id). */
export const AccountCard = observer(function AccountCard() {
  const store = useRootStore();
  const ui = useUi();
  const status = useAccountStatus();
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  if (!status?.available) return null;
  const user = status.user;
  // A status without the list (an older core) still shows its one user.
  const rows: AccountEntry[] = status.accounts.length
    ? status.accounts
    : user
      ? [
          {
            user,
            organization: status.organization,
            organizations: [],
            active: true,
            sign_in_required: false,
          },
        ]
      : [];
  const running = runningByAccount(store.models.spaces.all());

  return (
    <section className="account-card flex flex-col gap-2">
      <Typography.Heading level={6}>
        {rows.length > 1 ? 'Theodore accounts' : 'Theodore account'}
      </Typography.Heading>
      {rows.map((entry) => (
        <AccountRow
          key={entry.user.id}
          entry={entry}
          running={running.get(entry.user.id)}
          onError={setError}
        />
      ))}
      {!rows.length && (
        <Card
          variant="secondary"
          className="flex-row items-center gap-3 px-4 py-3"
        >
          <span className="grid size-7 shrink-0 place-items-center rounded-full bg-default">
            <Person className="size-4 text-muted" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-medium">Not signed in</span>
            <span className="truncate text-xs text-muted">
              Sign in to keep using Theodore
            </span>
          </div>
          <Button
            size="sm"
            variant="primary"
            className="account-sign-in"
            onPress={() => ui.openModal('sign-in')}
          >
            Sign in
          </Button>
        </Card>
      )}
      {error && <span className="text-xs text-danger">{error}</span>}
      {user && <OrganizationRow status={status} />}
      {user && (
        <PlanCard
          userId={user.id}
          organizationId={status.organization?.id ?? null}
        />
      )}
      {rows.length > 0 && (
        <Button
          size="sm"
          variant="ghost"
          className="account-add self-start"
          onPress={() => ui.openModal('sign-in')}
        >
          <Plus className="size-4" /> Add another account
        </Button>
      )}
      {user && (
        <Button
          size="sm"
          variant="ghost"
          className="account-delete self-start text-danger"
          onPress={() => setDeleting(true)}
        >
          <TrashBin className="size-4" /> Delete account…
        </Button>
      )}
      {user && deleting && (
        <DeleteAccountDialog user={user} onClose={() => setDeleting(false)} />
      )}
    </section>
  );
});

/** What typing this confirms a deletion. */
export const DELETE_WORD = 'DELETE';

/** Settings → Account → Delete account: what goes, what stays, then type
 *  DELETE. The cloud deletes the active account (docs/cloud.md "Account
 *  deletion"); it's then signed out here, local projects and spaces kept.
 *  A failure is said here and nothing changes: Delete again retries. */
const DeleteAccountDialog = observer(function DeleteAccountDialog({
  user,
  onClose,
}: {
  user: AccountUser;
  onClose: () => void;
}) {
  const store = useRootStore();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = typed.trim() === DELETE_WORD && !busy;

  const remove = () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    void api
      .accountDelete()
      .then((s) => {
        store.ephemeral.accountWasDeleted(s);
        onClose();
      })
      .catch((e) => {
        setError(deleteErrorText(String(e?.message ?? e)));
        setBusy(false);
      });
  };

  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && !busy && onClose()}>
      <Modal.Container placement="center">
        <Modal.Dialog
          aria-label="Delete your Theodore account"
          className="modal delete-account w-[460px] max-w-[92vw]"
        >
          <Modal.CloseTrigger aria-label="Close" />
          <Modal.Header>
            <Modal.Heading className="pe-8">
              Delete your Theodore account?
            </Modal.Heading>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-3 text-sm">
            <span className="text-muted">
              {accountLabel(user)} · {user.email}
            </span>
            <div className="flex flex-col gap-1">
              <span className="font-medium">Deleted for good</span>
              <ul className="list-disc ps-5 text-muted">
                <li>Your Theodore account and its sign-in</li>
                <li>Organizations only you are in</li>
                <li>Your devices, fleet history and push tokens</li>
              </ul>
            </div>
            <div className="flex flex-col gap-1">
              <span className="font-medium">Kept</span>
              <ul className="list-disc ps-5 text-muted">
                <li>Your code, projects and spaces on your computers</li>
                <li>Organizations others are in (you leave them)</li>
                <li>Your GitHub and agent accounts, untouched</li>
              </ul>
            </div>
            <TextField
              value={typed}
              onChange={setTyped}
              aria-label={`Type ${DELETE_WORD} to confirm`}
              isDisabled={busy}
            >
              <Label>
                Type <b>{DELETE_WORD}</b> to confirm
              </Label>
              <Input
                className="account-delete-confirm"
                autoComplete="off"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') remove();
                }}
              />
            </TextField>
            {error && (
              <span className="account-delete-error text-xs text-danger">
                {error}
              </span>
            )}
          </Modal.Body>
          <Modal.Footer>
            <Button variant="ghost" isDisabled={busy} onPress={onClose}>
              Cancel
            </Button>
            <Button
              variant="danger"
              className="account-delete-do"
              isDisabled={!ready}
              isPending={busy}
              onPress={remove}
            >
              Delete account
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
});

/** A failed deletion, said plainly; nothing was changed here. */
export function deleteErrorText(raw: string): string {
  if (/^account: network\b/.test(raw.trim())) {
    return "Couldn't reach Theodore. Nothing was deleted yet — try again.";
  }
  return "Couldn't delete the account. Try again in a moment.";
}

/** The whole window while signed out where signing in is required (plan
 *  §6.12): the logo and the sign-in stages, centred — no sidebar, no tabs,
 *  no way past it. Signing in opens the app where it was. */
export const SignInGate = observer(function SignInGate() {
  const store = useRootStore();
  const status = store.ephemeral.account;
  const signIn = useAccountSignIn((s) => store.ephemeral.setAccount(s));
  return (
    <div className="sign-in-gate relative flex h-full items-center-safe justify-center-safe overflow-auto bg-background p-6 text-sm text-foreground">
      {/* The title bar is an overlay: keep the window draggable. */}
      <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-10" />
      <div className="w-full max-w-[360px]">
        <SignInView
          signIn={signIn}
          user={status?.user ?? null}
          ended={status?.session_ended ?? false}
          deleted={store.ephemeral.accountDeleted}
        />
      </div>
    </div>
  );
});

/** Onboarding's first step body: the same stages as the dialog. Required
 *  where the account is configured, so there's no skipping it. */
export const AccountStep = observer(function AccountStep() {
  const store = useRootStore();
  const status = useAccountStatus();
  const signIn = useAccountSignIn((s) => store.ephemeral.setAccount(s));
  return (
    <div className="mx-auto w-full max-w-[340px] py-4">
      <SignInView signIn={signIn} user={status?.user ?? null} logo={false} />
    </div>
  );
});
