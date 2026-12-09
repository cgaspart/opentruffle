/**
 * discord.js REST client bound to a connection's bot token and `fetch`. discord.js handles
 * per-route rate-limit buckets and 5xx retries; errors are mapped onto connector errors here.
 */
import type { ConnectionCtx } from '@opentruffle/shared';
import { DiscordAPIError, HTTPError, RateLimitError, REST, type ResponseLike } from 'discord.js';

export class DiscordAuthError extends Error {
  constructor(readonly detail: string) {
    super(`discord rejected the bot token: ${detail}`);
    this.name = 'DiscordAuthError';
  }
}

export interface DiscordRuntimeOptions {
  /** REST API base (default https://discord.com/api); for tests. */
  api?: string;
  /** Per-request timeout (default 30 s). */
  timeoutMs?: number;
  /** 5xx / network retries handled by discord.js for reads (default 2; message posts are never retried). */
  retries?: number;
}

export const TOKEN_KEYS = ['bot_token', 'access_token'] as const;

export async function discordToken(conn: ConnectionCtx): Promise<string> {
  for (const key of TOKEN_KEYS) {
    const v = (await conn.secret(key))?.trim();
    if (v) return v.replace(/^Bot\s+/i, '');
  }
  throw new DiscordAuthError('no bot token is configured');
}

export function createDiscordRest(token: string, f: typeof fetch, o: DiscordRuntimeOptions = {}): REST {
  return new REST({
    makeRequest: (url, init) => f(url, { ...(init as RequestInit), redirect: 'error' }) as Promise<ResponseLike>,
    // One REST instance per tool set / cycle: no background sweep timers.
    handlerSweepInterval: 0,
    hashSweepInterval: 0,
    timeout: o.timeoutMs ?? 30_000,
    retries: o.retries ?? 2,
    ...(o.api ? { api: o.api } : {}),
  }).setToken(token);
}

/** Run a REST call, turning 401s into {@link DiscordAuthError}. */
export async function dcCall<T>(fn: () => Promise<unknown>): Promise<T> {
  try {
    return (await fn()) as T;
  } catch (err) {
    if (err instanceof DiscordAPIError && err.status === 401) throw new DiscordAuthError(err.message);
    throw err;
  }
}

/** Discord JSON error codes for "the bot cannot see or act in this channel". */
export const NO_ACCESS_CODES: ReadonlySet<number> = new Set([50001, 50013, 10003, 50007]);

export function isNoAccess(err: unknown): boolean {
  return (
    err instanceof DiscordAPIError &&
    (err.status === 403 || err.status === 404 || NO_ACCESS_CODES.has(Number(err.code)))
  );
}

/**
 * Did a write fail in a way that leaves its outcome unknown (a 5xx, a timeout or a dropped
 * connection after the request went out), as opposed to a definite refusal or a cancellation?
 */
export function isUncertainWrite(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (err instanceof HTTPError) return err.status >= 500;
  if (err instanceof DiscordAPIError || err instanceof RateLimitError || err instanceof DiscordAuthError) return false;
  const name = (err as Error | undefined)?.name;
  return name === 'AbortError' || name === 'TimeoutError' || err instanceof TypeError;
}

/** A sentence for the model describing a failed Discord call. */
export function describeDiscordError(err: unknown): string {
  if (err instanceof DiscordAPIError) {
    switch (Number(err.code)) {
      case 50001:
        return 'The bot cannot see that channel (Missing Access). Give its role the View Channel and Read Message History permissions.';
      case 50013:
        return 'The bot lacks a permission needed for that (Missing Permissions).';
      case 10003:
        return 'Discord could not find that channel.';
      case 10008:
        return 'Discord could not find that message.';
      case 10013:
        return 'Discord could not find that user.';
      case 50007:
        return 'Discord will not deliver a DM to that user (they share no server with the bot or have DMs closed).';
      case 10014:
        return 'Unknown emoji.';
      case 50035:
        return `Discord rejected the request: ${err.message}`;
    }
    return `Discord refused the request (${err.status}): ${err.message}`;
  }
  if (err instanceof RateLimitError) return 'Discord is rate limiting the bot; try again shortly.';
  if (err instanceof HTTPError) return `Discord answered ${err.status}: ${err.message}`;
  return `Discord request failed: ${(err as Error)?.message ?? String(err)}`;
}

const DISCORD_EPOCH = 1420070400000n;

/** Unix ms encoded in a Discord snowflake id. */
export function snowflakeTime(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

/** The smallest snowflake at or after a Unix ms time (usable as `after`). */
export function snowflakeAt(ms: number): string {
  const rel = BigInt(Math.floor(ms)) - DISCORD_EPOCH;
  return rel <= 0n ? '0' : String(rel << 22n);
}

export function snowflakeCompare(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x === y ? 0 : x > y ? 1 : -1;
}

export const snowflakeMax = (a: string | undefined, b: string): string =>
  a === undefined || snowflakeCompare(b, a) > 0 ? b : a;
