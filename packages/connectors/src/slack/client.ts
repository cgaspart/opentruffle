/**
 * Minimal Slack Web API client over the connection's `fetch` (user token, `xoxp-…`).
 * Every method is called as a form-encoded POST, which Slack accepts for all Web API methods.
 * Rate limits (HTTP 429 + Retry-After) are retried a few times for every method (Slack did not
 * process the request). 5xx answers are retried only for methods that are safe to repeat: a 5xx
 * or a timeout on a write such as `chat.postMessage` does not mean it was not applied, so those
 * fail with {@link SlackUncertainError} instead of risking a duplicate.
 */

import { DEFAULT_MAX_JSON_BYTES, readLimited } from '../web/http.js';

export const SLACK_API_BASE = 'https://slack.com/api';

/** `error` codes that mean the token itself is no longer usable (A5: counts toward needs_auth). */
export const SLACK_AUTH_ERRORS: ReadonlySet<string> = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'no_such_team',
  'team_disabled',
  'two_factor_setup_required',
]);

/** Methods that must not be repeated blindly after a 5xx or timeout (they may already have happened). */
export const SLACK_UNSAFE_TO_RETRY: ReadonlySet<string> = new Set([
  'chat.postMessage',
  'chat.postEphemeral',
  'chat.meMessage',
  'chat.scheduleMessage',
  'files.completeUploadExternal',
]);

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    /** For `missing_scope`: the scope Slack says is needed. */
    readonly needed?: string,
  ) {
    super(`slack ${method} failed: ${code}${needed ? ` (needs ${needed})` : ''}`);
    this.name = 'SlackApiError';
  }

  /** A sentence for the model. */
  describe(): string {
    switch (this.code) {
      case 'missing_scope':
        return `Slack refused ${this.method}: the token lacks the ${this.needed ?? 'required'} scope. Add it to the Slack app's user token scopes and reinstall the app.`;
      case 'channel_not_found':
        return 'Slack could not find that conversation (or the user is not a member of it).';
      case 'not_in_channel':
        return 'The user is not a member of that channel, so Slack refused the request.';
      case 'is_archived':
        return 'That channel is archived.';
      case 'ratelimited':
        return 'Slack is rate limiting this workspace right now; try again in a minute.';
      case 'user_not_found':
        return 'Slack could not find that user.';
      case 'thread_not_found':
        return 'Slack could not find that thread.';
      case 'msg_too_long':
        return 'The message is too long for Slack.';
      default:
        return `Slack refused ${this.method}: ${this.code}.`;
    }
  }
}

/** A write whose outcome is unknown (5xx or timeout after the request was sent). */
export class SlackUncertainError extends SlackApiError {
  constructor(method: string, code: string) {
    super(method, code);
    this.name = 'SlackUncertainError';
  }

  override describe(): string {
    return `Slack did not confirm ${this.method} (${this.code}): it may or may not have gone through. Check the conversation (read_messages) before trying again, so nothing is sent twice.`;
  }
}

export class SlackAuthError extends SlackApiError {
  constructor(method: string, code: string) {
    super(method, code);
    this.name = 'SlackAuthError';
  }
}

export type SlackParams = Record<string, string | number | boolean | undefined | null>;

export interface SlackResponse {
  ok: boolean;
  error?: string;
  needed?: string;
  warning?: string;
  response_metadata?: { next_cursor?: string; warnings?: string[] };
}

