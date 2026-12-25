/**
 * `/upgrade?plan=pro` opened while signed out: the auth gate sends the
 * browser to `/sign-in` and the URL is gone. The web app keeps the wish
 * in sessionStorage (one tab, gone with it) and resumes it after sign-in.
 *
 * ```text
 * app.theodore.cloud/upgrade?plan=team ─▶ signed out ─▶ remembered
 *   ─▶ sign-in ─▶ signed in ─▶ takeUpgradeIntent() ─▶ /upgrade?plan=team
 * ```
 */
export const INTENT_KEY = 'theodore.upgrade_intent';

export interface IntentStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The `/upgrade` path with its query, else null (anything else is ignored). */
export function upgradeTarget(pathname: string, search: string): string | null {
  if (pathname.replace(/\/+$/, '') !== '/upgrade') return null;
  const q = new URLSearchParams(search);
  const out = new URLSearchParams();
  const plan = q.get('plan');
  if (plan === 'pro' || plan === 'team') out.set('plan', plan);
  const seats = Number(q.get('seats'));
  if (Number.isInteger(seats) && seats >= 1) out.set('seats', String(seats));
  const s = out.toString();
  return s ? `/upgrade?${s}` : '/upgrade';
}

export function rememberUpgrade(
  store: IntentStore,
  pathname: string,
  search: string,
): void {
  const target = upgradeTarget(pathname, search);
  if (target) store.setItem(INTENT_KEY, target);
}

/** The remembered target, once. */
export function takeUpgradeIntent(store: IntentStore): string | null {
  const v = store.getItem(INTENT_KEY);
  if (v === null) return null;
  store.removeItem(INTENT_KEY);
  return upgradeTarget(...(splitPath(v) as [string, string]));
}

function splitPath(v: string): [string, string] {
  const i = v.indexOf('?');
  return i < 0 ? [v, ''] : [v.slice(0, i), v.slice(i)];
}
