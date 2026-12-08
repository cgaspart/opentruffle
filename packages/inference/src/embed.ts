/**
 * EmbedEngine client for the embedding llama-server (§2.4, §4.6): batches of 64 to
 * `/v1/embeddings`, the Harrier query instruction prefixed to queries (documents get none),
 * 1024-d L2-normalised vectors.
 */
import { EMBED_ENGINE_DEFAULTS, type EmbedEngine, type EngineHealth, type InferenceDeps } from '@opentruffle/shared';
import { createOpenAICompatClient, EngineError } from './engine-openai.js';

export interface EmbedEngineOptions extends InferenceDeps {
  baseUrl: string;
  dim?: number;
  model?: string;
  /** Texts per request (default 64). */
  batchSize?: number;
  /** Per-batch request timeout in ms (default 30_000). */
  requestTimeoutMs?: number;
  /** Prefix for `kind: 'query'` (default: the Harrier instruction). */
  queryInstruction?: string;
  retries?: number;
  retryDelayMs?: number;
}

export interface EmbedEngineClient extends EmbedEngine {
  health(): Promise<EngineHealth>;
}

/** Decode llama-server's base64 float32 little-endian embedding. */
export function decodeBase64Embedding(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

function normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s);
  if (n > 0 && Math.abs(n - 1) > 1e-6) for (let i = 0; i < v.length; i++) v[i] = (v[i] ?? 0) / n;
  return v;
}

export function createEmbedEngineClient(o: EmbedEngineOptions): EmbedEngineClient {
  const dim = o.dim ?? EMBED_ENGINE_DEFAULTS.dim;
  const batchSize = o.batchSize ?? EMBED_ENGINE_DEFAULTS.batchSize;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`embed batchSize must be a positive integer (got ${batchSize})`);
  }
  const instruction = o.queryInstruction ?? EMBED_ENGINE_DEFAULTS.queryInstruction;
  const client = createOpenAICompatClient({
    ...o,
    requestTimeoutMs: o.requestTimeoutMs ?? 30_000,
    ...(o.retries !== undefined ? { retries: o.retries } : {}),
  });

  async function embedBatch(texts: string[]): Promise<Float32Array[]> {
    const res = await client.request('/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({
        input: texts,
        encoding_format: 'float',
        ...(o.model ? { model: o.model } : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new EngineError('http', `embeddings failed (${res.status}): ${text.slice(0, 300)}`, { status: res.status });
    }
    let body: { data?: { index?: number; embedding?: number[] | string }[] };
    try {
      body = (await res.json()) as typeof body;
    } catch (e) {
      throw new EngineError('bad_response', 'embeddings response is not JSON', { cause: e });
    }
    const data = body.data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new EngineError(
        'bad_response',
        `embeddings returned ${Array.isArray(data) ? data.length : 'no'} vectors for ${texts.length} inputs`,
      );
    }
    const out: Float32Array[] = new Array(texts.length);
    data.forEach((d, i) => {
      const idx = d.index ?? i;
      const raw = d.embedding;
      const v = typeof raw === 'string' ? decodeBase64Embedding(raw) : Float32Array.from(raw ?? []);
      if (v.length !== dim) {
        throw new EngineError('bad_response', `embedding dimension ${v.length} does not match expected ${dim}`);
      }
      for (let j = 0; j < v.length; j++) {
        if (!Number.isFinite(v[j])) {
          throw new EngineError('bad_response', `embedding at index ${idx} contains non-finite value`);
        }
      }
      if (!Number.isInteger(idx) || idx < 0 || idx >= texts.length || out[idx]) {
        throw new EngineError('bad_response', `embeddings response has an invalid index ${idx}`);
      }
      out[idx] = normalize(v);
    });
    return out;
  }

  return {
    dim,
    async embed(texts, kind) {
      if (texts.length === 0) return [];
      const inputs = kind === 'query' ? texts.map((t) => instruction + t) : texts;
      const out: Float32Array[] = [];
      for (let i = 0; i < inputs.length; i += batchSize) {
        out.push(...(await embedBatch(inputs.slice(i, i + batchSize))));
      }
      return out;
    },
    health: client.health,
  };
}
