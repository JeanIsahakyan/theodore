// A fake GitHub for the automation provider: REST behind an injected
// `fetch`, a throwaway RSA App key, signed webhooks and real-shaped payloads
// (trimmed copies of what GitHub sends, with the fields we read and some
// we don't).
import { importSPKI, jwtVerify } from 'jose';
import type { ProviderContext } from '../../../src/automation/types';

export const API = 'https://api.github.test';
export const APP_ID = '5875809';
export const SECRET = 'whsec-test-123';
export const INSTALLATION = 4242;

function pem(label: string, der: ArrayBuffer): string {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export async function appKey() {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  return {
    privatePem: pem(
      'PRIVATE KEY',
      (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer,
    ),
    publicPem: pem(
      'PUBLIC KEY',
      (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer,
    ),
  };
}

export interface Call {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

export const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/**
 * Routes by `METHOD /path` (query stripped unless the key has one). App
 * routes check the JWT against the public key; everything else checks the
 * installation token it minted.
 */
export function fakeGitHub(publicPem: string, now: () => number) {
  const calls: Call[] = [];
  const routes = new Map<string, Handler>();
  let minted = 0;
  const live = new Set<string>();
  const logs: Array<[string, Record<string, unknown>]> = [];

  const on = (key: string, h: Handler) => routes.set(key, h);

  on(`POST /app/installations/${INSTALLATION}/access_tokens`, () => {
    minted += 1;
    const token = `ghs_test_${minted}`;
    live.add(`Bearer ${token}`);
    return reply(
      {
        token,
        expires_at: new Date(now() + 60 * 60_000).toISOString(),
        permissions: { issues: 'write' },
      },
      201,
    );
  });

  const fetchFn = async (
    input: RequestInfo | URL,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const auth = new Headers(init.headers).get('authorization');
    const body =
      typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const path = url.origin === API ? url.pathname : url.href.split('?')[0]!;
    const call = { method, path: path + url.search, auth, body };
    calls.push(call);
    if (url.origin === API && path.startsWith('/app')) {
      try {
        const key = await importSPKI(publicPem, 'RS256');
        await jwtVerify((auth ?? '').replace(/^Bearer /, ''), key, {
          issuer: APP_ID,
          algorithms: ['RS256'],
          currentDate: new Date(now()),
        });
      } catch {
        return reply({ message: 'A JSON web token could not be decoded' }, 401);
      }
    } else if (url.origin === API && !path.startsWith('/user/')) {
      if (!auth || !live.has(auth)) {
        return reply({ message: 'Bad credentials' }, 401);
      }
    }
    const h =
      routes.get(`${method} ${path}${url.search}`) ??
      routes.get(`${method} ${path}`);
    return h ? h(call) : reply({ message: 'Not Found' }, 404);
  };

  const ctx = (env: Record<string, string | undefined>): ProviderContext => ({
    fetch: fetchFn as typeof fetch,
    now,
    env,
    connection: async () => null,
    log: (event, fields) => {
      logs.push([event, fields]);
    },
  });

  return {
    calls,
    on,
    logs,
    ctx,
    minted: () => minted,
    revoke: () => live.clear(),
  };
}

export async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(body),
  );
  return (
    'sha256=' +
    [...new Uint8Array(mac)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  );
}

export async function webhook(
  event: string,
  payload: unknown,
  opts: { delivery?: string; signature?: string; raw?: string } = {},
): Promise<Request> {
  const raw = opts.raw ?? JSON.stringify(payload);
  return new Request(
    'https://api.theodore.test/v1/automation/webhooks/github',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery':
          opts.delivery ?? '72d3162e-cc78-11e3-81ab-4c9367dc0958',
        'x-github-hook-id': '292430182',
        'x-github-hook-installation-target-type': 'integration',
        'x-github-hook-installation-target-id': APP_ID,
        'x-hub-signature-256': opts.signature ?? (await sign(raw)),
        'user-agent': 'GitHub-Hookshot/044aadd',
      },
      body: raw,
    },
  );
}

// ─── Payloads ────────────────────────────────────────────────────────────

export const OWNER = {
  login: 'acme',
  id: 9001,
  type: 'Organization',
  html_url: 'https://github.com/acme',
};

export const REPO = {
  id: 123456,
  node_id: 'R_kgDOAAAB',
  name: 'web',
  full_name: 'acme/web',
  private: true,
  owner: OWNER,
  html_url: 'https://github.com/acme/web',
  default_branch: 'main',
};

export const ALICE = {
  login: 'alice',
  id: 583231,
  node_id: 'MDQ6VXNlcjU4MzIzMQ==',
  type: 'User',
  site_admin: false,
};

export const BOT = {
  login: 'dependabot[bot]',
  id: 49699333,
  type: 'Bot',
  site_admin: false,
};

export const INSTALL = { id: INSTALLATION, node_id: 'MDIzOkludGVncmF0aW9u' };

export function issue(over: Record<string, unknown> = {}) {
  return {
    url: 'https://api.github.com/repos/acme/web/issues/12',
    html_url: 'https://github.com/acme/web/issues/12',
    id: 1001,
    number: 12,
    title: 'Login button does nothing',
    user: ALICE,
    labels: [],
    state: 'open',
    locked: false,
    comments: 1,
    author_association: 'MEMBER',
    body: 'Clicking **Log in** on Safari does nothing.',
    ...over,
  };
}

export function prIssue() {
  return issue({
    number: 34,
    title: 'Add dark mode',
    html_url: 'https://github.com/acme/web/pull/34',
    body: 'Adds a theme toggle.',
    pull_request: {
      url: 'https://api.github.com/repos/acme/web/pulls/34',
      html_url: 'https://github.com/acme/web/pull/34',
      diff_url: 'https://github.com/acme/web/pull/34.diff',
      merged_at: null,
    },
  });
}

export function pullRequest(fork = false) {
  const headRepo = fork
    ? {
        ...REPO,
        id: 777,
        full_name: 'mallory/web',
        owner: { ...OWNER, login: 'mallory' },
      }
    : REPO;
  return {
    url: 'https://api.github.com/repos/acme/web/pulls/34',
    id: 2002,
    html_url: 'https://github.com/acme/web/pull/34',
    number: 34,
    state: 'open',
    title: 'Add dark mode',
    user: ALICE,
    body: 'Adds a theme toggle.',
    draft: false,
    head: {
      label: fork ? 'mallory:dark-mode' : 'acme:dark-mode',
      ref: 'dark-mode',
      sha: '6dcb09b5b57875f334f61aebed695e2e4193db5e',
      repo: headRepo,
    },
    base: {
      label: 'acme:main',
      ref: 'main',
      sha: '9049f1265b7d61be4a8904a9a27120d2064dab3b',
      repo: REPO,
    },
  };
}

export function comment(body: string, over: Record<string, unknown> = {}) {
  return {
    url: 'https://api.github.com/repos/acme/web/issues/comments/555',
    html_url: 'https://github.com/acme/web/issues/12#issuecomment-555',
    id: 555,
    node_id: 'IC_kwDOAAAB',
    user: ALICE,
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
    author_association: 'MEMBER',
    body,
    performed_via_github_app: null,
    ...over,
  };
}

export function issueComment(
  body: string,
  opts: { pr?: boolean; action?: string; sender?: unknown; c?: unknown } = {},
) {
  return {
    action: opts.action ?? 'created',
    issue: opts.pr ? prIssue() : issue(),
    comment: opts.c ?? comment(body, opts.sender ? { user: opts.sender } : {}),
    repository: REPO,
    organization: { login: 'acme', id: 9001 },
    sender: opts.sender ?? ALICE,
    installation: INSTALL,
  };
}

export function reviewComment(body: string, fork = false) {
  return {
    action: 'created',
    comment: comment(body, {
      id: 777,
      pull_request_review_id: 42,
      diff_hunk: '@@ -1,3 +1,4 @@',
      path: 'src/theme.ts',
      line: 18,
      side: 'RIGHT',
      html_url: 'https://github.com/acme/web/pull/34#discussion_r777',
    }),
    pull_request: pullRequest(fork),
    repository: REPO,
    sender: ALICE,
    installation: INSTALL,
  };
}

export function labeled(
  kind: 'issues' | 'pull_request',
  label = 'theodore',
  opts: { action?: string; fork?: boolean } = {},
) {
  return {
    action: opts.action ?? 'labeled',
    ...(kind === 'issues'
      ? { issue: issue() }
      : { pull_request: pullRequest(opts.fork) }),
    label: {
      id: 1,
      name: label,
      color: 'ededed',
      default: false,
    },
    repository: REPO,
    sender: ALICE,
    installation: INSTALL,
  };
}

export function installationEvent(action = 'created') {
  return {
    action,
    installation: {
      ...INSTALL,
      account: OWNER,
      app_id: Number(APP_ID),
      app_slug: 'theodore-cloud',
      target_type: 'Organization',
      repository_selection: 'selected',
    },
    repositories: [
      { id: REPO.id, name: 'web', full_name: 'acme/web', private: true },
    ],
    sender: ALICE,
  };
}

export function installationRepositoriesEvent() {
  return {
    action: 'added',
    installation: { ...INSTALL, account: OWNER },
    repository_selection: 'selected',
    repositories_added: [
      { id: 2, name: 'api', full_name: 'acme/api', private: true },
    ],
    repositories_removed: [],
    requester: null,
    sender: ALICE,
  };
}
