import type { ConnectionCtx, Tool, ToolCtx, ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import { HttpError } from './http.js';

// ---------------------------------------------------------------------------
// Tool and cycle helpers shared by the connectors in this package: zod-validated arguments,
// errors mapped to `isError` results, 401s and rejected token refreshes reported to the
// connection (A5).
// ---------------------------------------------------------------------------

export type Annotations = Tool['annotations'];

/** Read-only, side-effect-free (allowed under every permission level, §4.3). */
export const READ: Annotations = { readOnlyHint: true };
/** A write that can be undone or repeated harmlessly (player control, append). */
export const WRITE: Annotations = { readOnlyHint: false, destructiveHint: false };
/** A write that replaces or removes data. */
export const DESTRUCTIVE: Annotations = { readOnlyHint: false, destructiveHint: true };

/** A failure with a message meant for the model (no stack, no wrapping). */
export class ToolFailure extends Error {
  override name = 'ToolFailure';
}

export const errorResult = (content: string): ToolResult => ({ content, isError: true });

export interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  args: S;
  annotations: Annotations;
  run(args: z.infer<S>, ctx: ToolCtx): Promise<ToolResult | string>;
}

export interface ToolEnv {
  /** Human name of the service for error messages ("Spotify"). */
  service: string;
  /** The connection behind the tool: a 401 counts as an auth failure there. */
  conn?: Pick<ConnectionCtx, 'authFailed' | 'log'>;
}

/**
 * An OAuth token refresh the authorization server rejected (revoked or expired grant). The apps
 * runtime's `ConnectionCtx.secret('access_token')` throws its `OAuthError` with the server's error
 * code (`invalid_grant`, …); a refresh that failed on the network has no code and is not one.
 * Matched by shape because connectors does not depend on apps.
 */
export function isRefreshRejection(err: unknown): err is Error & { code: string } {
  if (!(err instanceof Error) || err.name !== 'OAuthError') return false;
  const code = (err as Error & { code?: unknown }).code;
  return typeof code === 'string' && code !== '';
}

/** Count an auth failure on the connection (A5) and tell the model the user has to reconnect. */
export function authFailureResult(env: ToolEnv, detail: string): ToolResult {
  env.conn?.authFailed(detail);
  return errorResult(
    `${env.service} rejected the stored credentials (${detail}). The user may need to reconnect it in Settings → Apps.`,
  );
}

/** Turn any thrown error into a model-facing tool result. */
export function failureResult(err: unknown, env: ToolEnv, ctx?: Pick<ToolCtx, 'signal'>): ToolResult {
  if (ctx?.signal.aborted) return errorResult('cancelled');
  if (isRefreshRejection(err)) return authFailureResult(env, `sign-in expired: ${err.message}`);
  if (err instanceof HttpError) {
    if (err.unauthorized) return authFailureResult(env, err.message);
    return errorResult(err.message);
  }
  if (err instanceof ToolFailure) return errorResult(err.message);
  env.conn?.log.warn('tool failed', { service: env.service, err: String(err) });
  return errorResult(`${env.service} failed: ${(err as Error).message ?? String(err)}`);
}

/** Build a Tool whose arguments are validated with zod and whose errors become `isError` results. */
export function defineTool<S extends z.ZodType>(def: ToolDef<S>, env: ToolEnv): Tool {
  return {
    name: def.name,
    description: def.description,
    inputSchema: z.toJSONSchema(def.args, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>,
    annotations: def.annotations,
    async execute(raw, ctx) {
      const parsed = def.args.safeParse(raw ?? {});
      if (!parsed.success) return errorResult(`invalid arguments: ${z.prettifyError(parsed.error)}`);
      try {
        const out = await def.run(parsed.data, ctx);
        return typeof out === 'string' ? { content: out } : out;
      } catch (err) {
        return failureResult(err, env, ctx);
      }
    },
  };
}

/** Read a required connection secret or fail with a reconnect hint. */
export async function requireSecret(conn: ConnectionCtx, key: string, service: string): Promise<string> {
  const v = (await conn.secret(key))?.trim();
  if (!v) throw new ToolFailure(`${service} is not configured (missing ${key}); reconnect it in Settings → Apps.`);
  return v;
}

/** Cut text to `max` characters on a word boundary, with an ellipsis. */
export function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/** Collapse whitespace (snippets, titles). */
export const squash = (s: string | undefined | null): string => (s ?? '').replace(/\s+/g, ' ').trim();

/**
 * `s.replace(re, rep)` for a pattern that matches one whole tag (`<` … `>`). Nothing after the
 * last `>` can match, so that tail is left out of the scan: a pattern such as `<[^>]*>` otherwise
 * reads to the end of the string from every `<` in it, which is quadratic on `<li<li<li…`.
 */
export function replaceTags(s: string, re: RegExp, rep: string): string {
  const end = s.lastIndexOf('>') + 1;
  return end === s.length ? s.replace(re, rep) : s.slice(0, end).replace(re, rep) + s.slice(end);
}

/** `YYYY-MM-DD` for a Unix ms timestamp (UTC). */
export const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Parse a date string to Unix ms (zone-less ISO times are UTC); undefined when it is not a date. */
export function toMs(s: string | undefined | null): number | undefined {
  if (!s) return undefined;
  const naive = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s.trim());
  const t = Date.parse(naive ? `${s.trim()}Z` : s);
  return Number.isNaN(t) ? undefined : t;
}
