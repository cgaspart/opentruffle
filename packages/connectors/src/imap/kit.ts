import type { ConnectionCtx, CycleResult, JSONSchema, Tool, ToolCtx, ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import { replaceTags } from '../web/kit.js';

// ---------------------------------------------------------------------------
// Small toolkit shared by the mail and calendar connectors (google, imap, caldav): tool
// definitions with zod-validated arguments, error classes that map onto tool results and
// background-cycle outcomes, and text helpers for context items.
// ---------------------------------------------------------------------------

/** A failure talking to a remote service. `auth` failures count towards needs_auth (A5). */
export class ConnectorError extends Error {
  override name = 'ConnectorError';
  readonly status: number | undefined;
  readonly auth: boolean;
  readonly retryable: boolean;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;
  constructor(
    message: string,
    o: { status?: number; auth?: boolean; retryable?: boolean; code?: string; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.status = o.status;
    this.auth = o.auth ?? false;
    this.retryable = o.retryable ?? false;
    this.code = o.code;
    this.retryAfterMs = o.retryAfterMs;
  }
}

/** The service rejected our credentials (401, bad app password, revoked grant, missing scope). */
export class AuthError extends ConnectorError {
  override name = 'AuthError';
  constructor(message: string, o: { status?: number; code?: string } = {}) {
    super(message, { ...o, auth: true });
  }
}

/** Bad input from the model that the schema could not catch (unknown id, ambiguous name, …). */
export class UserInputError extends ConnectorError {
  override name = 'UserInputError';
}

export const isAbort = (err: unknown): boolean =>
  err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');

/** A request that ran into its own time limit (the Google and CalDAV clients raise these), not a cancellation. */
const isTimeout = (err: unknown): boolean => err instanceof Error && err.name === 'TimeoutError';

/**
 * Errors raised by the apps runtime itself (a rejected OAuth refresh from `ctx.secret()`) must
 * propagate: apps counts them towards the A5 auth-failure intervention.
 */
export const isRuntimeAuthError = (err: unknown): boolean => err instanceof Error && err.name === 'OAuthError';

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  args: S;
  annotations: Tool['annotations'];
  run(args: z.output<S>, ctx: ToolCtx): Promise<ToolResult | string>;
}

const jsonSchema = (s: z.ZodType): JSONSchema => {
  const out = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as JSONSchema;
  delete out.$schema;
  return out;
};

const issuesText = (e: z.ZodError): string =>
  e.issues.map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ');

/** Build a `Tool` whose arguments are validated and whose failures become `isError` results. */
export function defineTool<S extends z.ZodType>(conn: ConnectionCtx, def: ToolDef<S>): Tool {
  return {
    name: def.name,
    description: def.description,
    inputSchema: jsonSchema(def.args),
    annotations: def.annotations,
    async execute(raw, ctx) {
      const parsed = def.args.safeParse(raw ?? {});
      if (!parsed.success) return { content: `invalid arguments: ${issuesText(parsed.error)}`, isError: true };
      try {
        const r = await def.run(parsed.data, ctx);
        return typeof r === 'string' ? { content: r } : r;
      } catch (err) {
        if (isRuntimeAuthError(err)) throw err;
        if (ctx.signal.aborted || (isAbort(err) && !isTimeout(err))) return { content: 'cancelled', isError: true };
        if (isTimeout(err)) {
          // Not a cancellation: a write may have been carried out before the service stopped answering.
          const unsure =
            def.annotations?.readOnlyHint === true
              ? ''
              : ' It may or may not have taken effect; check before trying again.';
          return { content: `${def.name}: ${errorMessage(err)}.${unsure}`, isError: true };
        }
        if (err instanceof AuthError) {
          conn.authFailed(err.message);
          return {
            content: `${conn.label}: the service rejected our credentials (${err.message}). The user needs to reconnect the account in Settings → Apps.`,
            isError: true,
          };
        }
        if (err instanceof ConnectorError) return { content: err.message, isError: true };
        conn.log.warn('tool failed', { tool: def.name, err: errorMessage(err) });
        return { content: `${def.name} failed: ${errorMessage(err)}`, isError: true };
      }
    },
  };
}

/** A `ToolResult` with both a model-facing text and structured data. */
export const result = (content: string, data?: unknown): ToolResult =>
  data === undefined ? { content } : { content, data };

// --- retries ------------------------------------------------------------------------------

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

export interface WithRetryOptions {
  retries?: number;
  baseMs?: number;
  maxMs?: number;
  /** Symmetric jitter fraction in [0, 1] (default 0 for deterministic delays). */
  jitter?: number;
  signal?: AbortSignal | undefined;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

/** Run `fn`, retrying `retryable` ConnectorErrors with exponential backoff (or the server's hint). */
export async function withRetry<T>(fn: () => Promise<T>, o: WithRetryOptions = {}): Promise<T> {
  const retries = o.retries ?? 3;
  const base = o.baseMs ?? 500;
  const maxMs = o.maxMs ?? 30_000;
  const jitter = Math.min(1, Math.max(0, o.jitter ?? 0));
  const wait = o.sleep ?? sleep;
  const random = o.random ?? Math.random;
  for (let attempt = 0; ; attempt++) {
    if (o.signal?.aborted) throw o.signal.reason ?? abortError();
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ConnectorError) || !err.retryable || attempt >= retries || o.signal?.aborted) throw err;
      const hint = err.retryAfterMs;
      const baseDelay =
        hint !== undefined && Number.isFinite(hint)
          ? Math.min(maxMs, Math.max(0, hint))
          : Math.min(maxMs, base * 2 ** attempt);
      const delay = jitter > 0 ? Math.max(0, Math.round(baseDelay * (1 - jitter + random() * 2 * jitter))) : baseDelay;
      await wait(delay, o.signal);
    }
  }
}

