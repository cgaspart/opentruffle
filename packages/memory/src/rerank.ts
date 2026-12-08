import {
  type CreateRerankEngine,
  type InferenceDeps,
  RERANK_ENGINE_DEFAULTS,
  type RerankEngine,
  type RerankResult,
} from '@opentruffle/shared';

/**
 * Cross-encoder reranking (§4.6 step 6): a client for llama-server `--reranking` serving
 * `mxbai-rerank-large-v2` on :7307 (`POST /v1/rerank`), and the stage that scores the top fused
 * candidates with it. The stage never fails retrieval: when the reranker is disabled, slow
 * (> 1.5 s) or unreachable, it returns null and the caller keeps the fused ranking.
 */

export class RerankError extends Error {
  override name = 'RerankError';
}

export interface RerankEngineOptions extends InferenceDeps {
  baseUrl: string;
  model?: string;
  /** Per-request timeout (default RERANK_ENGINE_DEFAULTS.timeoutMs). */
  timeoutMs?: number;
  /** Documents are cut to this many characters (the server's context is 8K tokens / 2 slots). */
  maxDocChars?: number;
}

/** `/v1/rerank` client (llama.cpp's Jina/Cohere-compatible rerank route). */
export const createRerankEngine = ((deps: RerankEngineOptions): RerankEngine => {
  const doFetch = deps.fetch ?? fetch;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(deps.baseUrl);
  } catch {
    throw new RerankError(`invalid rerank baseUrl: ${deps.baseUrl}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new RerankError(`unsupported rerank baseUrl scheme: ${parsedUrl.protocol}`);
  }
  const base = deps.baseUrl.replace(/\/+$/, '');
  const timeoutMs = deps.timeoutMs ?? RERANK_ENGINE_DEFAULTS.timeoutMs;
  const maxChars = deps.maxDocChars ?? 2000;
  return {
    async rerank(query, documents, o = {}) {
      if (documents.length === 0) return [];
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await doFetch(`${base}/v1/rerank`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(deps.model ? { model: deps.model } : { model: RERANK_ENGINE_DEFAULTS.alias }),
            query,
            documents: documents.map((d) => d.slice(0, maxChars)),
            top_n: o.topN ?? documents.length,
          }),
          signal,
        });
      } catch (err) {
        throw new RerankError(`rerank request failed: ${(err as Error).message}`, { cause: err });
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new RerankError(`rerank failed (${res.status}): ${text.slice(0, 200)}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        throw new RerankError('rerank response is not JSON', { cause: err });
      }
      if (!body || typeof body !== 'object' || !Array.isArray((body as { results?: unknown }).results)) {
        throw new RerankError('rerank response has no results');
      }
      const out: RerankResult[] = [];
      for (const raw of (body as { results: unknown[] }).results) {
        if (!raw || typeof raw !== 'object') {
          throw new RerankError(`rerank response has an invalid result ${JSON.stringify(raw)}`);
        }
        const r = raw as { index?: unknown; relevance_score?: unknown; score?: unknown };
        const score = r.relevance_score ?? r.score;
        if (
          typeof r.index !== 'number' ||
          !Number.isInteger(r.index) ||
          r.index < 0 ||
          r.index >= documents.length ||
          typeof score !== 'number' ||
          !Number.isFinite(score)
        ) {
          throw new RerankError(`rerank response has an invalid result ${JSON.stringify(raw)}`);
        }
        out.push({ index: r.index, score });
      }
      return out;
    },
  };
}) satisfies CreateRerankEngine;

/** Map raw reranker scores to [0, 1]: probabilities pass through, logits go through a sigmoid. */
export function normalizeRerankScores(scores: number[]): number[] {
  if (scores.every((s) => s >= 0 && s <= 1)) return scores;
  return scores.map((s) => 1 / (1 + Math.exp(-s)));
}

/**
 * Score `documents` against `query` with the reranker. Returns normalized scores aligned with
 * `documents` (documents the server left out score 0), or null when reranking is unavailable.
 */
export async function rerankScores(
  engine: RerankEngine | undefined,
  query: string,
  documents: string[],
  o: { timeoutMs?: number; signal?: AbortSignal; onError?: (err: unknown) => void } = {},
): Promise<number[] | null> {
  if (!engine || documents.length === 0) return null;
  const timeoutMs = o.timeoutMs ?? RERANK_ENGINE_DEFAULTS.timeoutMs;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(o.signal?.reason);
  o.signal?.addEventListener('abort', onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = await Promise.race([
      engine.rerank(query, documents, { topN: documents.length, signal: ctrl.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctrl.abort(new RerankError('rerank timed out'));
          reject(new RerankError(`rerank timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    const raw = new Array<number | undefined>(documents.length).fill(undefined);
    for (const r of results) {
      if (
        Number.isInteger(r.index) &&
        r.index >= 0 &&
        r.index < documents.length &&
        typeof r.score === 'number' &&
        Number.isFinite(r.score)
      ) {
        raw[r.index] = r.score;
      }
    }
    const present = raw.filter((x): x is number => x !== undefined);
    if (present.length === 0) return null;
    const norm = normalizeRerankScores(present);
    let k = 0;
    return raw.map((x) => (x === undefined ? 0 : norm[k++]!));
  } catch (err) {
    o.onError?.(err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
  }
}
