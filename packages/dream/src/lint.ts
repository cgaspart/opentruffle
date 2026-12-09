import { DREAM, type LessonLint, type SqlDb } from '@opentruffle/shared';

/**
 * Lesson lint (§4.7.2 step 5, §1.4 L14): a lesson is a general principle, not a replacement answer,
 * and it may only use what was known at the moment.
 *
 * - 6-gram overlap with the original completion above 0.15 → reject (no verbatim/replacement answer);
 * - entities or numbers that first appear in nodes created after the moment → reject (no facts from
 *   the future): capitalised spans and numbers are extracted and matched against the global store;
 * - longer than 600 characters → reject.
 */

export interface LintThresholds {
  maxOverlap6: number;
  maxChars: number;
}

export const DEFAULT_LINT: LintThresholds = { maxOverlap6: DREAM.lintMaxOverlap6, maxChars: DREAM.lintMaxChars };

/** Lower-cased word tokens (letters and digits, Unicode-aware). */
export function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function ngrams(tokens: readonly string[], n: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= tokens.length; i++) out.add(tokens.slice(i, i + n).join(' '));
  return out;
}

/**
 * Share of the lesson's word 6-grams that also occur in the completion. A lesson shorter than six
 * words has no 6-grams; it is then compared as a whole (1 when the completion contains it verbatim).
 */
export function overlap6(lesson: string, completion: string): number {
  const lt = words(lesson);
  const ct = words(completion);
  if (lt.length === 0) return 0;
  if (lt.length < 6) {
    const needle = ` ${lt.join(' ')} `;
    return ` ${ct.join(' ')} `.includes(needle) ? 1 : 0;
  }
  const lg = ngrams(lt, 6);
  const cg = ngrams(ct, 6);
  let shared = 0;
  for (const g of lg) if (cg.has(g)) shared++;
  return shared / lg.size;
}

