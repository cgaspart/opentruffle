import type { BuiltinApp, ConnectionCtx, ContextPriority, ContextSink, CycleResult } from '@opentruffle/shared';
import { HttpError, requestJson } from '../web/http.js';
import { READ, toMs, WRITE } from '../web/kit.js';
import { createRemoteMcpProxy, type ProxyToolSpec } from '../web/mcp-proxy.js';

// ---------------------------------------------------------------------------
// GitHub (§4.9: remote MCP preset). Tools come from GitHub's hosted MCP server; sign-in uses
// RFC 8628 OAuth Device Flow (github.com/login/device) with a classic GitHub OAuth App so no
// callback URL or client secret is required. The same token reads the REST notifications API for
// the background cycle that feeds Home (review requests, mentions, assignments, CI failures).
// ---------------------------------------------------------------------------

export const GITHUB_BUNDLE_ID = 'dev.opentruffle.github';
export const GITHUB_MCP_URL = 'https://api.githubcopilot.com/mcp/';
export const GITHUB_API = 'https://api.github.com';
export const GITHUB_DEVICE_AUTHORIZATION_URL = 'https://github.com/login/device/code';
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_SCOPES = ['repo', 'read:org', 'notifications'];

/**
 * Public Client ID of opentruffle's registered classic GitHub OAuth App (no secret is needed or
 * shipped for Device Flow).
 *
 * To register one: GitHub → Settings → Developer settings → OAuth Apps → New OAuth App, enable
 * "Enable Device Flow", and paste the public `Ov23li…` Client ID here.
 *
 * IMPORTANT: Register a classic **OAuth App**, NOT a GitHub App (`Iv23li…` / `ghu_` tokens):
 * GitHub's REST `GET /notifications` endpoint rejects GitHub App user-to-server tokens and
 * requires a classic OAuth App token with the `notifications` scope.
 *
 * Can be overridden at runtime with `OT_GITHUB_OAUTH_CLIENT_ID`.
 */
export const GITHUB_OAUTH_CLIENT_ID = '';

/** Resolve the GitHub OAuth App client ID from an explicit override, env, or the built-in default. */
export function resolveGithubClientId(
  env: Record<string, string | undefined> = process.env,
  override?: string,
): string | undefined {
  if (override !== undefined) return override.trim() || undefined;
  return env.OT_GITHUB_OAUTH_CLIENT_ID?.trim() || GITHUB_OAUTH_CLIENT_ID.trim() || undefined;
}

