/**
 * Plan limits (docs/plans.md): a refusal over a plan limit carries code
 * `plan.limit_reached`. The core's command errors and the fleet's refusals
 * say it as `"<limit>: <text> <upgrade_url>"`, sometimes behind the core's
 * own prefix (`account: `) or followed by the code (`(plan.limit_reached)`).
 * This finds the text and the link, so the UI offers "Upgrade" instead of
 * a generic error.
 */

export const PLAN_LIMIT_REACHED = 'plan.limit_reached';

/** Where every upgrade prompt points when the refusal names no usable
 *  link (mirrors `PRICING_URL` in `cloud/src/plans/contract.ts`). */
export const PRICING_URL = 'https://theodore.cloud/pricing';

/** Settings → Account → Upgrade on Free: the web checkout for Pro. */
export const UPGRADE_PRO_URL = 'https://app.theodore.cloud/upgrade?plan=pro';

/** `LimitName` in the contract. */
const LIMITS = [
  'devices',
  'history',
  'file_size',
  'cloud_hours',
  'parallel_cloud_spaces',
  'machine',
  'automation',
  'team',
] as const;

export type PlanLimitName = (typeof LIMITS)[number];

export interface PlanLimit {
  /** `null`: the refusal didn't say which. */
  limit: PlanLimitName | null;
  /** The cloud's words for people, without the link. */
  text: string;
  /** Where "Upgrade" goes: the refusal's link when it is Theodore's own
   *  https site, else the pricing page. */
  url: string;
}

/** Only an https link on theodore.cloud (or a subdomain) is opened from a
 *  refusal; anything else falls back to the pricing page. */
export function safeUpgradeUrl(raw: string | null | undefined): string {
  if (!raw) return PRICING_URL;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (
      u.protocol === 'https:' &&
      (host === 'theodore.cloud' || host.endsWith('.theodore.cloud'))
    ) {
      return u.toString();
    }
  } catch {
    // not a URL
  }
  return PRICING_URL;
}

const SHAPE = new RegExp(
  `(?:^|[\\s:(])(${LIMITS.join('|')}):\\s*(.*?)\\s*(https?://\\S+?)?\\s*(?:\\(${PLAN_LIMIT_REACHED.replace('.', '\\.')}\\))?\\s*$`,
  's',
);

/**
 * The plan limit a failure names, or `null` when it isn't one. `code` is
 * the command's error code when there is one; without it the message must
 * name `plan.limit_reached` itself (the fleet's "… (plan.limit_reached)").
 */
export function planLimitFrom(
  code: string | null | undefined,
  message: string | null | undefined,
): PlanLimit | null {
  const msg = (message ?? '').trim();
  if (code !== PLAN_LIMIT_REACHED && !msg.includes(PLAN_LIMIT_REACHED)) {
    return null;
  }
  const m = SHAPE.exec(msg);
  if (!m) return { limit: null, text: defaultText(null), url: PRICING_URL };
  const limit = m[1] as PlanLimitName;
  const text = (m[2] ?? '').replace(/\s+/g, ' ').trim();
  return {
    limit,
    text: text || defaultText(limit),
    url: safeUpgradeUrl(m[3]),
  };
}

function defaultText(limit: PlanLimitName | null): string {
  switch (limit) {
    case 'devices':
      return "You've reached your plan's device limit.";
    case 'cloud_hours':
      return "You've used your plan's cloud hours this month.";
    case 'parallel_cloud_spaces':
      return 'Your plan runs no more cloud spaces at once.';
    default:
      return "You've reached your plan's limit.";
  }
}
