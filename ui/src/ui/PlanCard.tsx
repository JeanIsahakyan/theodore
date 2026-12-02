/** Settings → Account → Plan (docs/plans.md): the active account's
 *  organization's plan and this month's usage, from the cloud's
 *  `GET /v1/plan`. The desktop sells nothing itself: Upgrade, Manage
 *  billing and Compare plans all open the web. Hidden while the cloud has
 *  no plans (an older cloud, no cloud, a failed read). */
import { useEffect, useState } from 'react';
import { ArrowUpRightFromSquare } from '@gravity-ui/icons';
import { Button, Card } from '@heroui/react';
import type { AccountPlan } from '../gen/contract';
import { api } from '../core/api';
import { openExternal } from '../core/openExternal';
import {
  UPGRADE_PRO_URL,
  planLimitFrom,
  safeUpgradeUrl,
  type PlanLimit,
} from '../core/planLimit';

/** "free" → "Free"; a plan added later shows under its own id. */
export function planName(id: string): string {
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Plan';
}

/** Minutes as hours: "12 h", "1.5 h", "0 h". */
export function hours(minutes: number): string {
  const h = Math.max(0, minutes) / 60;
  if (h >= 10 || Number.isInteger(h)) return `${Math.round(h)} h`;
  return `${Math.round(h * 10) / 10} h`;
}

/** "12 h of 40 cloud hours used". */
export function usageLine(p: AccountPlan): string {
  return `${hours(p.cloud_minutes_used)} of ${Math.round(
    p.cloud_minutes_included / 60,
  )} cloud hours used`;
}

/** "Resets on Jan 1". */
export function resetLine(endMs: number): string {
  const d = new Date(endMs);
  return `Resets on ${d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })}`;
}

const STATUS_WORD: Record<string, string> = {
  trialing: 'Trial',
  past_due: 'Payment due',
  canceled: 'Canceled',
};

/** The plan of `orgId`, re-read when the account or organization changes.
 *  `null` while loading, and whenever there is none to show. */
function usePlan(key: string | null): AccountPlan | null {
  const [loaded, setLoaded] = useState<{
    key: string;
    plan: AccountPlan | null;
  } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    void api
      .accountPlan()
      .then((plan) => live && setLoaded({ key, plan }))
      .catch(() => {
        // the plan stays hidden
      });
    return () => {
      live = false;
    };
  }, [key]);
  return key && loaded?.key === key ? loaded.plan : null;
}

export function PlanCard({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string | null;
}) {
  const plan = usePlan(organizationId ? `${userId}/${organizationId}` : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState<PlanLimit | null>(null);
  if (!plan) return null;

  const free = plan.plan === 'free';
  const used = plan.cloud_minutes_used;
  const included = plan.cloud_minutes_included;
  const share = included > 0 ? Math.min(1, used / included) : 0;
  const status = STATUS_WORD[plan.status];
  const details = [
    `Up to ${plan.devices} device${plan.devices === 1 ? '' : 's'}`,
    plan.plan === 'team' && `${plan.seats} seat${plan.seats === 1 ? '' : 's'}`,
  ]
    .filter(Boolean)
    .join(' · ');

  const manage = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setLimit(null);
    void api
      .accountBillingPortal()
      .then((url) => openExternal(url))
      .catch((e) => {
        const l = planLimitFrom(e?.code, String(e?.message ?? ''));
        if (l) setLimit(l);
        else setError("Couldn't open billing. Try again in a moment.");
      })
      .finally(() => setBusy(false));
  };

  return (
    <Card
      variant="secondary"
      className="account-plan flex flex-col gap-2 px-4 py-3"
      data-plan={plan.plan}
    >
      <div className="flex items-center gap-2">
        <span className="account-plan-name text-sm font-medium">
          {planName(plan.plan)} plan
        </span>
        {status && (
          <span className="account-plan-status rounded-full bg-default px-2 py-0.5 text-xs text-muted">
            {status}
          </span>
        )}
        <span className="flex-1" />
        {free && (
          <Button
            size="sm"
            variant="primary"
            className="account-plan-upgrade"
            onPress={() => openExternal(UPGRADE_PRO_URL)}
          >
            Upgrade
          </Button>
        )}
        {!free && plan.can_manage_billing && (
          <Button
            size="sm"
            variant="secondary"
            className="account-plan-manage"
            isPending={busy}
            onPress={manage}
          >
            Manage billing
          </Button>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <span className="account-plan-usage text-xs">{usageLine(plan)}</span>
        <div
          role="progressbar"
          aria-label="Cloud hours used"
          aria-valuemin={0}
          aria-valuemax={included}
          aria-valuenow={Math.min(used, included)}
          className="h-1 w-full overflow-hidden rounded-full bg-default"
        >
          <div
            className={`h-full rounded-full ${share >= 1 ? 'bg-danger' : 'bg-accent'}`}
            style={{ width: `${Math.round(share * 100)}%` }}
          />
        </div>
        <span className="account-plan-details text-xs text-muted">
          {[resetLine(plan.period_end_ms), details].join(' · ')}
        </span>
      </div>
      <Button
        size="sm"
        variant="ghost"
        className="account-plan-compare self-start"
        onPress={() => openExternal(safeUpgradeUrl(plan.upgrade_url))}
      >
        Compare plans <ArrowUpRightFromSquare className="size-3.5" />
      </Button>
      {error && (
        <span className="account-plan-error text-xs text-danger">{error}</span>
      )}
      {limit && <UpgradeNotice limit={limit} />}
    </Card>
  );
}

/** A refusal over a plan limit, said with its way out: "<text> — Upgrade",
 *  the link opening the web. In place of the generic error wherever the
 *  app shows a fleet refusal or a cloud error with `plan.limit_reached`. */
export function UpgradeNotice({
  limit,
  className = '',
  alert = true,
}: {
  limit: PlanLimit;
  className?: string;
  /** `false` inside a container that is the alert already. */
  alert?: boolean;
}) {
  return (
    <span
      role={alert ? 'alert' : undefined}
      className={`plan-limit flex flex-wrap items-center gap-1 text-xs text-danger ${className}`}
      data-limit={limit.limit ?? undefined}
    >
      {limit.text} —
      <Button
        size="sm"
        variant="ghost"
        className="plan-limit-upgrade h-auto min-h-0 px-1 py-0 text-xs"
        onPress={() => openExternal(limit.url)}
      >
        Upgrade
      </Button>
    </span>
  );
}

/** A failure text as the UI shows it, inside an element that is the alert
 *  already: an upgrade prompt for a plan limit, else the text as is. */
export function ErrorOrUpgrade({
  text,
  className = '',
}: {
  text: string;
  className?: string;
}) {
  const limit = planLimitFrom(null, text);
  if (limit) {
    return <UpgradeNotice limit={limit} className={className} alert={false} />;
  }
  return <>{text}</>;
}
