/**
 * `/automation/link?token=…` (docs/automation.md "Triggers"): a Slack or
 * Linear user who isn't linked yet gets this link from the bot. Opened
 * signed in, it tells the cloud "that actor is me". Pure: the screen
 * passes the token source and `fetch`, so a test runs it without React
 * Native.
 *
 * ```text
 * open link ─▶ signed in? no ─▶ sign in first (the router's auth gate)
 *   ─▶ POST /v1/automation/link {token}  (Bearer access token)
 *        200 {provider, login} ─▶ "Linked <login> on Slack"
 *        4xx {error: {code}}   ─▶ the code's sentence (expired, wrong org…)
 *        network / 5xx         ─▶ "try again"
 * ```
 */

export type LinkResult =
  | { kind: 'linked'; provider: string; login: string }
  | { kind: 'failed'; code: string; message: string };

export interface LinkDeps {
  cloudUrl: string;
  accessToken: () => Promise<string | null>;
  fetch: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
  ) => Promise<{ status: number; text(): Promise<string> }>;
}

const PROVIDER_NAMES: Record<string, string> = {
  slack: 'Slack',
  linear: 'Linear',
  github: 'GitHub',
};

/** Human words for the codes the link route answers. */
export function linkErrorText(code: string): string {
  switch (code) {
    case 'automation.bad_link':
    case 'automation.link_expired':
    case 'cloud.bad_request':
      return 'This link expired or is not valid. Mention Theodore again to get a new one.';
    case 'automation.wrong_org':
      return 'This link is for another organization. Switch organization and open it again.';
    case 'automation.not_signed_in':
      return 'Sign in to Theodore, then open the link again.';
    case 'network':
      return 'Could not reach Theodore. Try again.';
    default:
      return 'Could not link your account. Try again.';
  }
}

export function providerName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}

function codeOf(text: string): string {
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === 'object') {
      const e = (v as { error?: { code?: unknown } }).error;
      if (e && typeof e.code === 'string') return e.code;
    }
  } catch {
    // not JSON
  }
  return 'automation.link_failed';
}

/** Links the provider identity in `token` to the signed-in user. */
export async function linkAutomation(
  token: string,
  deps: LinkDeps,
): Promise<LinkResult> {
  const fail = (code: string): LinkResult => ({
    kind: 'failed',
    code,
    message: linkErrorText(code),
  });
  if (!token || token.length > 4096) return fail('automation.bad_link');
  const bearer = await deps.accessToken();
  if (!bearer) return fail('automation.not_signed_in');
  const base = deps.cloudUrl.replace(/\/+$/, '');
  let status: number;
  let text: string;
  try {
    const res = await deps.fetch(`${base}/v1/automation/link`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token }),
    });
    status = res.status;
    text = await res.text();
  } catch {
    return fail('network');
  }
  if (status >= 500 || status === 429) return fail('network');
  if (status < 200 || status >= 300) return fail(codeOf(text));
  try {
    const v = JSON.parse(text) as { provider?: unknown; login?: unknown };
    return {
      kind: 'linked',
      provider: typeof v.provider === 'string' ? v.provider : '',
      login: typeof v.login === 'string' ? v.login : '',
    };
  } catch {
    return { kind: 'linked', provider: '', login: '' };
  }
}
