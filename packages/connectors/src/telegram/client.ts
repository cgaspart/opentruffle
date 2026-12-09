/**
 * grammY `Api` bound to a connection's bot token and `fetch`.
 *
 * grammY's Node build hands `fetch` a polyfilled AbortSignal plus node-fetch-only options
 * (`agent`, `compress`); the WHATWG fetch the connection provides rejects that signal, so
 * {@link grammyFetch} translates each call.
 */
import type { ConnectionCtx } from '@opentruffle/shared';
import { Api, GrammyError, HttpError } from 'grammy';

export const TELEGRAM_API_ROOT = 'https://api.telegram.org';
const MAX_RETRY_AFTER_S = 60;

export class TelegramAuthError extends Error {
  constructor(readonly detail: string) {
    super(`telegram rejected the bot token: ${detail}`);
    this.name = 'TelegramAuthError';
  }
}

/** Another getUpdates consumer or a webhook holds this bot (HTTP 409). */
export class TelegramConflictError extends Error {
  constructor(readonly detail: string) {
    super(
      `Telegram refused getUpdates (${detail}). Only one program may poll a bot: delete its webhook or stop the other poller.`,
    );
    this.name = 'TelegramConflictError';
  }
}

type FetchLike = typeof fetch;

/** Adapt grammY's node-fetch style calls to a WHATWG `fetch`. */
export function grammyFetch(f: FetchLike): FetchLike {
  return ((input: Parameters<FetchLike>[0], init?: Record<string, unknown>) => {
    const { signal, agent: _agent, compress: _compress, ...rest } = init ?? {};
    let native: AbortSignal | undefined;
    if (signal instanceof AbortSignal) native = signal;
    else if (signal && typeof (signal as { addEventListener?: unknown }).addEventListener === 'function') {
      const s = signal as { aborted: boolean; addEventListener(t: 'abort', fn: () => void): void };
      const ac = new AbortController();
      if (s.aborted) ac.abort();
      else s.addEventListener('abort', () => ac.abort());
      native = ac.signal;
    }
    return f(input, { ...(rest as RequestInit), redirect: 'error', ...(native ? { signal: native } : {}) });
  }) as FetchLike;
}

export interface TelegramRuntimeOptions {
  apiRoot?: string;
  /** Waits before retrying a 429; injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Per-request timeout in seconds (grammY `timeoutSeconds`, default 30). */
  timeoutSeconds?: number;
}

export const TOKEN_KEYS = ['bot_token', 'access_token'] as const;

export async function telegramToken(conn: ConnectionCtx): Promise<string> {
  for (const key of TOKEN_KEYS) {
    const v = (await conn.secret(key))?.trim();
    if (v) return v;
  }
  throw new TelegramAuthError('no bot token is configured');
}

export function createTelegramApi(token: string, f: FetchLike, o: TelegramRuntimeOptions = {}): Api {
  return new Api(token, {
    // biome-ignore lint/suspicious/noExplicitAny: grammY types `fetch` as node-fetch's signature
    fetch: grammyFetch(f) as any,
    apiRoot: o.apiRoot ?? TELEGRAM_API_ROOT,
    timeoutSeconds: o.timeoutSeconds ?? 30,
  });
}

/** grammY types its `signal` parameters with the abort-controller polyfill; native signals work at runtime. */
export type GrammySignal = Parameters<Api['getMe']>[0];
export const tgSignal = (s: AbortSignal | undefined): GrammySignal => s as unknown as GrammySignal;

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

/** Map grammY errors onto connector errors (auth, conflict) and retry 429s a couple of times. */
export async function tgCall<T>(
  fn: () => Promise<T>,
  o: { signal?: AbortSignal; sleep?: TelegramRuntimeOptions['sleep']; retries?: number } = {},
): Promise<T> {
  const sleep = o.sleep ?? abortableSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof GrammyError) {
        if (err.error_code === 401 || (err.error_code === 404 && err.method === 'getMe')) {
          throw new TelegramAuthError(err.description);
        }
        if (err.error_code === 409) throw new TelegramConflictError(err.description);
        const retryAfter = err.parameters?.retry_after;
        if (err.error_code === 429 && attempt < (o.retries ?? 2) && retryAfter !== undefined) {
          await sleep(Math.min(retryAfter, MAX_RETRY_AFTER_S) * 1000, o.signal);
          continue;
        }
      }
      throw err;
    }
  }
}

const BOT_TOKEN_RE = /bot\d+:[A-Za-z0-9_-]+/g;

/** Scrub any Telegram bot token embedded in Bot API URLs or error strings (MD-3). */
export const redactBotToken = (s: string): string => s.replace(BOT_TOKEN_RE, 'bot[REDACTED]');

/** A sentence for the model describing a failed Telegram call. */
export function describeTelegramError(err: unknown): string {
  if (err instanceof GrammyError) {
    if (err.error_code === 400 && /chat not found/i.test(err.description)) {
      return 'Telegram could not find that chat. A bot can only message people who have started a chat with it, and groups it belongs to.';
    }
    if (err.error_code === 403)
      return redactBotToken(`Telegram refused: ${err.description} (the bot was blocked or removed).`);
    if (err.error_code === 429) return 'Telegram is rate limiting the bot; try again shortly.';
    return redactBotToken(`Telegram refused ${err.method}: ${err.description}`);
  }
  if (err instanceof HttpError) {
    // Prefer grammY's redacted `err.message` over raw `err.error` and scrub any residual bot token (MD-3).
    const detail =
      err.message || (err.error instanceof Error ? err.error.message : String(err.error ?? 'network error'));
    return redactBotToken(`Could not reach Telegram: ${detail}`);
  }
  if (err instanceof TelegramConflictError) return redactBotToken(err.message);
  return redactBotToken(`Telegram request failed: ${(err as Error)?.message ?? String(err)}`);
}
