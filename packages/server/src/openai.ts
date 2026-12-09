import { GUFO_MODELS, PROFILES } from '@opentruffle/inference';
import {
  type DreamApi,
  type EngineProfile,
  type Logger,
  OPENAI_ALIAS_PREFIX,
  type OpenAIModelsResponse,
  type OtConfig,
  openaiRoutes,
  SLOTS,
} from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import type { AuthEnv } from './auth/index.js';
import { errorResponse, HttpError, OPENAI_CHAT_MAX_BYTES, readJson } from './http-util.js';

export interface OpenAiProxyDeps {
  config: OtConfig;
  /** The profile the engines run now (llama-server or Gufo, and its URL). */
  profile: () => EngineProfile;
  dream: () => Pick<DreamApi, 'status' | 'noteActivity'> | undefined;
  log: Logger;
  fetch?: typeof fetch;
  now: () => number;
  /** Model id reported by /v1/models (default `core`). */
  modelAlias?: string;
}

const R = openaiRoutes;
/** Request headers forwarded to the engine (never the caller's API key or cookies). */
const FORWARD = ['accept', 'content-type'];
/** Response headers passed back. */
const PASS_BACK = ['content-type', 'cache-control'];

const join = (base: string, path: string) => `${base.replace(/\/+$/, '')}${path}`;

const DATA_IMAGE_URL = /^data:image\/(png|jpeg|gif|bmp|webp);base64,[A-Za-z0-9+/=\r\n]+$/i;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Reject non-`data:image/(png|jpeg|gif|bmp|webp);base64,...` image URLs so callers cannot trigger
 * engine-side SSRF or local file reads (N-HI-3).
 */
export function validateChatImages(body: Record<string, unknown>): void {
  const messages = body.messages;
  if (!Array.isArray(messages)) return;
  for (const msg of messages) {
    if (!isPlainObject(msg) || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!isPlainObject(part)) continue;
      if (part.type === 'image_url' || 'image_url' in part) {
        const img = part.image_url;
        const url = typeof img === 'string' ? img : isPlainObject(img) ? img.url : undefined;
        if (typeof url !== 'string' || !DATA_IMAGE_URL.test(url)) {
          throw new HttpError(
            400,
            'invalid_image_url',
            'image_url must be a base64 data:image/(png|jpeg|gif|bmp|webp) URL',
          );
        }
      }
    }
  }
}

/**
 * Map the if2 `reasoning: {enabled}` extension onto the active engine's controls: llama-server's
 * chat template kwargs (`enable_thinking`) or Gufo's `reasoning_effort`. Strips engine-internal
 * controls (`id_slot`, `slot_id`, `chat_template`, `lora`, `loras`) and guards `chat_template_kwargs`.
 */
export function engineChatBody(
  body: Record<string, unknown>,
  o: { engine: 'llamacpp' | 'gufo'; model: string },
): Record<string, unknown> {
  const {
    reasoning,
    id_slot: _slot,
    slot_id: _slotId,
    chat_template: _tpl,
    lora: _lora,
    loras: _loras,
    chat_template_kwargs: rawKwargs,
    ...rest
  } = body as {
    reasoning?: { enabled: boolean };
    id_slot?: unknown;
    slot_id?: unknown;
    chat_template?: unknown;
    lora?: unknown;
    loras?: unknown;
    chat_template_kwargs?: unknown;
  };
  const safeKwargs = isPlainObject(rawKwargs) ? rawKwargs : undefined;
  const out: Record<string, unknown> = {
    ...rest,
    ...(safeKwargs ? { chat_template_kwargs: safeKwargs } : {}),
    model: o.model,
  };
  if (o.engine === 'llamacpp') {
    // External callers share the worker slot; Main and Bulletin keep their KV caches.
    out.id_slot = SLOTS.worker;
    if (reasoning) {
      out.chat_template_kwargs = { ...(safeKwargs ?? {}), enable_thinking: reasoning.enabled };
    }
  } else if (reasoning) {
    out.reasoning_effort = reasoning.enabled
      ? ((rest as { reasoning_effort?: string }).reasoning_effort ?? 'medium')
      : 'none';
  }
  return out;
}

