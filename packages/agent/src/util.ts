import { createHash } from 'node:crypto';
import { type AGENT_LIMITS, THREAD_IDS } from '@opentruffle/shared';

/** AGENT_LIMITS with plain number values (the constant is `as const`), for overrides. */
export type AgentLimitValues = { [K in keyof typeof AGENT_LIMITS]: number };

export const sha256 = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');

/** JSON with object keys sorted recursively: stable bytes for hashing (toolsets, prompt versions). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object' && (v as object).constructor === Object) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  return v;
}

/**
 * Token estimate used for budgets and the compaction trigger (`estimateTokens` in
 * @opentruffle/shared, so memory and dream count the same way), plus a small per-message overhead
 * for template tokens.
 */
export { estimateTokens } from '@opentruffle/shared';
export const MESSAGE_OVERHEAD_TOKENS = 4;

export function parseJsonObject(s: string | null | undefined): Record<string, unknown> | null {
  if (s === null || s === undefined || s === '') return null;
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function truncate(s: string, max: number, marker = '\n…[truncated]'): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - marker.length)) + marker;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Word tokens for lexical matching (tools_find, situational insights). */
export function words(s: string): string[] {
  return (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1);
}

/** Overlap score of `query` words found in `text` (0..1, weighted by query coverage). */
export function lexicalScore(query: string, text: string): number {
  const q = new Set(words(query));
  if (q.size === 0) return 0;
  const t = new Set(words(text));
  let hit = 0;
  for (const w of q) {
    if (t.has(w)) hit += 1;
    else {
      for (const x of t) {
        if (x.length > 3 && w.length > 3 && (x.startsWith(w) || w.startsWith(x))) {
          hit += 0.5;
          break;
        }
      }
    }
  }
  return hit / q.size;
}

/** Errors the HTTP layer maps to 400/404/409. */
export class AgentError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

/**
 * Whether an engine failure means the engine went away mid-stream (restart, crash): inference's
 * EngineError with code 'disconnected' (duck-typed: domain packages do not import inference).
 */
export function isFenceLost(err: unknown): boolean {
  let e: unknown = err;
  for (let i = 0; i < 4 && e && typeof e === 'object'; i++) {
    if ((e as { code?: unknown }).code === 'disconnected') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

const CONTEXT_OVERFLOW_RE =
  /exceed(?:s|ed)?[_ ](?:the )?(?:available )?context|context[_ ](?:size|length|window)[^.]*exceed|maximum context length|prompt is too long|too large to process|too many tokens|n_ctx|conversation is too long for the model/i;

/** Whether an error reports that the prompt exceeded the engine's context window. */
export function isContextOverflowError(err: unknown): boolean {
  let e: unknown = err;
  for (let i = 0; i < 4 && e !== undefined && e !== null; i++) {
    const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
    if (msg && CONTEXT_OVERFLOW_RE.test(msg)) return true;
    e = typeof e === 'object' ? (e as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** A promise with its resolve/reject exposed. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Emit options for an event about a thread: the private chat's events are never stored. */
export const keep = (threadId: number): { persist: boolean } => ({ persist: threadId !== THREAD_IDS.private });