/** Map over `items` with at most `limit` promises in flight, preserving order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// --- text helpers -------------------------------------------------------------------------

/** Cut `text` to at most `max` characters, on a word boundary when one is close. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.8 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  zwnj: '',
  zwj: '',
  shy: '',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const DROP_MAIL_BLOCKS = new Set(['head', 'style', 'script', 'title']);
const isTagBoundary = (ch: string | undefined): boolean =>
  ch === undefined ||
  ch === '>' ||
  ch === '/' ||
  ch === ' ' ||
  ch === '\t' ||
  ch === '\n' ||
  ch === '\r' ||
  ch === '\f';

/** Linear-time pass stripping HTML comments and `<head>`/`<style>`/`<script>`/`<title>` blocks. */
function stripCommentsAndBlocks(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let i = 0;
  const len = html.length;
  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) out.push(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    let nameEnd = lt + 1;
    while (nameEnd < len) {
      const c = lower.charCodeAt(nameEnd);
      if (c >= 97 && c <= 122) nameEnd++;
      else break;
    }
    const tag = lower.slice(lt + 1, nameEnd);
    if (DROP_MAIL_BLOCKS.has(tag) && isTagBoundary(html[nameEnd])) {
      const openEnd = html.indexOf('>', nameEnd);
      if (openEnd === -1) break;
      const closeNeedle = `</${tag}`;
      let searchFrom = openEnd + 1;
      let closedAt = -1;
      while (searchFrom < len) {
        const idx = lower.indexOf(closeNeedle, searchFrom);
        if (idx === -1) break;
        let p = idx + closeNeedle.length;
        while (p < len && (html[p] === ' ' || html[p] === '\t' || html[p] === '\n' || html[p] === '\r')) p++;
        if (html[p] === '>') {
          closedAt = p + 1;
          break;
        }
        searchFrom = idx + closeNeedle.length;
      }
      if (closedAt === -1) break;
      i = closedAt;
      continue;
    }
    out.push('<');
    i = lt + 1;
  }
  return out.join('');
}

/** Linear-time pass turning `<a href="...">text</a>` into `text (url)` without quadratic backtracking. */
function flattenAnchorsLinear(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let i = 0;
  const len = html.length;
  while (i < len) {
    const lt = lower.indexOf('<a', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (!isTagBoundary(html[lt + 2])) {
      out.push(html.slice(i, lt + 2));
      i = lt + 2;
      continue;
    }
    const openEnd = html.indexOf('>', lt + 2);
    if (openEnd === -1) {
      out.push(html.slice(i));
      break;
    }
    // Find closing </a...> linearly; if none exists anywhere later, stop searching for anchors.
    let closeStart = -1;
    let closeEnd = -1;
    let searchFrom = openEnd + 1;
    while (searchFrom < len) {
      const idx = lower.indexOf('</a', searchFrom);
      if (idx === -1) break;
      let p = idx + 3;
      while (p < len && (html[p] === ' ' || html[p] === '\t' || html[p] === '\n' || html[p] === '\r')) p++;
      if (html[p] === '>') {
        closeStart = idx;
        closeEnd = p + 1;
        break;
      }
      searchFrom = idx + 3;
    }
    if (closeStart === -1) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, lt));
    const openTag = html.slice(lt + 2, openEnd);
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(openTag);
    const inner = html.slice(openEnd + 1, closeStart);
    if (hrefMatch) {
      const href = decodeEntities(hrefMatch[1] ?? hrefMatch[2] ?? '').trim();
      const text = replaceTags(inner, /<[^>]+>/g, '').trim();
      if (!href || href.startsWith('mailto:') || /^#/.test(href)) out.push(text);
      else out.push(text && decodeEntities(text) !== href ? `${text} (${href})` : href);
    } else {
      out.push(inner);
    }
    i = closeEnd;
  }
  return out.join('');
}

