/**
 * RerankEngine client for `llama-server --reranking` serving `mxbai-rerank-large-v2` on :7307
 * (§2.4, §4.6). Bounded error reads, finite-score validation, and per-request timeout.
 */
import {
  type CreateRerankEngine,
  type EngineHealth,
  type InferenceDeps,
  RERANK_ENGINE_DEFAULTS,
  type RerankEngine,
  type RerankResult,
} from '@opentruffle/shared';
import { createOpenAICompatClient, EngineError } from './engine-openai.js';

export interface RerankEngineOptions extends InferenceDeps {
  baseUrl: string;
  model?: string;
  timeoutMs?: number;
  maxDocChars?: number;
  retries?: number;
}

export interface RerankEngineClient extends RerankEngine {
  health(): Promise<EngineHealth>;
}

export function createRerankEngineClient(o: RerankEngineOptions): RerankEngineClient {
  const timeoutMs = o.timeoutMs ?? RERANK_ENGINE_DEFAULTS.timeoutMs;
  const maxDocChars = o.maxDocChars ?? 2000;
  const client = createOpenAICompatClient({
    ...o,
    retries: o.retries ?? 0,
    requestTimeoutMs: timeoutMs,
  });

  return {
    async rerank(query, documents, opt = {}) {
      if (documents.length === 0) return [];
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = opt.signal ? AbortSignal.any([opt.signal, timeout]) : timeout;
      const res = await client.request('/v1/rerank', {
        method: 'POST',
        body: JSON.stringify({
          model: o.model ?? RERANK_ENGINE_DEFAULTS.alias,
          query,
          documents: documents.map((d) => d.slice(0, maxDocChars)),
          top_n: opt.topN ?? documents.length,
        }),
        signal,
        retries: 0,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new EngineError('http', `rerank failed (${res.status}): ${text.slice(0, 200)}`, { status: res.status });
      }
      let body: { results?: { index?: unknown; relevance_score?: unknown; score?: unknown }[] };
      try {
        body = (await res.json()) as typeof body;
      } catch (e) {
        throw new EngineError('bad_response', 'rerank response is not JSON', { cause: e });
      }
      if (!Array.isArray(body.results)) {
        throw new EngineError('bad_response', 'rerank response has no results array');
      }
      const out: RerankResult[] = [];
      for (const r of body.results) {
        const score = r.relevance_score ?? r.score;
        if (
          typeof r.index !== 'number' ||
          !Number.isInteger(r.index) ||
          r.index < 0 ||
          r.index >= documents.length ||
          typeof score !== 'number' ||
          !Number.isFinite(score)
        ) {
          throw new EngineError('bad_response', `rerank response has an invalid entry: ${JSON.stringify(r)}`);
        }
        out.push({ index: r.index, score });
      }
      return out;
    },
    health: client.health,
  };
}

export const createRerankEngine: CreateRerankEngine = (deps) => createRerankEngineClient(deps);
