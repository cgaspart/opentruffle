/**
 * OpenAI-compatible chat client shared by the llama-server and Gufo engines (§3.2, §4.1).
 *
 * It normalises the wire format into `ChatChunk`s: `reasoning_content` → thinking, `content` →
 * text, `tool_calls` deltas → tool_call_delta (plus one complete `tool_call` per call once the
 * stream ends), `usage`/`timings` → usage, and a final `done`. Aborting the signal closes the HTTP
 * request (llama-server then stops generating) and the stream ends with `done{abort}`. A dropped
 * connection mid-stream raises `EngineError{code:'disconnected'}` (the agent maps it to fence_lost).
 *
 * Long generations: a non-streaming completion only receives response headers once generation
 * finishes, and a queued request can sit silently for a long time. Node's global fetch would fail
 * those after undici's 300 s header/body timeouts, so the default transport is undici's fetch with
 * an Agent whose header/body timeouts are disabled (configurable through `requestTimeoutMs`).
 */
import { sleep } from '@opentruffle/kernel';
import type {
  ChatChunk,
  ChatEngine,
  ChatRequest,
  ChatResult,
  EngineHealth,
  FinishReason,
  InferenceDeps,
  SlotId,
  ToolCall,
  Usage,
} from '@opentruffle/shared';
import { Agent, fetch as undiciFetch } from 'undici';

export type EngineErrorCode =
  /** HTTP 503 "Loading model": the engine is up but still loading weights. */
  | 'loading'
  /** Connection refused/reset before a response: the engine is down or restarting. */
  | 'unavailable'
  /** The connection dropped mid-response. */
  | 'disconnected'
  /** Non-2xx response. */
  | 'http'
  /** The response could not be parsed (or structured output was not valid JSON). */
  | 'bad_response'
  /** The engine does not support the operation (e.g. LoRA on Gufo). */
  | 'unsupported';

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly status?: number;
  /** Whether retrying later can succeed (loading, unavailable, disconnected, 5xx). */
  readonly retryable: boolean;
  /** Raw text, for bad_response errors. */
  readonly text?: string;

  constructor(code: EngineErrorCode, message: string, o: { status?: number; cause?: unknown; text?: string } = {}) {
    super(message, o.cause === undefined ? undefined : { cause: o.cause });
    this.name = 'EngineError';
    this.code = code;
    if (o.status !== undefined) this.status = o.status;
    if (o.text !== undefined) this.text = o.text;
    this.retryable = code === 'loading' || code === 'unavailable' || code === 'disconnected' || (o.status ?? 0) >= 500;
  }
}

export interface RequestShapeOptions {
  slot?: SlotId;
  stream: boolean;
  model?: string;
}

/** Engine-specific request mapping (slot pinning, reasoning controls, LoRA). */
export interface EngineFlavor {
  readonly name: string;
  body(req: ChatRequest, o: RequestShapeOptions): Record<string, unknown>;
}

export interface OpenAIEngineOptions extends InferenceDeps {
  baseUrl: string;
  model?: string;
  /** Request mapping; defaults to plain OpenAI chat completions. */
  flavor?: EngineFlavor;
  /** Retries for loading/unavailable before any output (default 2). */
  retries?: number;
  /** First retry delay in ms; doubles each attempt (default 1000). */
  retryDelayMs?: number;
  /** Timeout for health checks (default 5000 ms). */
  healthTimeoutMs?: number;
  headers?: Record<string, string>;
  /**
   * Header and body timeout of the default transport in ms (default 0 = none: a completion may
   * legitimately take longer than 5 minutes). Ignored when `fetch` is injected.
   */
  requestTimeoutMs?: number;
}

const agents = new Map<number, Agent>();

/**
 * undici fetch with an Agent whose header/body timeouts are `timeoutMs` (0 disables them). Agents
 * are shared per timeout so every engine client reuses the same keep-alive pool.
 */
