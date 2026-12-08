import type { ConnectionCtx, CycleResult, JSONSchema, Tool, ToolCtx, ToolResult } from '@opentruffle/shared';
import { z } from 'zod';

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
  constructor(message: string, o: { status?: number; auth?: boolean; retryable?: boolean; code?: string } = {}) {
    super(message);
    this.status = o.status;
    this.auth = o.auth ?? false;
    this.retryable = o.retryable ?? false;
    this.code = o.code;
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
        if (ctx.signal.aborted || isAbort(err)) return { content: 'cancelled', isError: true };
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

/** Run `fn`, retrying `retryable` ConnectorErrors with exponential backoff (or the server's hint). */
export async function withRetry<T>(
  fn: () => Promise<T>,
  o: { retries?: number; baseMs?: number; signal?: AbortSignal | undefined } = {},
): Promise<T> {
  const retries = o.retries ?? 3;
  const base = o.baseMs ?? 500;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ConnectorError) || !err.retryable || attempt >= retries || o.signal?.aborted) throw err;
      const hint = (err as ConnectorError & { retryAfterMs?: number }).retryAfterMs;
      const delay = hint !== undefined ? Math.min(hint, 30_000) : base * 2 ** attempt;
      await sleep(delay, o.signal);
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
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** A readable plain-text rendering of an HTML email body (links kept as `text (url)`). */
export function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<a\b[^>]*?href\s*=\s*("([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, _q, d, s1, inner: string) => {
      const href = decodeEntities(d ?? s1 ?? '').trim();
      const text = inner.replace(/<[^>]+>/g, '').trim();
      if (!href || href.startsWith('mailto:') || /^#/.test(href)) return text;
      return text && decodeEntities(text) !== href ? `${text} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote|section|article|header|footer)\s*>/gi, '\n')
    .replace(/<(p|div|h[1-6]|tr|table|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, '\t')
    .replace(/<[^>]+>/g, '');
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
  let kept = lines.slice(0, cut);
  while (kept.length && (/^\s*>/.test(kept.at(-1)!) || !kept.at(-1)!.trim())) kept = kept.slice(0, -1);
  const out = kept.join('\n').trim();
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
    if (signal.aborted || isAbort(err)) return { items: progress.items };
    if (err instanceof AuthError) {
      conn.authFailed(err.message);
      return { items: progress.items, auth_failure: true, error: err.message };
    }
    conn.log.warn('background cycle failed', { err: errorMessage(err) });
    return { items: progress.items, error: errorMessage(err) };
  }
}
