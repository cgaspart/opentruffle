import { contentWords, uniq, words } from './util.js';

/**
 * Build an FTS5 MATCH expression from free text: content words (stopwords dropped unless
 * nothing else is left), each quoted so FTS syntax in user text cannot break the query,
 * OR-joined so BM25 ranks partial matches. Returns null when the text has no words.
 */
export function ftsQuery(text: string, maxTerms = 32): string | null {
  let toks = contentWords(text);
  if (toks.length === 0) toks = words(text);
  toks = uniq(toks.map((t) => t.replace(/['’]s$/, '')).filter(Boolean)).slice(0, maxTerms);
  if (toks.length === 0) return null;
  return toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}