/** Capitalised words that carry no fact: sentence starters, pronouns and the vocabulary of lessons. */
const STOP = new Set(
  `a an the and or but so then if when whenever while once unless until before after during as at by for from in into
  of on onto to with without within about above below over under again also always never often usually sometimes
  only just even still instead rather first next last each every any all some most more less no not nor do does did
  don't doesn't is are was were be been being have has had i i'm i'll i've me my mine we our us you your yours he she
  it its they them their this that these those there here what which who whom whose why how where use using ask
  asking keep lead prefer avoid check confirm give write reply respond answer make try include mention state say
  tell note consider start end offer suggest propose recommend let lets let's call search look read verify explain
  show list summarise summarize draft send share follow treat assume should must can could would will may might
  user users assistant model tool tools lesson yes ok okay please thanks`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Candidate facts in a lesson: runs of capitalised words (minus stop words at their edges) and
 * numbers (with internal separators: `3:30`, `2026-12-08`, `1,200`).
 */
export function extractTerms(text: string): string[] {
  const out = new Set<string>();
  const spans = text.match(/\p{Lu}[\p{L}\p{N}'’&-]*(?:[ \t]+\p{Lu}[\p{L}\p{N}'’&-]*)*/gu) ?? [];
  for (const span of spans) {
    const parts = span.split(/[ \t]+/);
    while (parts.length && STOP.has((parts[0] as string).toLowerCase().replace(/’/g, "'"))) parts.shift();
    while (parts.length && STOP.has((parts.at(-1) as string).toLowerCase().replace(/’/g, "'"))) parts.pop();
    const term = parts.join(' ').replace(/['’]s$/u, '');
    if (term.length >= 2) out.add(term);
  }
  for (const n of text.match(/\d+(?:[.,:/-]\d+)*/g) ?? []) out.add(n);
  return [...out];
}

/** Where a term occurs in the global store relative to a moment. */
export interface TermIndex {
  /** True when some node created at or before `at` contains the term (whole words, case-insensitive). */
  seenBy(term: string, at: number): boolean;
  /** True when some node created after `at` contains the term. */
  seenAfter(term: string, at: number): boolean;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (term: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(term.normalize('NFC'))}(?![\\p{L}\\p{N}])`, 'iu');
const ftsPhrase = (term: string) => `"${words(term).join(' ').replace(/"/g, '""')}"`;
function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** Bound non-FTS fallback iteration so a huge history cannot stall the event loop. */
const MAX_FALLBACK_ROWS = 20_000;
const MAX_FTS_CANDIDATES = 500;

/**
 * TermIndex over the `nodes` table. Uses the FTS5 index (`nodes_fts`, unicode61 case-folding)
 * for both `seenBy` and `seenAfter` on user/assistant messages, and iterates non-message nodes
 * (tool results, context items, summaries) with whole-word Unicode regex matching instead of a
 * `LIMIT 200` substring pre-filter (which truncated short terms like `AI`, `10`, `Go` and broke
 * non-ASCII case folding under SQLite's ASCII-only `lower()`).
 */
export function createNodeTermIndex(db: SqlDb): TermIndex {
  const hasFts =
    db.prepare<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'nodes_fts'").get()?.n === 1;
  const ftsBefore = hasFts
    ? db.prepare<{ content: string }>(
        `SELECT n.content FROM nodes_fts f JOIN nodes n ON n.id = f.rowid
         WHERE nodes_fts MATCH ? AND n.created_at <= ?`,
      )
    : null;
  const ftsAfter = hasFts
    ? db.prepare<{ content: string }>(
        `SELECT n.content FROM nodes_fts f JOIN nodes n ON n.id = f.rowid
         WHERE nodes_fts MATCH ? AND n.created_at > ?`,
      )
    : null;
  const nonMessageFilter = hasFts ? " AND NOT (kind = 'message' AND role IN ('user', 'assistant'))" : '';
  // Ordered by id (the rowid): the rows stream, so the cap below bounds the work. Ordering by
  // `created_at` (not indexed) would make SQLite sort every candidate row, content included, first.
  const scanBeforeAscii = db.prepare<{ content: string }>(
    `SELECT content FROM nodes WHERE created_at <= ?${nonMessageFilter} AND instr(lower(content), ?) > 0 ORDER BY id DESC`,
  );
  const scanAfterAscii = db.prepare<{ content: string }>(
    `SELECT content FROM nodes WHERE created_at > ?${nonMessageFilter} AND instr(lower(content), ?) > 0 ORDER BY id ASC`,
  );
  const scanBeforeUnicode = db.prepare<{ content: string }>(
    `SELECT content FROM nodes WHERE created_at <= ?${nonMessageFilter} ORDER BY id DESC`,
  );
  const scanAfterUnicode = db.prepare<{ content: string }>(
    `SELECT content FROM nodes WHERE created_at > ?${nonMessageFilter} ORDER BY id ASC`,
  );

  const matchIter = (iter: IterableIterator<{ content: string }>, re: RegExp, limit: number): boolean => {
    let checked = 0;
    for (const r of iter) {
      if (re.test(r.content.normalize('NFC'))) return true;
      if (++checked >= limit) break;
    }
    return false;
  };

  const checkFts = (stmt: typeof ftsBefore, term: string, at: number, re: RegExp): boolean => {
    if (!stmt || words(term).length === 0) return false;
    try {
      return matchIter(stmt.iterate(ftsPhrase(term), at), re, MAX_FTS_CANDIDATES);
    } catch {
      return false;
    }
  };

  return {
    seenBy(term, at) {
      const re = wordRe(term);
      if (checkFts(ftsBefore, term, at, re)) return true;
      const iter = isAscii(term) ? scanBeforeAscii.iterate(at, term.toLowerCase()) : scanBeforeUnicode.iterate(at);
      return matchIter(iter, re, MAX_FALLBACK_ROWS);
    },
    seenAfter(term, at) {
      const re = wordRe(term);
      if (checkFts(ftsAfter, term, at, re)) return true;
      const iter = isAscii(term) ? scanAfterAscii.iterate(at, term.toLowerCase()) : scanAfterUnicode.iterate(at);
      return matchIter(iter, re, MAX_FALLBACK_ROWS);
    },
  };
}

/** Terms of `text` that first appear in the store after `momentAt`. */
export function postMomentHits(text: string, momentAt: number, index: TermIndex): string[] {
  const hits: string[] = [];
  for (const term of extractTerms(text)) {
    if (index.seenBy(term, momentAt)) continue;
    if (index.seenAfter(term, momentAt)) hits.push(term);
  }
  return hits;
}

export interface LintInput {
  text: string;
  /** The moment's recorded completion (text and tool calls). */
  completion: string;
  momentAt: number;
}

export function lintLesson(input: LintInput, index: TermIndex, t: LintThresholds = DEFAULT_LINT): LessonLint {
  const reasons: string[] = [];
  const text = input.text.trim();
  const ov = overlap6(text, input.completion);
  const tooLong = text.length > t.maxChars;
  const hits = text ? postMomentHits(text, input.momentAt, index) : [];
  if (!text) reasons.push('empty lesson');
  if (ov > t.maxOverlap6) {
    reasons.push(`6-gram overlap with the original completion is ${ov.toFixed(2)} (max ${t.maxOverlap6})`);
  }
  if (hits.length) reasons.push(`mentions facts first seen after the moment: ${hits.join(', ')}`);
  if (tooLong) reasons.push(`longer than ${t.maxChars} characters (${text.length})`);
  return {
    ok: reasons.length === 0,
    overlap6: Math.round(ov * 1000) / 1000,
    post_moment_hits: hits,
    too_long: tooLong,
    reasons,
  };
}