export interface SlackClientOptions {
  token: string;
  fetch: typeof fetch;
  baseUrl?: string;
  /** Waits between retries; injectable for tests. Must reject when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxRetries?: number;
  timeoutMs?: number;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class SlackClient {
  /** Number of Web API calls made (the cycle budgets these). */
  calls = 0;
  private readonly base: string;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  constructor(private readonly o: SlackClientOptions) {
    this.base = (o.baseUrl ?? SLACK_API_BASE).replace(/\/+$/, '');
    this.sleep = o.sleep ?? abortableSleep;
    this.maxRetries = o.maxRetries ?? 3;
    this.timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Call a Web API method. `retryServerErrors` (default: true unless the method is in
   * {@link SLACK_UNSAFE_TO_RETRY}) decides whether 5xx answers are retried.
   */
  async call<T extends object>(
    method: string,
    params: SlackParams = {},
    signal?: AbortSignal,
    o: { retryServerErrors?: boolean } = {},
  ): Promise<T & SlackResponse> {
    const retry5xx = o.retryServerErrors ?? !SLACK_UNSAFE_TO_RETRY.has(method);
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) body.set(k, String(v));
    }
    for (let attempt = 0; ; attempt++) {
      this.calls++;
      const timeout = AbortSignal.timeout(this.timeoutMs);
      let res: Response;
      try {
        res = await this.o.fetch(`${this.base}/${method}`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${this.o.token}`,
            'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
          },
          body: body.toString(),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        const code = timeout.aborted ? 'timeout' : 'network_error';
        if (!retry5xx) throw new SlackUncertainError(method, code);
        if (timeout.aborted) throw new SlackApiError(method, code);
        throw err;
      }
      if (res.status >= 500 && !retry5xx) {
        await res.body?.cancel().catch(() => undefined);
        throw new SlackUncertainError(method, `http_${res.status}`);
      }
      if (res.status === 429 || res.status >= 500) {
        await res.body?.cancel().catch(() => undefined);
        if (attempt >= this.maxRetries) {
          throw new SlackApiError(method, res.status === 429 ? 'ratelimited' : `http_${res.status}`);
        }
        const retryAfter = Number(res.headers.get('retry-after'));
        const wait =
          res.status === 429 && Number.isFinite(retryAfter) && retryAfter >= 0
            ? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS)
            : Math.min(1000 * 2 ** attempt, 8000);
        await this.sleep(wait, signal);
        continue;
      }
      let json: (T & SlackResponse) | undefined;
      try {
        const { text, truncated } = await readLimited(res, DEFAULT_MAX_JSON_BYTES);
        if (truncated) throw new SlackApiError(method, `http_${res.status}_too_large`);
        json = JSON.parse(text) as T & SlackResponse;
      } catch (err) {
        if (err instanceof SlackApiError) throw err;
        throw new SlackApiError(method, `http_${res.status}_invalid_json`);
      }
      if (!json || typeof json !== 'object') throw new SlackApiError(method, 'invalid_response');
      if (!json.ok) {
        const code = json.error ?? `http_${res.status}`;
        if (SLACK_AUTH_ERRORS.has(code)) throw new SlackAuthError(method, code);
        throw new SlackApiError(method, code, json.needed);
      }
      return json;
    }
  }

  /** Follow `response_metadata.next_cursor` and yield each page's `key` array. */
  async *paginate<T>(
    method: string,
    params: SlackParams,
    key: string,
    o: { maxPages?: number; signal?: AbortSignal } = {},
  ): AsyncGenerator<T[]> {
    let cursor: string | undefined;
    for (let page = 0; page < (o.maxPages ?? 20); page++) {
      const res = await this.call<Record<string, unknown>>(method, { ...params, cursor }, o.signal);
      const items = res[key];
      yield Array.isArray(items) ? (items as T[]) : [];
      cursor = res.response_metadata?.next_cursor || undefined;
      if (!cursor) return;
    }
  }

  async collect<T>(
    method: string,
    params: SlackParams,
    key: string,
    o: { maxPages?: number; signal?: AbortSignal } = {},
  ): Promise<T[]> {
    const out: T[] = [];
    for await (const page of this.paginate<T>(method, params, key, o)) out.push(...page);
    return out;
  }
}

// ---------------------------------------------------------------------------
// Slack object shapes (only the fields the connector reads)
// ---------------------------------------------------------------------------

export interface SlackAuthTest {
  url: string;
  team: string;
  user: string;
  team_id: string;
  user_id: string;
}

export interface SlackConversation {
  id: string;
  name?: string;
  is_channel?: boolean;
  is_group?: boolean;
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
  is_archived?: boolean;
  is_member?: boolean;
  /** For IMs: the other user. */
  user?: string;
  topic?: { value?: string };
  purpose?: { value?: string };
  num_members?: number;
}

export interface SlackFile {
  id?: string;
  name?: string;
  title?: string;
  permalink?: string;
}

export interface SlackMessage {
  type?: string;
  subtype?: string;
  ts: string;
  user?: string;
  bot_id?: string;
  username?: string;
  bot_profile?: { name?: string };
  text?: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
  reply_users?: string[];
  files?: SlackFile[];
  attachments?: { fallback?: string; title?: string; text?: string; title_link?: string }[];
  edited?: { ts: string };
}

export interface SlackUser {
  id: string;
  name?: string;
  deleted?: boolean;
  is_bot?: boolean;
  real_name?: string;
  tz?: string;
  profile?: { display_name?: string; real_name?: string; email?: string; title?: string };
}