export function engineFetch(timeoutMs = 0): typeof fetch {
  let agent = agents.get(timeoutMs);
  if (!agent) {
    agent = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs, connectTimeout: 10_000 });
    agents.set(timeoutMs, agent);
  }
  const dispatcher = agent;
  return ((input: string | URL | Request, init?: RequestInit) =>
    undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher,
    })) as unknown as typeof fetch;
}

/** Error codes meaning the connection was never established, so nothing reached the engine. */
const CONNECT_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** The first string `code` along an error's `cause` chain (undici wraps socket errors). */
export function errorCode(e: unknown): string | undefined {
  for (let cur = e, depth = 0; cur && depth < 5; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Whether a fetch rejection happened before the request reached the engine. Errors without a code
 * (plain "fetch failed") count as connection failures; header/body timeouts, resets and socket
 * closes do not, because the engine may already be generating.
 */
export function isConnectFailure(e: unknown): boolean {
  const code = errorCode(e);
  return code === undefined || CONNECT_FAILURE_CODES.has(code);
}

/** The fields every OpenAI-compatible server accepts. */
export function baseRequestBody(req: ChatRequest, o: RequestShapeOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { messages: req.messages, stream: o.stream };
  const model = req.model ?? o.model;
  if (model) body.model = model;
  if (o.stream) body.stream_options = { include_usage: true };
  const copy = [
    'tools',
    'tool_choice',
    'temperature',
    'top_p',
    'top_k',
    'max_tokens',
    'stop',
    'seed',
    'response_format',
    'logprobs',
    'top_logprobs',
  ] as const;
  for (const k of copy) if (req[k] !== undefined) body[k] = req[k];
  return body;
}

export const openAIFlavor: EngineFlavor = {
  name: 'openai',
  body(req, o) {
    const body = baseRequestBody(req, o);
    if (req.reasoning) body.reasoning_effort = req.reasoning.effort === 'off' ? 'none' : req.reasoning.effort;
    return body;
  },
};

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

/** Join a base URL and a path without doubling slashes. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** Yield each SSE `data:` payload (multi-line data joined with \n). */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line === '') {
          if (data.length > 0) yield data.join('\n');
          data = [];
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
        // comments (":") and other fields (event:, id:) are ignored
        nl = buf.indexOf('\n');
      }
    }
    buf += decoder.decode();
    if (buf.startsWith('data:')) data.push(buf.slice(5).replace(/^ /, ''));
    if (data.length > 0) yield data.join('\n');
  } finally {
    // Closing early (consumer break, abort) cancels the response body, which closes the request.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}
interface WireTimings {
  cache_n?: number;
  prompt_n?: number;
  prompt_ms?: number;
  predicted_n?: number;
  predicted_ms?: number;
}

/** Map OpenAI `usage` and llama-server `timings` into our Usage. */
export function mapUsage(u?: WireUsage, t?: WireTimings): Usage | undefined {
  if (!u && !t) return undefined;
  const prompt = u?.prompt_tokens ?? (t ? (t.prompt_n ?? 0) + (t.cache_n ?? 0) : 0);
  const usage: Usage = {
    prompt_tokens: Math.round(prompt),
    completion_tokens: Math.round(u?.completion_tokens ?? t?.predicted_n ?? 0),
  };
  const cached = u?.prompt_tokens_details?.cached_tokens ?? t?.cache_n;
  if (cached !== undefined) usage.cached_tokens = Math.round(cached);
  if (t?.prompt_ms !== undefined) usage.prefill_ms = t.prompt_ms;
  if (t?.predicted_ms !== undefined) usage.decode_ms = t.predicted_ms;
  return usage;
}

export function mapFinish(reason: unknown, hasToolCalls: boolean): FinishReason {
  switch (reason) {
    case 'length':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'stop':
    case 'eos':
    case 'end_turn':
    case 'content_filter':
      return hasToolCalls ? 'tool_calls' : 'stop';
    default:
      return hasToolCalls ? 'tool_calls' : 'stop';
  }
}

let callSeq = 0;
const genCallId = (index: number) => `call_${Date.now().toString(36)}_${index}_${(++callSeq).toString(36)}`;

/** Strip `<think>…</think>` and Markdown code fences around a JSON answer, then parse it. */
export function parseJsonAnswer(text: string): unknown {
  let t = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fence) t = fence[1] as string;
  return JSON.parse(t);
}

