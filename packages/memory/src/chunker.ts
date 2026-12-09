import { RETRIEVAL } from '@opentruffle/shared';
import { estimateTokens } from './util.js';

export interface ChunkOptions {
  /** Target tokens per chunk (default 512, §4.6). */
  maxTokens?: number;
  /** Tokens repeated at the start of the next chunk (default 64). */
  overlapTokens?: number;
}

interface Piece {
  text: string;
  tokens: number;
  /** Ends a sentence or paragraph: a preferred place to cut. */
  boundary: boolean;
}

/**
 * Cut an unbroken run into parts of at most `maxTokens` estimated tokens: `maxTokens * 4`
 * characters of ASCII, fewer where the script costs more per character (Chinese and Japanese are
 * written without spaces, one token per character).
 */
function hardSplit(raw: string, maxTokens: number): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < raw.length) {
    let n = Math.min(raw.length - i, maxTokens * 4);
    let t = estimateTokens(raw.slice(i, i + n));
    while (t > maxTokens && n > 1) {
      n = Math.max(1, Math.min(n - 1, Math.floor((n * maxTokens) / t)));
      t = estimateTokens(raw.slice(i, i + n));
    }
    parts.push(raw.slice(i, i + n));
    i += n;
  }
  return parts;
}

/** Split into whitespace-delimited pieces, keeping each piece's trailing whitespace. */
function pieces(text: string, maxTokens: number): Piece[] {
  const out: Piece[] = [];
  for (const m of text.matchAll(/\S+\s*/g)) {
    const raw = m[0];
    const word = raw.trimEnd();
    const boundary = /[.!?;:]["')\]]*$/.test(word) || /\n/.test(raw.slice(word.length));
    // A single "word" longer than a chunk (base64, URLs, minified code, or a paragraph in a script
    // written without spaces) is hard-split.
    const tokens = estimateTokens(word);
    if (tokens > maxTokens) {
      for (const part of hardSplit(raw, maxTokens)) {
        out.push({ text: part, tokens: estimateTokens(part), boundary: false });
      }
      continue;
    }
    out.push({ text: raw, tokens: Math.max(1, tokens), boundary });
  }
  return out;
}

/**
 * Chunk text for the retrieval index: ~512-token windows with ~64 tokens of overlap (§4.6),
 * cutting at sentence or line boundaries when one falls in the last quarter of a window.
 * Short texts yield a single chunk; whitespace-only text yields none.
 */
export function chunkText(text: string, o: ChunkOptions = {}): string[] {
  const maxTokens = Math.max(8, o.maxTokens ?? RETRIEVAL.chunkTokens);
  const overlap = Math.min(Math.max(0, o.overlapTokens ?? RETRIEVAL.chunkOverlap), Math.floor(maxTokens / 2));
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (estimateTokens(trimmed) <= maxTokens) return [trimmed];

  const ps = pieces(trimmed, maxTokens);
  const chunks: string[] = [];
  let start = 0;
  while (start < ps.length) {
    let end = start;
    let tokens = 0;
    while (end < ps.length && tokens + ps[end]!.tokens <= maxTokens) {
      tokens += ps[end]!.tokens;
      end++;
    }
    if (end === start) end = start + 1; // a single oversized piece
    if (end < ps.length) {
      // Prefer a sentence boundary in the last quarter of the window.
      let acc = tokens;
      for (let i = end - 1; i > start; i--) {
        if (acc < maxTokens * 0.75) break;
        if (ps[i]!.boundary) {
          end = i + 1;
          break;
        }
        acc -= ps[i]!.tokens;
      }
    }
    chunks.push(
      ps
        .slice(start, end)
        .map((p) => p.text)
        .join('')
        .trim(),
    );
    if (end >= ps.length) break;
    // Step back over `overlap` tokens for the next window, always making progress.
    let back = end;
    let ov = 0;
    while (back > start + 1 && ov + ps[back - 1]!.tokens <= overlap) {
      back--;
      ov += ps[back]!.tokens;
    }
    start = back;
  }
  return chunks.filter(Boolean);
}
