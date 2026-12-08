/**
 * mock-llm HTTP server (§7.2): an OpenAI + llama-server compatible engine for tests and dev.
 *
 * Routes (llama-server shapes): POST /v1/chat/completions (stream + non-stream, tool_calls and
 * reasoning_content deltas, response_format json_schema), POST /v1/embeddings, GET /v1/models,
 * GET /health (503 while loading), GET /slots, POST /slots/:id?action=save|restore|erase,
 * GET|POST /lora-adapters, GET /metrics. Test-control routes live under /__mock.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { type Context, Hono } from 'hono';
import { embedText, MOCK_EMBED_DIM, toBase64, wordTokens } from './embeddings.js';
import { FAULT_HEADER, FaultParseError, FaultQueue, parseFaults, planFaults } from './faults.js';
import { createRecorder, type RecorderOptions } from './record.js';
import {
  type ChatRequestBody,
  contentText,
  inspectRequest,
  loadBuiltinScenarios,
  loadScenarioDir,
  parseScenarios,
  type ResolvedStep,
  resolveSteps,
  Scenario,
  type ScenarioInput,
  selectScenario,
} from './scenarios.js';

export interface MockLlmOptions {
  /** Extra scenarios (take part in normal selection alongside the built-ins). */
  scenarios?: ScenarioInput[];
  /** Directories of scenario YAML to load. */
  scenarioDirs?: string[];
  /** Load the built-in scenarios from `scenarios/` (default true). */
  builtins?: boolean;
  /** Model alias reported by /v1/models and in responses (default 'core'). */
  model?: string;
  /** Embedding vector size (default 1024). */
  embedDim?: number;
  /** Streaming pace; 0 (default) streams as fast as possible. */
  tokensPerSecond?: number;
  /** Number of slots (`-np`, default 4). */
  slots?: number;
  /** Context per slot (default 131072). */
  ctxPerSlot?: number;
  /** LoRA adapters loaded at start (`--lora`), all scale 0 unless given. */
  loraAdapters?: { path: string; scale?: number }[];
  /**
   * Slot persistence (`--slot-save-path`): a directory persists saves as files, `true` (default)
   * keeps them in memory, `false` disables the slot actions (501 like llama-server without the flag).
   */
  slotSavePath?: string | boolean;
  /** Serve /metrics (`--metrics`, default true). */
  metrics?: boolean;
  /** Start in the loading state (/health → 503). */
  loading?: boolean;
  /** Record mode: proxy to a real engine and write scenario YAML (see record.ts). */
  record?: RecorderOptions;
}

export interface RecordedRequest {
  path: string;
  at: number;
  slot?: number;
  scenario?: string;
  body: ChatRequestBody;
}

export interface MockLlmServerHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface MockLlm {
  app: Hono;
  /** In-process fetch (no socket). */
  fetch(req: Request): Promise<Response>;
  /** Listen on a TCP port (0 or omitted → random free port). */
  listen(o?: { port?: number; host?: string }): Promise<MockLlmServerHandle>;
  setLoading(on: boolean): void;
  /** Queue a fault spec for the next `times` requests (optionally only under `path`). */
  injectFault(spec: string, times?: number, path?: string): void;
  addScenarios(list: ScenarioInput[] | string): void;
  /** Chat requests received (most recent last). */
  readonly requests: RecordedRequest[];
  /** Current LoRA adapter table. */
  adapters(): { id: number; path: string; scale: number }[];
  /**
   * Replace the LoRA adapter table (ids in list order), as if llama-server had been restarted with
   * these `--lora` flags. A fake supervisor calls this from `restartCore`.
   */
  loadAdapters(list: readonly { path: string; scale?: number }[]): void;
  /** Clear request log, queued faults, slot state and metrics (scenarios are kept). */
  reset(): void;
  /** Record mode: resolves once every recorded scenario has been written. */
  flushRecording(): Promise<void>;
}

interface SlotState {
  id: number;
  processing: boolean;
  idTask: number;
  prompt: string[];
  decoded: number;
}

interface Completion {
  reasoning: string;
  content: string;
  toolCalls: { id: string; name: string; args: string }[];
  finish: 'stop' | 'length' | 'tool_calls';
  completionTokens: number;
}

/** Simulated prefill speed used for `timings.prompt_ms` (not slept). */
const SIM_PREFILL_TPS = 1000;
const ARG_CHUNK_CHARS = 12;