/** A readable plain-text rendering of an HTML email body (links kept as `text (url)`). */
export function htmlToText(html: string): string {
  let s = flattenAnchorsLinear(stripCommentsAndBlocks(html)).replace(/<br\s*\/?>/gi, '\n');
  s = replaceTags(s, /<li\b[^>]*>/gi, '\n• ').replace(
    /<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote|section|article|header|footer)\s*>/gi,
    '\n',
  );
  s = replaceTags(s, /<(p|div|h[1-6]|tr|table|blockquote)\b[^>]*>/gi, '\n').replace(/<\/t[dh]\s*>/gi, '\t');
  s = replaceTags(s, /<[^>]+>/g, '');
  s = decodeEntities(s)
    .replace(/\u200B|\u200C|\u200D|\uFEFF|\u034F/g, '')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/**
 * Drop quoted replies from a plain-text body: the "On … wrote:" block and everything after it,
 * Outlook's "-----Original Message-----" and trailing `>` lines. The quote is kept when it is
 * all there is.
 */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!.trim();
    const joined = `${l} ${lines[i + 1]?.trim() ?? ''}`;
    if (
      /^-{2,}\s*(Original Message|Forwarded message|Ursprüngliche Nachricht|Message d'origine)\s*-{2,}$/i.test(l) ||
      /^(On|Am|Le|El|Il|Op) .{4,200}(wrote|schrieb|a écrit|escribió|ha scritto|schreef)\s*:$/i.test(l) ||
      /^(On|Am|Le|El) .{4,200}(wrote|schrieb|a écrit|escribió)\s*:$/i.test(joined) ||
      (/^From: .+$/.test(l) && /^(Sent|Date): /.test(lines[i + 1]?.trim() ?? ''))
    ) {
      cut = i;
      break;
    }
  }
  let end = cut;
  while (end > 0 && (/^\s*>/.test(lines[end - 1]!) || !lines[end - 1]!.trim())) end--;
  const out = lines.slice(0, end).join('\n').trim();
  return out || text.trim();
}

export interface Person {
  name?: string | undefined;
  address: string;
}

export const formatPerson = (p: Person): string =>
  p.name && p.name !== p.address ? `${p.name} <${p.address}>` : p.address;

export const formatPeople = (ps: readonly Person[] | undefined): string => (ps ?? []).map(formatPerson).join(', ');

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Lower-cased bare address of `Name <addr>` / `addr`. */
export function bareAddress(s: string): string {
  const m = /<([^>]+)>/.exec(s);
  return (m ? m[1]! : s).trim().toLowerCase();
}

/** Stable short hash for ids (FNV-1a, hex). */
export function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Parse a JSON cursor; anything unparseable (or from an older layout) yields `undefined`. */
export function parseCursor<T>(raw: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (!raw) return undefined;
  try {
    const r = schema.safeParse(JSON.parse(raw));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

// --- common argument schemas --------------------------------------------------------------

export const emailList = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : v.split(/[,;]/)).map((s) => s.trim()).filter(Boolean))
  .describe('One address or a list; "Name <addr>" is accepted');

export const optionalEmailList = emailList.optional();

// --- background cycles ----------------------------------------------------------------------

/**
 * Run a background cycle body and map failures onto a `CycleResult`: credential rejections are
 * reported through `conn.authFailed` (A5), an abort ends the cycle quietly, other errors are
 * returned (the cursor is not advanced, so the next cycle retries; context items are deduped by
 * `external_id`). A rejected OAuth refresh from the apps runtime propagates so apps counts it.
 */
export async function guardCycle(
  conn: ConnectionCtx,
  progress: { items: number },
  signal: AbortSignal,
  body: () => Promise<CycleResult>,
): Promise<CycleResult> {
  try {
    return await body();
  } catch (err) {
    if (isRuntimeAuthError(err)) throw err;
    // A request timeout is a failure to report; only a real cancellation ends the cycle quietly.
    if (signal.aborted || (isAbort(err) && !isTimeout(err))) return { items: progress.items };
    if (err instanceof AuthError) {
      conn.authFailed(err.message);
      return { items: progress.items, auth_failure: true, error: err.message };
    }
    conn.log.warn('background cycle failed', { err: errorMessage(err) });
    return { items: progress.items, error: errorMessage(err) };
  }
}