async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof j.error === 'string') return j.error;
    return j.error?.message ?? j.message ?? (text || res.statusText);
  } catch {
    return text || res.statusText;
  }
}

function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (e instanceof Error && e.name === 'AbortError');
}

/** Extract inline `<think>...</think>` segments from text when no structured reasoning_content is present. */
function splitInlineThink(text: string): { thinking: string; text: string } {
  const thinkParts: string[] = [];
  const cleaned = text.replace(/<think>([\s\S]*?)<\/think>/g, (_m, inner: string) => {
    if (inner) thinkParts.push(inner);
    return '';
  });
  return { thinking: thinkParts.join(''), text: cleaned };
}

/** Incremental `<think>...</think>` splitter for streaming deltas. */
function createThinkSplitter() {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  let inThink = false;
  let buf = '';
  const push = (chunk: string): { type: 'thinking' | 'text'; delta: string }[] => {
    buf += chunk;
    const out: { type: 'thinking' | 'text'; delta: string }[] = [];
    for (;;) {
      const tag = inThink ? CLOSE : OPEN;
      const idx = buf.indexOf(tag);
      if (idx >= 0) {
        if (idx > 0) out.push({ type: inThink ? 'thinking' : 'text', delta: buf.slice(0, idx) });
        buf = buf.slice(idx + tag.length);
        inThink = !inThink;
        continue;
      }
      // Keep a trailing prefix that might be the start of the tag.
      let hold = 0;
      for (let len = Math.min(tag.length - 1, buf.length); len > 0; len--) {
        if (buf.endsWith(tag.slice(0, len))) {
          hold = len;
          break;
        }
      }
      const emitLen = buf.length - hold;
      if (emitLen > 0) {
        out.push({ type: inThink ? 'thinking' : 'text', delta: buf.slice(0, emitLen) });
        buf = buf.slice(emitLen);
      }
      break;
    }
    return out;
  };
  const flush = (): { type: 'thinking' | 'text'; delta: string }[] => {
    if (!buf) return [];
    const rest = buf;
    buf = '';
    return [{ type: inThink ? 'thinking' : 'text', delta: rest }];
  };
  return { push, flush };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface OpenAICompatClient {
  readonly baseUrl: string;
  readonly flavor: EngineFlavor;
  chat(req: ChatRequest, o?: { signal?: AbortSignal; slot?: SlotId }): AsyncIterable<ChatChunk>;
  complete(req: ChatRequest, o?: { signal?: AbortSignal; slot?: SlotId }): Promise<ChatResult>;
  health(): Promise<EngineHealth>;
  /** Raw request against the engine (relative path), with retries for loading/unavailable. */
  request(path: string, init?: RequestInit & { retries?: number }): Promise<Response>;
}

export function createOpenAICompatClient(o: OpenAIEngineOptions): OpenAICompatClient {
  const doFetch = o.fetch ?? engineFetch(o.requestTimeoutMs ?? 0);
  const flavor = o.flavor ?? openAIFlavor;
  const retries = o.retries ?? 2;
  const retryDelay = o.retryDelayMs ?? 1000;
  const log = o.log.child({ engine: flavor.name, url: o.baseUrl });

  async function request(path: string, init: RequestInit & { retries?: number } = {}): Promise<Response> {
    const max = init.retries ?? retries;
    const signal = init.signal ?? undefined;
    const method = (init.method ?? 'GET').toUpperCase();
    const idempotent = method === 'GET' || method === 'HEAD';
    for (let attempt = 0; ; attempt++) {
      let res: Response | undefined;
      let err: EngineError;
      try {
        res = await doFetch(joinUrl(o.baseUrl, path), {
          ...init,
          headers: { 'content-type': 'application/json', ...o.headers, ...(init.headers as Record<string, string>) },
        });
      } catch (e) {
        if (isAbort(e, signal)) throw signal?.reason ?? e;
        if (!idempotent && !isConnectFailure(e)) {
          // The request may have reached the engine (header/body timeout, reset mid-request):
          // retrying a POST would run the whole generation again.
          throw new EngineError(
            'disconnected',
            `${method} ${path} failed after reaching ${o.baseUrl} (${errorCode(e) ?? 'unknown'}): ${(e as Error).message}`,
            { cause: e },
          );
        }
        err = new EngineError('unavailable', `engine unreachable at ${o.baseUrl}: ${(e as Error).message}`, {
          cause: e,
        });
      }
      if (res) {
        if (res.status !== 503) return res;
        err = new EngineError('loading', `engine not ready: ${await errorMessage(res)}`, { status: 503 });
      }
      if (attempt >= max) throw err!;
      const delay = retryDelay * 2 ** attempt;
      log.debug('engine request retry', { path, attempt: attempt + 1, delay, reason: err!.message });
      await sleep(o.clock, delay, signal);
    }
  }

  async function post(req: ChatRequest, stream: boolean, opt: { signal?: AbortSignal; slot?: SlotId }) {
    const body = flavor.body(req, {
      stream,
      ...(opt.slot !== undefined ? { slot: opt.slot } : {}),
      ...(o.model ? { model: o.model } : {}),
    });
    const res = await request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(body),
      ...(opt.signal ? { signal: opt.signal } : {}),
      ...(stream ? { headers: { accept: 'text/event-stream' } } : {}),
    });
    if (!res.ok) {
      throw new EngineError('http', `chat completion failed (${res.status}): ${await errorMessage(res)}`, {
        status: res.status,
      });
    }
    return res;
  }

  async function* chat(req: ChatRequest, opt: { signal?: AbortSignal; slot?: SlotId } = {}): AsyncGenerator<ChatChunk> {
    const signal = opt.signal;
    if (signal?.aborted) {
      yield { type: 'done', finish_reason: 'abort' };
      return;
    }
    let res: Response;
    try {
      res = await post(req, true, opt);
    } catch (e) {
      if (isAbort(e, signal)) {
        yield { type: 'done', finish_reason: 'abort' };
        return;
      }
      throw e;
    }
    if (!res.body) throw new EngineError('bad_response', 'streaming response has no body');

    const calls = new Map<number, { id: string; name: string; args: string }>();
    const thinkSplitter = createThinkSplitter();
    let sawStructuredThinking = false;
    let finish: unknown;
    let usage: Usage | undefined;
    let sawDone = false;
    try {
      for await (const data of readSse(res.body)) {
        if (data === '[DONE]') {
          sawDone = true;
          break;
        }
        let obj: {
          error?: { message?: string; code?: number | string } | string;
          choices?: { delta?: Record<string, unknown>; finish_reason?: string | null }[];
          usage?: WireUsage;
          timings?: WireTimings;
        };
        try {
          obj = JSON.parse(data);
        } catch (e) {
          throw new EngineError('bad_response', `invalid SSE payload: ${data.slice(0, 200)}`, { cause: e });
        }
        if (obj.error) {
          const msg = typeof obj.error === 'string' ? obj.error : (obj.error.message ?? 'engine error');
          const rawCode = typeof obj.error === 'object' ? obj.error.code : undefined;
          const status = typeof rawCode === 'number' ? rawCode : undefined;
          throw new EngineError('http', `engine error mid-stream: ${msg}`, status !== undefined ? { status } : {});
        }
        const choice = obj.choices?.[0];
        const delta = choice?.delta;
        if (delta) {
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            // Text the splitter still holds back (a "<" that might have opened a tag) goes out
            // first: once reasoning is structured the splitter is bypassed and would never flush it.
            if (!sawStructuredThinking) for (const part of thinkSplitter.flush()) yield part;
            sawStructuredThinking = true;
            yield { type: 'thinking', delta: delta.reasoning_content };
          }
          if (typeof delta.content === 'string' && delta.content) {
            if (sawStructuredThinking) {
              yield { type: 'text', delta: delta.content };
            } else {
              for (const part of thinkSplitter.push(delta.content)) yield part;
            }
          }
          const tcs = delta.tool_calls as
            | { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
            | undefined;
          for (const tc of tcs ?? []) {
            const index = tc.index ?? 0;
            let cur = calls.get(index);
            if (!cur) {
              cur = { id: tc.id ?? '', name: '', args: '' };
              calls.set(index, cur);
            }
            if (tc.id && !cur.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            const argsDelta = tc.function?.arguments ?? '';
            cur.args += argsDelta;
            yield {
              type: 'tool_call_delta',
              index,
              ...(tc.id ? { id: tc.id } : {}),
              ...(tc.function?.name ? { name: tc.function.name } : {}),
              args_delta: argsDelta,
            };
          }
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
        const u = mapUsage(obj.usage, obj.timings);
        if (u) usage = { ...usage, ...u };
      }
    } catch (e) {
      if (isAbort(e, signal)) {
        yield { type: 'done', finish_reason: 'abort' };
        return;
      }
      if (e instanceof EngineError) throw e;
      throw new EngineError('disconnected', `engine stream dropped: ${(e as Error).message}`, { cause: e });
    }
    if (!sawStructuredThinking) {
      for (const part of thinkSplitter.flush()) yield part;
    }
    if (signal?.aborted) {
      yield { type: 'done', finish_reason: 'abort' };
      return;
    }
    if (finish === undefined && !sawDone) {
      throw new EngineError('disconnected', 'engine stream ended without a finish reason');
    }
    // finish_reason=length means generation stopped mid-turn: any tool call may be cut off, so
    // none is reported as complete (the deltas were already streamed) and the turn ends `length`.
    const truncated = finish === 'length';
    if (truncated && calls.size > 0) {
      log.warn('dropping tool calls cut off by finish_reason=length', { calls: calls.size });
    }
    const ordered = truncated ? [] : [...calls.entries()].sort((a, b) => a[0] - b[0]);
    for (const [index, c] of ordered) {
      const call: ToolCall = {
        id: c.id || genCallId(index),
        type: 'function',
        function: { name: c.name, arguments: c.args },
      };
      yield { type: 'tool_call', index, call };
    }
    if (usage) yield { type: 'usage', usage };
    yield { type: 'done', finish_reason: mapFinish(finish, ordered.length > 0) };
  }

  async function complete(req: ChatRequest, opt: { signal?: AbortSignal; slot?: SlotId } = {}): Promise<ChatResult> {
    const res = await post(req, false, opt);
    const raw = await res.text().catch((e: unknown) => {
      if (isAbort(e, opt.signal)) throw opt.signal?.reason ?? e;
      throw new EngineError('disconnected', `engine response dropped: ${(e as Error).message}`, { cause: e });
    });
    let obj: {
      error?: { message?: string; code?: number | string } | string;
      choices?: {
        finish_reason?: string;
        message?: { content?: string | null; reasoning_content?: string; tool_calls?: ToolCall[] };
      }[];
      usage?: WireUsage;
      timings?: WireTimings;
    };
    try {
      obj = JSON.parse(raw);
    } catch (e) {
      throw new EngineError('bad_response', `invalid completion JSON: ${raw.slice(0, 200)}`, { cause: e, text: raw });
    }
    if (obj.error) {
      const msg = typeof obj.error === 'string' ? obj.error : (obj.error.message ?? 'engine error');
      const rawCode = typeof obj.error === 'object' ? obj.error.code : undefined;
      const status = typeof rawCode === 'number' ? rawCode : undefined;
      throw new EngineError('http', `engine error: ${msg}`, status !== undefined ? { status } : {});
    }
    const choice = obj.choices?.[0];
    if (!choice?.message) throw new EngineError('bad_response', 'completion has no message', { text: raw });
    const msg = choice.message;
    // As in chat(): tool calls of a turn cut off by the token limit are never reported complete.
    const truncated = choice.finish_reason === 'length';
    if (truncated && (msg.tool_calls?.length ?? 0) > 0) {
      log.warn('dropping tool calls cut off by finish_reason=length', { calls: msg.tool_calls?.length });
    }
    const toolCalls: ToolCall[] = (truncated ? [] : (msg.tool_calls ?? [])).map((c, i) => ({
      id: c.id || genCallId(i),
      type: 'function',
      function: { name: c.function?.name ?? '', arguments: c.function?.arguments ?? '' },
    }));
    const rawText = msg.content ?? '';
    const inline = !msg.reasoning_content && rawText.includes('<think>') ? splitInlineThink(rawText) : null;
    const text = inline ? inline.text : rawText;
    const result: ChatResult = {
      text,
      tool_calls: toolCalls,
      finish_reason: mapFinish(choice.finish_reason, toolCalls.length > 0),
    };
    const thinking = msg.reasoning_content || inline?.thinking;
    if (thinking) result.thinking = thinking;
    const usage = mapUsage(obj.usage, obj.timings);
    if (usage) result.usage = usage;
    const rf = req.response_format?.type;
    if ((rf === 'json_schema' || rf === 'json_object') && toolCalls.length === 0) {
      if (result.finish_reason === 'length') {
        throw new EngineError('bad_response', 'structured output was truncated (finish_reason=length)', { text });
      }
      try {
        result.json = parseJsonAnswer(text);
      } catch (e) {
        throw new EngineError('bad_response', `structured output is not valid JSON: ${text.slice(0, 200)}`, {
          cause: e,
          text,
        });
      }
    }
    return result;
  }

  async function health(): Promise<EngineHealth> {
    const checked_at = o.clock.now();
    try {
      const res = await doFetch(joinUrl(o.baseUrl, '/health'), {
        signal: AbortSignal.timeout(o.healthTimeoutMs ?? 5000),
      });
      if (res.ok) {
        await res.body?.cancel();
        return { status: 'ok', checked_at };
      }
      const detail = await errorMessage(res);
      if (res.status === 503) return { status: 'loading', detail, checked_at };
      return { status: 'error', detail: `HTTP ${res.status}: ${detail}`, checked_at };
    } catch (e) {
      return { status: 'down', detail: (e as Error).message, checked_at };
    }
  }

  return {
    baseUrl: o.baseUrl,
    flavor,
    chat: (req, opt) => chat(req, opt),
    complete,
    health,
    request,
  };
}

/**
 * A ChatEngine for any OpenAI-compatible server without llama-server extensions: slot saves are
 * no-ops, restores report a miss, and only all-zero LoRA scales are accepted.
 */
export function createOpenAIChatEngine(o: OpenAIEngineOptions): ChatEngine {
  const client = createOpenAICompatClient(o);
  return {
    chat: client.chat,
    complete: client.complete,
    health: client.health,
    async saveSlot() {},
    async restoreSlot() {
      return false;
    },
    async setAdapterScales(scales) {
      if (scales.some((s) => s.scale !== 0)) {
        throw new EngineError('unsupported', `${client.flavor.name} engine does not serve LoRA adapters`);
      }
    },
  };
}

/** Collect a chat stream into a ChatResult (handy for callers that want streaming transport only). */
export async function collectChat(stream: AsyncIterable<ChatChunk>): Promise<ChatResult> {
  let text = '';
  let thinking = '';
  const calls: ToolCall[] = [];
  let usage: Usage | undefined;
  let finish: FinishReason = 'stop';
  for await (const c of stream) {
    if (c.type === 'text') text += c.delta;
    else if (c.type === 'thinking') thinking += c.delta;
    else if (c.type === 'tool_call') calls.push(c.call);
    else if (c.type === 'usage') usage = c.usage;
    else if (c.type === 'done') finish = c.finish_reason;
  }
  return {
    text,
    ...(thinking ? { thinking } : {}),
    tool_calls: calls,
    finish_reason: finish,
    ...(usage ? { usage } : {}),
  };
}
