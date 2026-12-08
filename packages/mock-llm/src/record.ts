/**
 * Record mode (§7.2): `MOCK_RECORD=<upstream>` turns mock-llm into a transparent proxy in front of
 * a real engine. Every chat completion is passed through unchanged (streaming included) and also
 * converted into a scenario appended to a YAML file, so real tool-call formats can be captured
 * and replayed by the mock.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { type ChatRequestBody, inspectRequest, type ScenarioInput, type ScenarioStep } from './scenarios.js';

export interface RecorderOptions {
  /** Base URL of the real engine, e.g. http://127.0.0.1:7301 */
  upstream: string;
  /** YAML file the recorded scenarios are appended to. */
  outFile: string;
  fetch?: typeof fetch;
  /** Called after each scenario is written. */
  onRecorded?: (s: ScenarioInput) => void;
}

export interface Recorder {
  handle(req: Request): Promise<Response>;
  /**
   * Resolves when every pending write has finished; rejects with the write failures since the
   * previous flush (later appends still run).
   */
  flush(): Promise<void>;
}

interface Captured {
  reasoning: string;
  content: string;
  toolCalls: { id?: string; name: string; args: string }[];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Parse one recorded SSE body into the assistant turn it described. */
export function parseSseCompletion(sse: string): Captured {
  const out: Captured = { reasoning: '', content: '', toolCalls: [] };
  const byIndex = new Map<number, { id?: string; name: string; args: string }>();
  for (const line of sse.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let obj: { choices?: { delta?: Record<string, unknown> }[] };
    try {
      obj = JSON.parse(data);
    } catch {
      continue;
    }
    const delta = obj.choices?.[0]?.delta;
    if (!delta) continue;
    if (typeof delta.reasoning_content === 'string') out.reasoning += delta.reasoning_content;
    if (typeof delta.content === 'string') out.content += delta.content;
    const calls = delta.tool_calls as
      | { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
      | undefined;
    for (const tc of calls ?? []) {
      const idx = tc.index ?? 0;
      const cur = byIndex.get(idx) ?? { name: '', args: '' };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      byIndex.set(idx, cur);
    }
  }
  out.toolCalls = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return out;
}

/** Parse a non-streaming chat completion body. */
export function parseJsonCompletion(json: unknown): Captured {
  const msg = (json as { choices?: { message?: Record<string, unknown> }[] })?.choices?.[0]?.message ?? {};
  const calls = (msg.tool_calls as { id?: string; function?: { name?: string; arguments?: string } }[]) ?? [];
  return {
    reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '',
    content: typeof msg.content === 'string' ? msg.content : '',
    toolCalls: calls.map((c) => ({
      ...(c.id ? { id: c.id } : {}),
      name: c.function?.name ?? '',
      args: c.function?.arguments ?? '',
    })),
  };
}

/** Build a replayable scenario from a request and the captured response. */
export function scenarioFromExchange(body: ChatRequestBody, captured: Captured, name: string): ScenarioInput {
  const ctx = inspectRequest(body, typeof body.id_slot === 'number' && body.id_slot >= 0 ? body.id_slot : undefined);
  const match: NonNullable<ScenarioInput['match']> = {};
  const userHead = ctx.lastUser.trim().slice(0, 120);
  if (userHead) match.last_user_regex = `^\\s*${escapeRegex(userHead)}`;
  match.has_tool_result = ctx.hasToolResult;
  if (ctx.lastToolName) match.last_tool_name = ctx.lastToolName;
  if (ctx.toolNames.length > 0) match.tool_names_include = ctx.toolNames;
  if (ctx.responseFormat !== 'text') match.response_format = ctx.responseFormat;

  const steps: ScenarioStep[] = [];
  if (captured.reasoning) steps.push({ think: captured.reasoning });
  if (ctx.responseFormat !== 'text') {
    let value: unknown = captured.content;
    try {
      value = JSON.parse(captured.content);
    } catch {
      // keep the raw text; the replay will still return it verbatim as JSON text
    }
    steps.push({ json: value });
  } else if (captured.content) {
    steps.push({ text: captured.content });
  }
  for (const tc of captured.toolCalls) {
    let args: unknown = tc.args;
    try {
      args = tc.args ? JSON.parse(tc.args) : {};
    } catch {
      // malformed upstream arguments are recorded verbatim
    }
    steps.push({ tool_call: { name: tc.name, args, ...(tc.id ? { id: tc.id } : {}) } });
  }
  if (steps.length === 0) steps.push({ text: '' });
  // Recorded scenarios should beat the generic built-ins for the exact same prompt.
  return { name, description: 'recorded by mock-llm record mode', priority: 10, match, steps };
}

export function createRecorder(o: RecorderOptions): Recorder {
  const doFetch = o.fetch ?? fetch;
  const parsedUpstream = new URL(o.upstream);
  if (parsedUpstream.protocol !== 'http:' && parsedUpstream.protocol !== 'https:') {
    throw new RangeError(`mock-llm recorder upstream must be http(s): ${o.upstream}`);
  }
  const upstream = o.upstream.replace(/\/+$/, '');
  let chain: Promise<void> = Promise.resolve();
  let seq = 0;

  /** Write failures since the last flush(); each write is isolated so one failure never blocks the next. */
  let failures: Error[] = [];

  const write = (s: ScenarioInput) => {
    mkdirSync(dirname(o.outFile), { recursive: true });
    let list: unknown[] = [];
    if (existsSync(o.outFile)) {
      const doc = parseYaml(readFileSync(o.outFile, 'utf8')) as unknown;
      if (Array.isArray(doc)) list = doc;
      else if (doc && typeof doc === 'object' && Array.isArray((doc as { scenarios?: unknown[] }).scenarios)) {
        list = (doc as { scenarios: unknown[] }).scenarios;
      } else if (doc) {
        list = [doc];
      }
    }
    list.push(s);
    const tmp = `${o.outFile}.tmp-${process.pid}-${seq}`;
    writeFileSync(tmp, stringifyYaml(list, { lineWidth: 0 }), { mode: 0o600 });
    renameSync(tmp, o.outFile);
    o.onRecorded?.(s);
  };

  const append = (s: ScenarioInput): void => {
    chain = chain
      .then(() => write(s))
      .catch((e: unknown) => {
        const err = e instanceof Error ? e : new Error(String(e));
        failures.push(err);
        process.stderr.write(`mock-llm record: could not append scenario ${s.name} to ${o.outFile}: ${err.message}\n`);
      });
  };

  /** Wait for pending writes; rejects (once) with the failures since the previous flush. */
  const flush = async (): Promise<void> => {
    await chain;
    if (failures.length === 0) return;
    const errs = failures;
    failures = [];
    throw errs.length === 1
      ? errs[0]
      : new AggregateError(errs, `${errs.length} recorded scenarios could not be written to ${o.outFile}`);
  };

  const STRIP_HEADERS = [
    'host',
    'content-length',
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'cookie',
  ];

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const target = `${upstream}${url.pathname}${url.search}`;
    const isChat = req.method === 'POST' && /\/chat\/completions$/.test(url.pathname);
    const bodyText = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
    const headers = new Headers(req.headers);
    for (const h of STRIP_HEADERS) headers.delete(h);
    const res = await doFetch(target, {
      method: req.method,
      headers,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
      signal: req.signal,
    });
    if (!isChat || !res.ok || !bodyText || !res.body) return res;

    let body: ChatRequestBody;
    try {
      body = JSON.parse(bodyText) as ChatRequestBody;
    } catch {
      return res;
    }
    const name = `recorded-${Date.now()}-${++seq}`;
    const passHeaders = new Headers(res.headers);
    passHeaders.delete('content-length');
    passHeaders.delete('content-encoding');
    const decoder = new TextDecoder();
    let text = '';
    const tee = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        text += decoder.decode(chunk, { stream: true });
        controller.enqueue(chunk);
      },
      flush() {
        text += decoder.decode();
        let scenario: ScenarioInput;
        try {
          const captured = body.stream ? parseSseCompletion(text) : parseJsonCompletion(JSON.parse(text));
          scenario = scenarioFromExchange(body, captured, name);
        } catch (e) {
          // Never break the proxied response because a capture could not be converted.
          process.stderr.write(`mock-llm record: could not convert ${name}: ${(e as Error).message}\n`);
          return;
        }
        append(scenario);
      },
    });
    return new Response(res.body.pipeThrough(tee), { status: res.status, headers: passHeaders });
  };

  return { handle, flush };
}
