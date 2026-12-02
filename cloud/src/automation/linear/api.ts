/**
 * A small Linear client: the GraphQL API and the OAuth token endpoint, both
 * behind the injected `fetch`. Errors carry the HTTP status and Linear's
 * error code only, never the query variables, a body or a token.
 */

export const LINEAR_GRAPHQL = 'https://api.linear.app/graphql';
export const LINEAR_TOKEN = 'https://api.linear.app/oauth/token';
export const LINEAR_AUTHORIZE = 'https://linear.app/oauth/authorize';

export class LinearApiError extends Error {
  constructor(
    readonly status: number,
    /** Linear's `extensions.code` (e.g. `AUTHENTICATION_ERROR`), or `http`. */
    readonly kind: string,
  ) {
    super(`linear ${status} ${kind}`);
    this.name = 'LinearApiError';
  }
}

export async function gql<T>(
  fetchFn: typeof fetch,
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const res = await fetchFn(LINEAR_GRAPHQL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  let body: { data?: T; errors?: Array<{ extensions?: { code?: string } }> };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new LinearApiError(res.status, 'http');
  }
  if (!res.ok || body.errors?.length || body.data === undefined) {
    const kind = body.errors?.[0]?.extensions?.code ?? 'http';
    throw new LinearApiError(res.status, String(kind));
  }
  return body.data;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

/** `authorization_code` at `/oauth/token` (form-encoded). */
export function exchangeCode(
  fetchFn: typeof fetch,
  input: {
    code: string;
    redirect_uri: string;
    client_id: string;
    client_secret: string;
  },
): Promise<TokenResponse> {
  return tokenRequest(fetchFn, { grant_type: 'authorization_code', ...input });
}

/** `refresh_token` at `/oauth/token`; Linear rotates the refresh token. */
export function refreshAccess(
  fetchFn: typeof fetch,
  input: { refresh_token: string; client_id: string; client_secret: string },
): Promise<TokenResponse> {
  return tokenRequest(fetchFn, { grant_type: 'refresh_token', ...input });
}

async function tokenRequest(
  fetchFn: typeof fetch,
  form: Record<string, string>,
): Promise<TokenResponse> {
  const res = await fetchFn(LINEAR_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  let body: Partial<TokenResponse> & { error?: string };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new LinearApiError(res.status, 'http');
  }
  if (!res.ok || typeof body.access_token !== 'string') {
    throw new LinearApiError(res.status, body.error ?? 'http');
  }
  return body as TokenResponse;
}

// ─── Queries and mutations ──────────────────────────────────────────────

export const VIEWER_QUERY = `query TheodoreViewer {
  viewer { id name }
  organization { id name urlKey }
}`;

export const TEAMS_QUERY = `query TheodoreTeams($after: String) {
  teams(first: 100, after: $after) {
    nodes { id key name }
    pageInfo { hasNextPage endCursor }
  }
}`;

export const ISSUE_STATES_QUERY = `query TheodoreIssueStates($id: String!) {
  issue(id: $id) {
    id
    state { id type }
    team { states(first: 100) { nodes { id name type position } } }
  }
}`;

export const ACTIVITY_MUTATION = `mutation TheodoreActivity($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) { success agentActivity { id } }
}`;

export const SESSION_LINKS = `mutation TheodoreSessionLinks($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) { success }
}`;

export const COMMENT_CREATE = `mutation TheodoreComment($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id } }
}`;

export const COMMENT_UPDATE = `mutation TheodoreCommentEdit($id: String!, $input: CommentUpdateInput!) {
  commentUpdate(id: $id, input: $input) { success }
}`;

export const ISSUE_STATE_UPDATE = `mutation TheodoreIssueState($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success }
}`;

export const ATTACH_LINK = `mutation TheodoreAttach($issueId: String!, $url: String!, $title: String) {
  attachmentLinkURL(issueId: $issueId, url: $url, title: $title) { success }
}`;

export interface WorkflowState {
  id: string;
  name: string;
  /** triage | backlog | unstarted | started | completed | canceled */
  type: string;
  position: number;
}