export interface GithubAppOptions {
  /** Public GitHub OAuth App Client ID (`Ov23li…`). Overrides `OT_GITHUB_OAUTH_CLIENT_ID`. */
  clientId?: string;
  /** Environment map to read `OT_GITHUB_OAUTH_CLIENT_ID` from (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: true,
});
const s = (description: string) => ({ type: 'string', description });
const repoArgs = { owner: s('Repository owner'), repo: s('Repository name') };

/** GitHub MCP tools offered until the server's own list has been cached. */
export const GITHUB_DEFAULT_TOOLS: ProxyToolSpec[] = [
  { name: 'get_me', description: 'The signed-in GitHub user.', inputSchema: obj({}), annotations: READ },
  {
    name: 'search_repositories',
    description: 'Search repositories (GitHub search syntax).',
    inputSchema: obj({ query: s('Search query') }, ['query']),
    annotations: READ,
  },
  {
    name: 'search_code',
    description: 'Search code across repositories (GitHub code search syntax).',
    inputSchema: obj({ query: s('Search query') }, ['query']),
    annotations: READ,
  },
  {
    name: 'search_issues',
    description: 'Search issues (GitHub search syntax, e.g. "is:open assignee:@me").',
    inputSchema: obj({ query: s('Search query') }, ['query']),
    annotations: READ,
  },
  {
    name: 'search_pull_requests',
    description: 'Search pull requests (GitHub search syntax, e.g. "is:open review-requested:@me").',
    inputSchema: obj({ query: s('Search query') }, ['query']),
    annotations: READ,
  },
  {
    name: 'get_file_contents',
    description: 'Read a file or list a directory in a repository.',
    inputSchema: obj({ ...repoArgs, path: s('Path in the repository'), ref: s('Branch, tag or SHA') }, [
      'owner',
      'repo',
    ]),
    annotations: READ,
  },
  {
    name: 'list_issues',
    description: 'List issues in a repository.',
    inputSchema: obj({ ...repoArgs, state: { type: 'string', enum: ['OPEN', 'CLOSED'] } }, ['owner', 'repo']),
    annotations: READ,
  },
  {
    name: 'list_pull_requests',
    description: 'List pull requests in a repository.',
    inputSchema: obj({ ...repoArgs, state: { type: 'string', enum: ['open', 'closed', 'all'] } }, ['owner', 'repo']),
    annotations: READ,
  },
  {
    name: 'list_commits',
    description: 'List commits on a branch.',
    inputSchema: obj({ ...repoArgs, sha: s('Branch or SHA') }, ['owner', 'repo']),
    annotations: READ,
  },
  {
    name: 'list_notifications',
    description: "The user's GitHub notifications.",
    inputSchema: obj({}),
    annotations: READ,
  },
  {
    name: 'add_issue_comment',
    description: 'Comment on an issue or pull request.',
    inputSchema: obj({ ...repoArgs, issue_number: { type: 'number' }, body: s('Markdown comment') }, [
      'owner',
      'repo',
      'issue_number',
      'body',
    ]),
    annotations: WRITE,
  },
];

async function token(conn: ConnectionCtx): Promise<string | undefined> {
  return (await conn.secret('access_token')) ?? (await conn.secret('token'));
}

export const githubProxy = createRemoteMcpProxy({
  service: 'GitHub',
  async endpoint(conn) {
    const t = await token(conn);
    if (!t) throw new Error('GitHub is not signed in; reconnect it in Settings → Apps.');
    return { url: GITHUB_MCP_URL, headers: { authorization: `Bearer ${t}` } };
  },
  defaults: GITHUB_DEFAULT_TOOLS,
});

// --- notifications cycle -----------------------------------------------------------------

export interface GithubNotification {
  id: string;
  reason: string;
  unread: boolean;
  updated_at: string;
  subject: { title: string; url: string | null; latest_comment_url?: string | null; type: string };
  repository: { full_name: string; html_url: string };
}

const REASON_TEXT: Record<string, string> = {
  review_requested: 'review requested',
  mention: 'you were mentioned',
  team_mention: 'your team was mentioned',
  assign: 'assigned to you',
  author: 'activity on your thread',
  comment: 'new comment',
  ci_activity: 'CI run',
  state_change: 'state changed',
  security_alert: 'security alert',
  invitation: 'invitation',
  manual: 'subscribed',
  subscribed: 'watching',
  approval_requested: 'deployment approval requested',
  member_feature_requested: 'feature requested',
  security_advisory_credit: 'security advisory credit',
};

export function notificationPriority(n: GithubNotification): ContextPriority {
  if (['review_requested', 'assign', 'mention', 'security_alert', 'approval_requested'].includes(n.reason)) {
    return 'high';
  }
  if (n.reason === 'subscribed' || (n.reason === 'ci_activity' && !/fail/i.test(n.subject.title))) return 'low';
  return 'normal';
}

/** API URL of a notification subject → the page a person opens. */
export function subjectHtmlUrl(n: GithubNotification): string {
  const api = n.subject.url;
  if (api) {
    const m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/(issues|pulls|commits|releases)\/([^/?#]+)/.exec(
      api,
    );
    if (m) {
      const [, repo, kind, id] = m;
      if (kind === 'pulls') return `https://github.com/${repo}/pull/${id}`;
      if (kind === 'issues') return `https://github.com/${repo}/issues/${id}`;
      if (kind === 'commits') return `https://github.com/${repo}/commit/${id}`;
      if (kind === 'releases') return `https://github.com/${repo}/releases`;
    }
  }
  if (n.subject.type === 'Discussion') return `${n.repository.html_url}/discussions`;
  if (n.subject.type === 'CheckSuite') return `${n.repository.html_url}/actions`;
  return n.repository.html_url;
}

const SUBJECT_TYPE: Record<string, string> = {
  PullRequest: 'pull request',
  Issue: 'issue',
  Commit: 'commit',
  Release: 'release',
  Discussion: 'discussion',
  CheckSuite: 'workflow run',
  RepositoryVulnerabilityAlert: 'vulnerability alert',
};

export function notificationText(n: GithubNotification): string {
  const what = SUBJECT_TYPE[n.subject.type] ?? n.subject.type;
  const why = REASON_TEXT[n.reason] ?? n.reason.replace(/_/g, ' ');
  return `GitHub ${what} in ${n.repository.full_name}: "${n.subject.title}" (${why}).`;
}

const MAX_PAGES = 5;
/** The first cycle only looks back this far, so a connection does not flood Home with old threads. */
export const GITHUB_FIRST_SYNC_LOOKBACK_MS = 3 * 86_400_000;

/** Poll unread notifications updated since the cursor (ISO time of the newest one seen). */
export async function githubCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  const t = await token(conn);
  if (!t) return { items: 0, auth_failure: true, error: 'GitHub is not signed in' };
  const cursor = conn.cursor.get();
  const since = cursor ?? new Date(Date.now() - GITHUB_FIRST_SYNC_LOOKBACK_MS).toISOString();
  const all: GithubNotification[] = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch =
        (await requestJson<GithubNotification[]>(conn.fetch, `${GITHUB_API}/notifications`, {
          query: { all: false, participating: false, per_page: 50, page, since },
          headers: {
            authorization: `Bearer ${t}`,
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
          },
          what: 'GitHub',
          signal,
        })) ?? [];
      all.push(...batch);
      if (batch.length < 50) break;
    }
  } catch (err) {
    if (err instanceof HttpError && err.unauthorized) return { items: 0, auth_failure: true, error: err.message };
    throw err;
  }
  // `since` is inclusive: skip what the previous cycle already submitted at exactly that time.
  const sinceMs = toMs(since) ?? 0;
  const fresh = all
    .filter((n) => (toMs(n.updated_at) ?? 0) > sinceMs)
    .sort((a, b) => (toMs(a.updated_at) ?? 0) - (toMs(b.updated_at) ?? 0));
  let items = 0;
  let newest = cursor;
  for (const n of fresh) {
    if (signal.aborted) break;
    const at = toMs(n.updated_at);
    await sink.submit({
      app_id: conn.appId,
      connection_id: conn.connectionId,
      external_id: `github:notification:${n.id}:${n.updated_at}`,
      content: notificationText(n),
      uris: [subjectHtmlUrl(n)],
      priority: notificationPriority(n),
      ...(at !== undefined ? { occurred_at: at } : {}),
    });
    items++;
    newest = n.updated_at;
  }
  return newest ? { items, cursor: newest } : { items };
}