/** Word-ish "tokens": each piece carries its leading whitespace so joining restores the text. */
export function pieces(text: string): string[] {
  return text.match(/\s*\S+|\s+/g) ?? [];
}

/** Rough token count used for usage numbers. */
export function countTokens(text: string): number {
  return pieces(text).length;
}

function renderPrompt(body: ChatRequestBody): string {
  const parts: string[] = [];
  if (body.tools?.length) parts.push(`<tools>${JSON.stringify(body.tools)}</tools>`);
  for (const m of body.messages) {
    let text = contentText(m.content);
    if (m.tool_calls?.length) text += JSON.stringify(m.tool_calls);
    parts.push(`<|${m.role}|> ${text}`);
  }
  return parts.join('\n');
}

function commonPrefix(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

const SLOT_FILENAME = /^[^/\\\0]{1,255}$/;
function validSlotFilename(name: unknown): name is string {
  return typeof name === 'string' && SLOT_FILENAME.test(name) && name !== '.' && name !== '..';
}

function errorBody(status: number, message: string) {
  const type =
    status === 503
      ? 'unavailable_error'
      : status === 501
        ? 'not_supported_error'
        : status === 404
          ? 'not_found_error'
          : status >= 500
            ? 'server_error'
            : 'invalid_request_error';
  return { error: { code: status, message, type } };
}

// biome-ignore lint/suspicious/noExplicitAny: Hono's status code typing is narrower than ours
const jsonError = (c: Context, status: number, message: string) => c.json(errorBody(status, message), status as any);

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

function buildCompletion(steps: ResolvedStep[], body: ChatRequestBody, idPrefix: string): Completion {
  const reasoningParts: string[] = [];
  const textParts: string[] = [];
  const toolCalls: Completion['toolCalls'] = [];
  for (const s of steps) {
    if (s.type === 'think') reasoningParts.push(s.text);
    else if (s.type === 'text') textParts.push(s.text);
    else if (s.type === 'json') textParts.push(JSON.stringify(s.value));
    else toolCalls.push({ id: s.id ?? `${idPrefix}_${toolCalls.length}`, name: s.name, args: s.args });
  }
  let reasoning = reasoningParts.join('\n');
  let content = textParts.join('\n\n');
  let finish: Completion['finish'] = toolCalls.length > 0 ? 'tool_calls' : 'stop';

  const stops = body.stop === undefined ? [] : Array.isArray(body.stop) ? body.stop : [body.stop];
  let cut = -1;
  for (const s of stops) {
    if (!s) continue;
    const i = content.indexOf(s);
    if (i >= 0 && (cut < 0 || i < cut)) cut = i;
  }
  if (cut >= 0) {
    content = content.slice(0, cut);
    toolCalls.length = 0;
    finish = 'stop';
  }

  const max = body.max_tokens ?? (body.n_predict !== undefined && body.n_predict >= 0 ? body.n_predict : undefined);
  const rp = pieces(reasoning);
  const cp = pieces(content);
  let argTokens = toolCalls.reduce((n, t) => n + Math.max(1, Math.ceil(t.args.length / ARG_CHUNK_CHARS)), 0);
  if (max !== undefined && rp.length + cp.length + argTokens > max) {
    const keepR = Math.min(rp.length, max);
    const keepC = Math.min(cp.length, max - keepR);
    reasoning = rp.slice(0, keepR).join('');
    content = cp.slice(0, keepC).join('');
    toolCalls.length = 0;
    argTokens = 0;
    finish = 'length';
    return { reasoning, content, toolCalls, finish, completionTokens: keepR + keepC };
  }
  return { reasoning, content, toolCalls, finish, completionTokens: rp.length + cp.length + argTokens };
}

export function createMockLlm(o: MockLlmOptions = {}): MockLlm {
  const model = o.model ?? 'core';
  const dim = o.embedDim ?? MOCK_EMBED_DIM;
  const nSlots = o.slots ?? 4;
  const nCtx = o.ctxPerSlot ?? 131_072;
  const defaultTps = o.tokensPerSecond ?? 0;
  const metricsEnabled = o.metrics ?? true;
  const slotSave = o.slotSavePath ?? true;
  if (typeof slotSave === 'string') mkdirSync(slotSave, { recursive: true });

  let scenarios: Scenario[] = [
    ...(o.builtins === false ? [] : loadBuiltinScenarios()),
    ...(o.scenarioDirs ?? []).flatMap((d) => loadScenarioDir(d)),
    ...(o.scenarios ?? []).map((s) => Scenario.parse(s)),
  ];
  // Later additions should win ties, so user scenarios beat built-ins at equal priority/specificity.
  const ordered = () => [...scenarios].reverse();

  let loading = o.loading ?? false;
  const faults = new FaultQueue();
  const requests: RecordedRequest[] = [];
  const savedSlots = new Map<string, string[]>();
  const adapters: { id: number; path: string; scale: number }[] = [];
  /** Replace the adapter table, as llama-server restarted with these `--lora` flags would have it. */
  const loadAdapters = (list: readonly { path: string; scale?: number }[]) => {
    adapters.length = 0;
    list.forEach((a, id) => {
      adapters.push({ id, path: a.path, scale: a.scale ?? 0 });
    });
  };
  loadAdapters(o.loraAdapters ?? []);
  let slots: SlotState[] = [];
  let taskSeq = 0;
  let completionSeq = 0;
  const metrics = {
    promptTokens: 0,
    promptSeconds: 0,
    predictedTokens: 0,
    predictedSeconds: 0,
    decodes: 0,
    processing: 0,
  };
  const resetSlots = () => {
    slots = Array.from({ length: nSlots }, (_, id) => ({ id, processing: false, idTask: -1, prompt: [], decoded: 0 }));
  };
  resetSlots();

  const recorder = o.record ? createRecorder(o.record) : undefined;

  const app = new Hono();

  // --- test control --------------------------------------------------------
  app.get('/__mock/requests', (c) => c.json(requests));
  app.post('/__mock/reset', (c) => {
    reset();
    return c.json({ ok: true });
  });
  app.post('/__mock/loading', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { on?: boolean };
    loading = body.on !== false;
    return c.json({ loading });
  });
  app.post('/__mock/faults', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { spec?: string; times?: number; path?: string };
    try {
      faults.push(String(body.spec ?? ''), body.times ?? 1, body.path);
    } catch (e) {
      return jsonError(c, 400, (e as Error).message);
    }
    return c.json({ queued: faults.size });
  });
  app.post('/__mock/scenarios', async (c) => {
    try {
      addScenarios(await c.req.text());
    } catch (e) {
      return jsonError(c, 400, (e as Error).message);
    }
    return c.json({ scenarios: scenarios.length });
  });

  // --- record mode: everything else goes to the upstream -------------------
  if (recorder) {
    app.all('*', (c) => recorder.handle(c.req.raw));
  }

  /** Common fault handling; returns a Response when the request must fail outright. */
  const preflight = (c: Context, scenarioFault?: string) => {
    const specs = [faults.take(c.req.path), c.req.header(FAULT_HEADER), scenarioFault].filter(Boolean).join(',');
    let plan: ReturnType<typeof planFaults>;
    try {
      plan = planFaults(parseFaults(specs));
    } catch (e) {
      if (e instanceof FaultParseError) return { error: jsonError(c, 400, e.message) };
      throw e;
    }
    if (loading || plan.loading) return { error: jsonError(c, 503, 'Loading model') };
    if (plan.status !== undefined) return { error: jsonError(c, plan.status, `mock fault: HTTP ${plan.status}`) };
    return { plan };
  };

  // --- health / models -------------------------------------------------------
  const health = (c: Context) => (loading ? jsonError(c, 503, 'Loading model') : c.json({ status: 'ok' }));
  app.get('/health', health);
  app.get('/v1/health', health);

  const models = (c: Context) =>
    c.json({
      object: 'list',
      data: [{ id: model, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'llamacpp' }],
    });
  app.get('/v1/models', models);
  app.get('/models', models);

  // --- chat completions ------------------------------------------------------
  const chat = async (c: Context) => {
    let body: ChatRequestBody;
    try {
      body = (await c.req.json()) as ChatRequestBody;
    } catch {
      return jsonError(c, 400, 'request body must be JSON');
    }
    if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonError(c, 400, "'messages' must be a non-empty array");
    }
    let slotId: number;
    if (typeof body.id_slot === 'number' && body.id_slot >= 0) {
      if (!Number.isInteger(body.id_slot) || body.id_slot >= nSlots) return jsonError(c, 400, 'invalid slot id');
      slotId = body.id_slot;
    } else {
      slotId = (slots.find((s) => !s.processing) ?? slots[0])!.id;
    }
    const ctx = inspectRequest(body, slotId);
    const scenario = selectScenario(ordered(), ctx);
    const pre = preflight(c, scenario?.fault);
    if ('error' in pre) return pre.error;
    const plan = pre.plan;

    const kwargs = body.chat_template_kwargs ?? {};
    const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined;
    const thinking = kwargs.enable_thinking !== false && effort !== 'none' && effort !== 'off';
    const steps = resolveSteps(scenario, ctx, { thinking, toolChoice: body.tool_choice, tools: body.tools });
    const seq = ++completionSeq;
    const completion = buildCompletion(steps, body, `call_${seq}`);
    if (body.reasoning_format === 'none' && completion.reasoning) {
      completion.content = `<think>\n${completion.reasoning}\n</think>\n\n${completion.content}`;
      completion.reasoning = '';
    }

    const slot = slots[slotId]!;
    const prompt = pieces(renderPrompt(body));
    const cacheN = body.cache_prompt === false ? 0 : commonPrefix(slot.prompt, prompt);
    requests.push({
      path: c.req.path,
      at: Date.now(),
      slot: slotId,
      ...(scenario ? { scenario: scenario.name } : {}),
      body,
    });

    const id = `chatcmpl-mock-${seq}`;
    const created = Math.floor(Date.now() / 1000);
    const tps = scenario?.tokens_per_second ?? defaultTps;
    const promptMs = ((prompt.length - cacheN) / SIM_PREFILL_TPS) * 1000;
    const started = Date.now();
    slot.processing = true;
    slot.idTask = ++taskSeq;
    metrics.processing++;
    let finished = false;
    const finish = (generated: number) => {
      if (finished) return;
      finished = true;
      slot.processing = false;
      slot.idTask = -1;
      slot.prompt = [...prompt, ...pieces(completion.reasoning + completion.content)];
      slot.decoded = generated;
      metrics.processing--;
      metrics.promptTokens += prompt.length - cacheN;
      metrics.promptSeconds += promptMs / 1000;
      metrics.predictedTokens += generated;
      metrics.predictedSeconds += Math.max(Date.now() - started, 1) / 1000;
      metrics.decodes += generated;
    };
    const timings = (generated: number) => {
      const predictedMs = Math.max(Date.now() - started, tps > 0 ? (generated / tps) * 1000 : 0, 0.001);
      return {
        cache_n: cacheN,
        prompt_n: prompt.length - cacheN,
        prompt_ms: promptMs,
        prompt_per_token_ms: prompt.length - cacheN > 0 ? promptMs / (prompt.length - cacheN) : 0,
        prompt_per_second: SIM_PREFILL_TPS,
        predicted_n: generated,
        predicted_ms: predictedMs,
        predicted_per_token_ms: generated > 0 ? predictedMs / generated : 0,
        predicted_per_second: generated > 0 ? (generated / predictedMs) * 1000 : 0,
      };
    };
    const usage = {
      prompt_tokens: prompt.length,
      completion_tokens: completion.completionTokens,
      total_tokens: prompt.length + completion.completionTokens,
      prompt_tokens_details: { cached_tokens: cacheN },
    };
    const headers: Record<string, string> = { 'x-mock-scenario': scenario?.name ?? '<fallback>' };

    if (!body.stream) {
      if (plan.slowMs > 0) await sleepMs(plan.slowMs);
      if (plan.disconnectAfter !== undefined) {
        finish(0);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('mock fault: disconnect'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json', ...headers } },
        );
      }
      finish(completion.completionTokens);
      const message: Record<string, unknown> = {
        role: 'assistant',
        content: completion.content === '' && completion.toolCalls.length > 0 ? null : completion.content,
      };
      if (completion.reasoning) message.reasoning_content = completion.reasoning;
      if (completion.toolCalls.length > 0) {
        message.tool_calls = completion.toolCalls.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: t.args },
        }));
      }
      return c.json(
        {
          id,
          object: 'chat.completion',
          created,
          model: body.model ?? model,
          system_fingerprint: 'mock-llm',
          choices: [{ index: 0, finish_reason: completion.finish, message }],
          usage,
          timings: timings(completion.completionTokens),
        },
        200,
        headers,
      );
    }

    // Streaming: precompute the delta sequence, then pace it out.
    const deltas: Record<string, unknown>[] = [{ role: 'assistant', content: null }];
    for (const p of pieces(completion.reasoning)) deltas.push({ reasoning_content: p });
    for (const p of pieces(completion.content)) deltas.push({ content: p });
    completion.toolCalls.forEach((t, index) => {
      deltas.push({
        tool_calls: [{ index, id: t.id, type: 'function', function: { name: t.name, arguments: '' } }],
      });
      for (let i = 0; i < t.args.length; i += ARG_CHUNK_CHARS) {
        deltas.push({ tool_calls: [{ index, function: { arguments: t.args.slice(i, i + ARG_CHUNK_CHARS) } }] });
      }
    });
    const includeUsage = body.stream_options?.include_usage === true;
    const signal = c.req.raw.signal;
    const enc = new TextEncoder();
    const frame = (obj: unknown) => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finishReason: string | null, extra?: Record<string, unknown>) => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model: body.model ?? model,
      system_fingerprint: 'mock-llm',
      choices: [{ index: 0, finish_reason: finishReason, delta }],
      ...extra,
    });
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let sent = 0;
        let generated = 0;
        try {
          for (const d of deltas) {
            if (cancelled || signal.aborted) break;
            if (plan.disconnectAfter !== undefined && sent >= plan.disconnectAfter) {
              finish(generated);
              controller.error(new Error('mock fault: disconnect'));
              return;
            }
            if (plan.slowMs > 0) await sleepMs(plan.slowMs);
            if (tps > 0 && sent > 0) await sleepMs(1000 / tps);
            else await yieldLoop();
            if (cancelled || signal.aborted) break;
            controller.enqueue(frame(chunk(d, null)));
            sent++;
            if (sent > 1) generated++;
          }
          if (cancelled || signal.aborted) {
            finish(generated);
            try {
              controller.close();
            } catch {
              // already closed by the consumer
            }
            return;
          }
          if (plan.disconnectAfter !== undefined && sent >= plan.disconnectAfter) {
            finish(generated);
            controller.error(new Error('mock fault: disconnect'));
            return;
          }
          generated = completion.completionTokens;
          finish(generated);
          controller.enqueue(frame(chunk({}, completion.finish, { timings: timings(generated) })));
          if (includeUsage) {
            controller.enqueue(
              frame({
                id,
                object: 'chat.completion.chunk',
                created,
                model: body.model ?? model,
                choices: [],
                usage,
                timings: timings(generated),
              }),
            );
          }
          controller.enqueue(enc.encode('data: [DONE]\n\n'));
          controller.close();
        } catch (e) {
          finish(generated);
          try {
            controller.error(e);
          } catch {
            // ignore
          }
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        ...headers,
      },
    });
  };
  app.post('/v1/chat/completions', chat);
  app.post('/chat/completions', chat);

  // --- embeddings --------------------------------------------------------------
  const embeddings = async (c: Context) => {
    const pre = preflight(c);
    if ('error' in pre) return pre.error;
    let body: { input?: unknown; model?: string; encoding_format?: string };
    try {
      body = await c.req.json();
    } catch {
      return jsonError(c, 400, 'request body must be JSON');
    }
    const input = body.input;
    const texts = typeof input === 'string' ? [input] : Array.isArray(input) ? input : undefined;
    if (!texts || texts.length === 0 || !texts.every((t) => typeof t === 'string')) {
      return jsonError(c, 400, "'input' must be a string or a non-empty array of strings");
    }
    if (pre.plan.slowMs > 0) await sleepMs(pre.plan.slowMs);
    const base64 = body.encoding_format === 'base64';
    let tokens = 0;
    const data = (texts as string[]).map((t, index) => {
      tokens += Math.max(1, wordTokens(t).length);
      const v = embedText(t, dim);
      return { object: 'embedding', index, embedding: base64 ? toBase64(v) : Array.from(v) };
    });
    return c.json({
      object: 'list',
      data,
      model: body.model ?? model,
      usage: { prompt_tokens: tokens, total_tokens: tokens },
    });
  };
  app.post('/v1/embeddings', embeddings);
  app.post('/embeddings', embeddings);

  // --- reranking (§4.6, llama-server --reranking) ------------------------------
  const rerank = async (c: Context) => {
    const pre = preflight(c);
    if ('error' in pre) return pre.error;
    let body: { query?: unknown; documents?: unknown; model?: string; top_n?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return jsonError(c, 400, 'request body must be JSON');
    }
    if (typeof body.query !== 'string' || !Array.isArray(body.documents)) {
      return jsonError(c, 400, "'query' (string) and 'documents' (string[]) are required");
    }
    const docs = body.documents;
    if (!docs.every((d) => typeof d === 'string')) {
      return jsonError(c, 400, "'documents' must be an array of strings");
    }
    if (pre.plan.slowMs > 0) await sleepMs(pre.plan.slowMs);
    const qv = embedText(body.query, dim);
    const scored = (docs as string[]).map((doc, index) => {
      const dv = embedText(doc, dim);
      let dot = 0;
      for (let i = 0; i < dim; i++) dot += (qv[i] ?? 0) * (dv[i] ?? 0);
      return { index, relevance_score: (dot + 1) / 2 };
    });
    scored.sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
    const topN =
      typeof body.top_n === 'number' && Number.isInteger(body.top_n) && body.top_n >= 0 ? body.top_n : scored.length;
    return c.json({
      model: body.model ?? 'rerank',
      results: scored.slice(0, topN),
    });
  };
  app.post('/v1/rerank', rerank);
  app.post('/rerank', rerank);

  // --- slots -------------------------------------------------------------------
  app.get('/slots', (c) => {
    if (c.req.query('fail_on_no_slot') && slots.every((s) => s.processing)) {
      return jsonError(c, 503, 'no slot available');
    }
    return c.json(
      slots.map((s) => ({
        id: s.id,
        id_task: s.idTask,
        n_ctx: nCtx,
        speculative: false,
        is_processing: s.processing,
        n_past: s.prompt.length,
        params: { n_predict: -1 },
        next_token: {
          has_next_token: s.processing,
          has_new_line: false,
          n_remain: -1,
          n_decoded: s.decoded,
          stopping_word: '',
        },
      })),
    );
  });

  app.post('/slots/:id', async (c) => {
    if (slotSave === false) return jsonError(c, 501, 'This server does not support slots action.');
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id < 0 || id >= nSlots) return jsonError(c, 400, 'Invalid slot ID');
    const slot = slots[id]!;
    const action = c.req.query('action');
    if (action === 'erase') {
      const n = slot.prompt.length;
      slot.prompt = [];
      return c.json({ id_slot: id, n_erased: n });
    }
    if (action !== 'save' && action !== 'restore') return jsonError(c, 400, 'Invalid action');
    const body = (await c.req.json().catch(() => ({}))) as { filename?: unknown };
    if (!validSlotFilename(body.filename)) return jsonError(c, 400, 'Invalid filename');
    const filename = body.filename;
    if (slot.processing) return jsonError(c, 503, 'slot is busy');
    const started = Date.now();
    if (action === 'save') {
      if (typeof slotSave === 'string') writeFileSync(join(slotSave, filename), JSON.stringify(slot.prompt));
      else savedSlots.set(filename, [...slot.prompt]);
      const bytes = Buffer.byteLength(JSON.stringify(slot.prompt));
      return c.json({
        id_slot: id,
        filename,
        n_saved: slot.prompt.length,
        n_written: bytes,
        timings: { save_ms: Date.now() - started },
      });
    }
    let restored: string[] | undefined;
    if (typeof slotSave === 'string') {
      try {
        restored = JSON.parse(readFileSync(join(slotSave, filename), 'utf8')) as string[];
      } catch {
        restored = undefined;
      }
    } else {
      restored = savedSlots.get(filename);
    }
    if (!restored)
      return jsonError(c, 400, 'Unable to restore slot, no available space in KV cache or invalid slot save file');
    slot.prompt = [...restored];
    return c.json({
      id_slot: id,
      filename,
      n_restored: restored.length,
      n_read: Buffer.byteLength(JSON.stringify(restored)),
      timings: { restore_ms: Date.now() - started },
    });
  });

  // --- LoRA adapters -----------------------------------------------------------
  app.get('/lora-adapters', (c) => c.json(adapters));
  app.post('/lora-adapters', async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown;
    if (!Array.isArray(body)) return jsonError(c, 400, 'request body must be an array of {id, scale}');
    const updates: { id: number; scale: number }[] = [];
    for (const entry of body) {
      const e = entry as { id?: unknown; scale?: unknown };
      if (typeof e.id !== 'number' || !Number.isInteger(e.id) || e.id < 0 || e.id >= adapters.length) {
        return jsonError(c, 400, `invalid adapter id ${JSON.stringify(e.id)}`);
      }
      if (typeof e.scale !== 'number' || !Number.isFinite(e.scale)) {
        return jsonError(c, 400, `invalid scale for adapter ${e.id}`);
      }
      updates.push({ id: e.id, scale: e.scale });
    }
    // llama-server semantics: adapters not mentioned are reset to scale 0.
    for (const a of adapters) a.scale = 0;
    for (const u of updates) adapters[u.id]!.scale = u.scale;
    return c.json({ success: true });
  });

  // --- metrics -----------------------------------------------------------------
  app.get('/metrics', (c) => {
    if (!metricsEnabled) return jsonError(c, 501, 'This server does not support metrics endpoint.');
    const promptTps = metrics.promptSeconds > 0 ? metrics.promptTokens / metrics.promptSeconds : 0;
    const predictedTps = metrics.predictedSeconds > 0 ? metrics.predictedTokens / metrics.predictedSeconds : 0;
    const lines = [
      ['prompt_tokens_total', 'counter', 'Number of prompt tokens processed.', metrics.promptTokens],
      ['prompt_seconds_total', 'counter', 'Prompt process time', metrics.promptSeconds],
      ['tokens_predicted_total', 'counter', 'Number of generation tokens processed.', metrics.predictedTokens],
      ['tokens_predicted_seconds_total', 'counter', 'Predict process time', metrics.predictedSeconds],
      ['n_decode_total', 'counter', 'Total number of llama_decode() calls', metrics.decodes],
      ['prompt_tokens_seconds', 'gauge', 'Average prompt throughput in tokens/s.', promptTps],
      ['predicted_tokens_seconds', 'gauge', 'Average generation throughput in tokens/s.', predictedTps],
      ['requests_processing', 'gauge', 'Number of requests processing.', metrics.processing],
      ['requests_deferred', 'gauge', 'Number of requests deferred.', 0],
    ] as const;
    const text = lines
      .map(
        ([name, type, help, value]) =>
          `# HELP llamacpp:${name} ${help}\n# TYPE llamacpp:${name} ${type}\nllamacpp:${name} ${value}`,
      )
      .join('\n');
    return c.text(`${text}\n`, 200, { 'content-type': 'text/plain; version=0.0.4' });
  });

  app.notFound((c) => jsonError(c, 404, 'File Not Found'));
  app.onError((err, c) => jsonError(c, 500, err.message));

  function addScenarios(list: ScenarioInput[] | string): void {
    const parsed = typeof list === 'string' ? parseScenarios(list, '<added>') : list.map((s) => Scenario.parse(s));
    scenarios = [...scenarios, ...parsed];
  }

  function reset(): void {
    requests.length = 0;
    faults.clear();
    savedSlots.clear();
    resetSlots();
    taskSeq = 0;
    Object.assign(metrics, {
      promptTokens: 0,
      promptSeconds: 0,
      predictedTokens: 0,
      predictedSeconds: 0,
      decodes: 0,
      processing: 0,
    });
    for (const a of adapters) a.scale = 0;
  }

  return {
    app,
    fetch: async (req) => app.fetch(req),
    listen({ port = 0, host = '127.0.0.1' } = {}) {
      return new Promise((resolve, reject) => {
        const server = serve({ fetch: app.fetch, port, hostname: host }, (info: AddressInfo) => {
          const url = `http://${host.includes(':') ? `[${host}]` : host}:${info.port}`;
          resolve({
            url,
            port: info.port,
            close: () =>
              new Promise<void>((res) => {
                const s = server as import('node:http').Server;
                s.close(() => res());
                s.closeAllConnections?.();
              }),
          });
        });
        server.once('error', reject);
      });
    },
    setLoading(on) {
      loading = on;
    },
    injectFault(spec, times = 1, path) {
      faults.push(spec, times, path);
    },
    addScenarios,
    requests,
    adapters: () => adapters.map((a) => ({ ...a })),
    loadAdapters,
    reset,
    flushRecording: () => recorder?.flush() ?? Promise.resolve(),
  };
}