/**
 * The OpenAI-compatible endpoints (§3.4, scope `infer`) at `/v1` and the `/if2/v1` alias: chat
 * completions (streaming, tools, images) are proxied to the core engine, embeddings to the embed
 * engine. While Dream trains, the engines are down: 503 with Retry-After.
 */
export function openaiRoutesApp(d: OpenAiProxyDeps): Hono<AuthEnv> {
  const doFetch = d.fetch ?? globalThis.fetch.bind(globalThis);
  const alias = d.modelAlias ?? 'core';
  const v1 = new Hono<AuthEnv>();

  const training = (): Response | null => {
    const s = d.dream()?.status();
    if (s?.current?.status !== 'training') return null;
    const wait = s.back_by ? Math.max(60, Math.ceil((s.back_by - d.now()) / 1000)) : 600;
    return errorResponse(
      503,
      'dreaming',
      'the engines are down while Dream trains',
      { back_by: s.back_by },
      {
        'retry-after': String(wait),
      },
    );
  };

  const forward = async (c: Context<AuthEnv>, url: string, body: unknown): Promise<Response> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    for (const h of FORWARD) {
      const v = c.req.header(h);
      if (v && h !== 'content-type') headers[h] = v;
    }
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: c.req.raw.signal,
      });
    } catch (err) {
      if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
      d.log.warn('engine unreachable', { url, err });
      return errorResponse(503, 'engine_unavailable', 'the engine is not reachable; it may be starting');
    }
    const out = new Headers();
    for (const h of PASS_BACK) {
      const v = res.headers.get(h);
      if (v) out.set(h, v);
    }
    if (out.get('content-type')?.includes('text/event-stream')) {
      out.set('cache-control', 'no-store, no-transform');
      out.set('x-accel-buffering', 'no');
    }
    return new Response(res.body, { status: res.status, headers: out });
  };

  v1.get(R['GET /v1/models'].path, (c) => {
    const created = Math.floor(d.now() / 1000);
    const body: OpenAIModelsResponse = {
      object: 'list',
      data: [
        { id: alias, object: 'model', created, owned_by: 'opentruffle' },
        { id: 'embed', object: 'model', created, owned_by: 'opentruffle' },
      ],
    };
    return c.json(body);
  });

  v1.post(R['POST /v1/chat/completions'].path, async (c) => {
    const body = await readJson(c, R['POST /v1/chat/completions'].body, OPENAI_CHAT_MAX_BYTES);
    validateChatImages(body);
    if (body.chat_template_kwargs !== undefined && !isPlainObject(body.chat_template_kwargs)) {
      throw new HttpError(400, 'validation_error', 'chat_template_kwargs must be a JSON object');
    }
    d.dream()?.noteActivity('v1', d.now());
    const busy = training();
    if (busy) return busy;
    const profile = d.profile();
    const engine = PROFILES[profile].engine;
    const base = engine === 'gufo' ? d.config.engines.gufo_url : d.config.engines.core_url;
    const model = engine === 'gufo' ? (GUFO_MODELS[profile] ?? alias) : alias;
    return forward(c, join(base, '/v1/chat/completions'), engineChatBody(body, { engine, model }));
  });

  v1.post(R['POST /v1/embeddings'].path, async (c) => {
    const body = await readJson(c, R['POST /v1/embeddings'].body);
    d.dream()?.noteActivity('v1', d.now());
    const busy = training();
    if (busy) return busy;
    return forward(c, join(d.config.engines.embed_url, '/v1/embeddings'), { ...body, model: 'embed' });
  });

  const app = new Hono<AuthEnv>();
  app.route('/', v1);
  app.route(OPENAI_ALIAS_PREFIX, v1);
  return app;
}
