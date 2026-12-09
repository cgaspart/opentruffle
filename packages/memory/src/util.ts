import { estimateTokens as sharedEstimateTokens } from '@opentruffle/shared';

/** Small helpers shared by the memory modules. */

/** Parse a JSON TEXT column, falling back on malformed or null values. */
export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

/** Parse a JSON array of numbers (node ids), dropping anything that is not a positive integer. */
export function parseIdArray(s: string | null | undefined): number[] {
  const v = parseJson<unknown>(s, []);
  return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x) && (x as number) > 0) : [];
}

/** Parse a JSON array of strings. */
export function parseStringArray(s: string | null | undefined): string[] {
  const v = parseJson<unknown>(s, []);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Token estimate used for chunking and budget packing: the estimate every package shares (about
 * four characters per token for English text, one per CJK character, one per two characters of
 * other scripts), never less than one token per word-ish piece.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(sharedEstimateTokens(text), Math.ceil((text.match(/\S+/g)?.length ?? 0) * 0.75));
}

/** Float32 vector as a blob for sqlite-vec (vec0 columns and vec_distance_* functions). */
export function vecBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

/** Decode a float32 blob read back from SQLite. */
export function blobVec(b: Buffer | Uint8Array): Float32Array {
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

/** Cosine similarity of two vectors (0 when either is the zero vector). */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

const STOPWORDS = new Set(
  (
    'a an and are as at be but by did do does for from had has have he her his how i if in into is it its ' +
    'me my of on or our she so that the their them then there these they this to was we were what when ' +
    'where which who whom why will with you your about can could would should just any all also than ' +
    'tell remind know remember please'
  ).split(' '),
);

/** Lower-cased word tokens (letters and digits; apostrophe contractions kept whole). */
export function words(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? []
  );
}

/** Content words: tokens without stopwords. */
export function contentWords(text: string): string[] {
  return words(text).filter((w) => !STOPWORDS.has(w));
}

export const isStopword = (w: string): boolean => STOPWORDS.has(w);

/** Jaccard similarity of two token sets. */
export function jaccard(a: Iterable<string>, b: Iterable<string>): number {
  const A = new Set(a);
  const B = new Set(b);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** ISO date (UTC, day precision) for prompts and validity markers. */
export function isoDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** ISO timestamp (minute precision) for prompts. */
export function isoMinute(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 16)}Z`;
}

/** `[2026-01-01..2026-03-01]` / `[2026-01-01..]` validity marker on historical facts. */
export function validityMarker(from: number | null | undefined, to: number | null | undefined): string {
  return `[${from != null ? isoDay(from) : ''}..${to != null ? isoDay(to) : ''}]`;
}

/** Truncate to at most `max` characters on a word boundary, with an ellipsis. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/** SQL placeholder list for `IN (...)`. */
export const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

/** Unique values, first occurrence order. */
export function uniq<T>(xs: Iterable<T>): T[] {
  return [...new Set(xs)];
}

/** Split an array into batches. */
export function batches<T>(xs: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

export const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
