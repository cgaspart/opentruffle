/**
 * Deterministic mock embeddings (§7.2): feature hashing of lower-cased word unigrams and bigrams
 * into `dim` buckets, L2-normalised. Texts that share words really are close in cosine space, so
 * retrieval, dedupe and Map clustering tests behave meaningfully without a model.
 */

/** Default vector size; matches the real embedding server (EMBED_ENGINE_DEFAULTS.dim). */
export const MOCK_EMBED_DIM = 1024;

/** Weight of a bigram feature relative to a unigram. */
const BIGRAM_WEIGHT = 0.7;

/**
 * The instruction prefix the EmbedEngine adds to queries ("Instruct: …\nQuery: "). A real
 * instruction-tuned embedder discounts it; the mock strips it so queries and documents hash alike.
 */
const INSTRUCTION_PREFIX = /^\s*Instruct:[^\n]*\n\s*Query:\s*/;

/** Lower-cased word tokens (letters and digits, with simple apostrophe contractions kept whole). */
export function wordTokens(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? []
  );
}

/** 32-bit FNV-1a over the UTF-16 code units of `s`. */
export function fnv1a(s: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const SIGN_SEED = 0x9747b28c;

function addFeature(v: Float32Array, feature: string, weight: number): void {
  const idx = fnv1a(feature) % v.length;
  const sign = (fnv1a(feature, SIGN_SEED) & 1) === 1 ? 1 : -1;
  v[idx] = (v[idx] ?? 0) + sign * weight;
}

/** L2-normalise in place; returns the input. A zero vector is left unchanged. */
export function l2normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] = (v[i] ?? 0) / norm;
  return v;
}

/** Deterministic embedding of `text` (unit length). */
export function embedText(text: string, dim: number = MOCK_EMBED_DIM): Float32Array {
  if (!Number.isInteger(dim) || dim < 2) throw new RangeError(`embedding dim must be an integer >= 2, got ${dim}`);
  const v = new Float32Array(dim);
  const words = wordTokens(text.replace(INSTRUCTION_PREFIX, ''));
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    addFeature(v, `u:${w}`, 1);
    const next = words[i + 1];
    if (next !== undefined) addFeature(v, `b:${w} ${next}`, BIGRAM_WEIGHT);
  }
  if (words.length === 0) {
    // Empty or punctuation-only input: a fixed unit vector (never NaN).
    v[fnv1a('<empty>') % dim] = 1;
  }
  return l2normalize(v);
}

/** Cosine similarity of two equal-length vectors. */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) throw new RangeError(`length mismatch: ${a.length} vs ${b.length}`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** Encode a vector the way llama-server does for `encoding_format: "base64"` (float32 little-endian). */
export function toBase64(v: Float32Array): string {
  const buf = Buffer.alloc(v.length * 4);
  for (let i = 0; i < v.length; i++) buf.writeFloatLE(v[i] ?? 0, i * 4);
  return buf.toString('base64');
}