export function createGithubApp(opts?: GithubAppOptions): BuiltinApp {
  const clientId = resolveGithubClientId(opts?.env, opts?.clientId);
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: GITHUB_BUNDLE_ID,
      name: 'GitHub',
      version: '1.0.0',
      description:
        'Repositories, issues, pull requests and code search through GitHub’s MCP server; review requests and mentions on Home.',
      phosphor_icon: 'GithubLogo',
      connections: 'multi',
      remote_mcp: { url: GITHUB_MCP_URL, auth: 'oauth' },
      install_steps: [
        {
          type: 'device_code',
          scope: 'connection',
          provider: {
            device_authorization_url: GITHUB_DEVICE_AUTHORIZATION_URL,
            token_url: GITHUB_TOKEN_URL,
            ...(clientId ? { client_id: clientId } : {}),
            scopes: [...GITHUB_SCOPES],
          },
        },
        {
          type: 'welcome',
          markdown:
            "GitHub is connected. I'll surface review requests, mentions and assignments on Home, and can look through your repositories, issues and pull requests.",
        },
      ],
      permissions_default: 'read_only',
      network: { egress: ['api.githubcopilot.com', 'api.github.com', 'github.com'] },
      categories: ['developer'],
      homepage: 'https://github.com/github/github-mcp-server',
      requires_internet: true,
    },
    foreground: (conn) => githubProxy.tools(conn),
    discover: (conn, signal) => githubProxy.discover(conn, signal),
    background: { defaultSchedule: { kind: 'interval', every: '10m' }, cycle: githubCycle },
  };
}

export const github: BuiltinApp = createGithubApp();
