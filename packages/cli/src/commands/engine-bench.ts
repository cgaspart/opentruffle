import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelManifest } from '@opentruffle/shared';
import { errorMessage } from '../exit.js';
import { parseSse } from '../http/sse.js';

/**
 * Engine measurements for `ot doctor` (§6.1 step 12): prefill and decode speed on a fixed prompt,
 * the KV cache + compute buffer size the core engine allocated, and a tool-call canary.
 */

const SECTION_TOPICS = [
  'the quarterly maintenance of the greenhouse irrigation system',
  'the migration of the household photo archive to the new storage box',
  'the planning of a three-day cycling trip along the river valley',
  'the comparison of two electricity tariffs for the coming winter',
  'the inventory of the pantry and the weekly grocery plan',
  'the renovation schedule for the attic insulation and windows',
];

/** A fixed, deterministic prompt of roughly 2,500 tokens. */
export function benchmarkPrompt(): string {
  const parts: string[] = ['Below is a long internal report. Read it carefully.\n'];
  for (let i = 0; i < 48; i++) {
    const topic = SECTION_TOPICS[i % SECTION_TOPICS.length]!;
    parts.push(
      `Section ${i + 1}. This part covers ${topic}. The team recorded ${(i * 37) % 101} observations, ` +
        `${(i * 13) % 17} open questions and ${(i * 7) % 11} decisions. The main risk noted was a delay of ` +
        `${(i % 5) + 1} weeks, mitigated by ordering parts early and by checking the budget every ${(i % 3) + 1} weeks.`,
    );
  }
  parts.push('\nSummarise the report above in three short sentences.');
  return parts.join('\n');
}

export interface BenchResult {
  model: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  ttft_ms: number | null;
  prefill_tok_s: number | null;
  decode_tok_s: number | null;
  /** 'engine' when the engine reported its own timings (llama-server `timings`), else 'wall_clock'. */
  method: 'engine' | 'wall_clock';
}

interface ChunkJson {
  choices?: { delta?: { content?: string | null; reasoning_content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  timings?: { prompt_per_second?: number; predicted_per_second?: number; prompt_n?: number; predicted_n?: number };
}

export async function engineModel(fetchFn: typeof fetch, baseUrl: string, signal: AbortSignal): Promise<string> {
  try {
    const r = await fetchFn(`${baseUrl}/v1/models`, { signal });
    if (r.ok) {
      const j = (await r.json()) as { data?: { id?: string }[] };
      const id = j.data?.[0]?.id;
      if (id) return id;
    }
  } catch (err) {
    if (signal.aborted) throw err;
  }
  return 'core';
}

/** Stream one completion of the fixed prompt and measure prefill and decode speed. */
export async function runBenchmark(
  fetchFn: typeof fetch,
  baseUrl: string,
  o: { signal: AbortSignal; now: () => number; maxTokens?: number },
): Promise<BenchResult> {
  const model = await engineModel(fetchFn, baseUrl, o.signal);
  const t0 = o.now();
  const res = await fetchFn(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: benchmarkPrompt() }],
      max_tokens: o.maxTokens ?? 128,
      temperature: 0,
      stream: true,
      stream_options: { include_usage: true },
      // llama-server: measure a cold prefill, no reasoning.
      cache_prompt: false,
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: o.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} from ${baseUrl}/v1/chat/completions: ${(await res.text()).slice(0, 200)}`);
  }
  let tFirst: number | null = null;
  let tLast = t0;
  let usage: ChunkJson['usage'] = null;
  let timings: ChunkJson['timings'];
  let deltas = 0;
  for await (const frame of parseSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
    if (frame.data === '[DONE]') break;
    let j: ChunkJson;
    try {
      j = JSON.parse(frame.data) as ChunkJson;
    } catch {
      continue;
    }
    const d = j.choices?.[0]?.delta;
    if (d && (d.content || d.reasoning_content)) {
      const t = o.now();
      tFirst ??= t;
      tLast = t;
      deltas++;
    }
    if (j.usage) usage = j.usage;
    if (j.timings) timings = j.timings;
  }
  const promptTokens = usage?.prompt_tokens ?? timings?.prompt_n ?? null;
  const completionTokens = usage?.completion_tokens ?? timings?.predicted_n ?? (deltas || null);
  const ttft = tFirst === null ? null : tFirst - t0;
  if (timings?.prompt_per_second && timings.predicted_per_second) {
    return {
      model,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      ttft_ms: ttft,
      prefill_tok_s: round(timings.prompt_per_second),
      decode_tok_s: round(timings.predicted_per_second),
      method: 'engine',
    };
  }
  const prefill = promptTokens && ttft && ttft > 0 ? promptTokens / (ttft / 1000) : null;
  const decodeMs = tFirst === null ? 0 : tLast - tFirst;
  const decode =
    completionTokens && completionTokens > 1 && decodeMs > 0 ? (completionTokens - 1) / (decodeMs / 1000) : null;
  return {
    model,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    ttft_ms: ttft,
    prefill_tok_s: prefill === null ? null : round(prefill),
    decode_tok_s: decode === null ? null : round(decode),
    method: 'wall_clock',
  };
}

const round = (n: number) => Math.round(n * 10) / 10;

export const CANARY_TOOL = {
  type: 'function',
  function: {
    name: 'add_numbers',
    description: 'Add two integers and return the sum.',
    parameters: {
      type: 'object',
      properties: { a: { type: 'integer' }, b: { type: 'integer' } },
      required: ['a', 'b'],
    },
  },
} as const;

/** Ask for a tool call with fixed arguments; ok only if the engine returns exactly that call. */
export async function toolCallCanary(
  fetchFn: typeof fetch,
  baseUrl: string,
  o: { signal: AbortSignal; model?: string },
): Promise<{ ok: boolean; detail: string }> {
  const model = o.model ?? (await engineModel(fetchFn, baseUrl, o.signal));
  const res = await fetchFn(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: 'You are a precise assistant. Use the tools you are given.' },
        { role: 'user', content: 'Use the add_numbers tool to add 17 and 25.' },
      ],
      tools: [CANARY_TOOL],
      tool_choice: 'auto',
      temperature: 0,
      max_tokens: 256,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: o.signal,
  });
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
  const j = (await res.json()) as {
    choices?: { message?: { tool_calls?: { function?: { name?: string; arguments?: string } }[]; content?: string } }[];
  };
  const call = j.choices?.[0]?.message?.tool_calls?.[0]?.function;
  if (!call) {
    const text = j.choices?.[0]?.message?.content ?? '';
    return { ok: false, detail: `no tool call; answered: ${text.slice(0, 120) || '(empty)'}` };
  }
  if (call.name !== 'add_numbers') return { ok: false, detail: `called ${call.name} instead of add_numbers` };
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(call.arguments ?? '{}') as Record<string, unknown>;
  } catch (err) {
    return { ok: false, detail: `arguments are not JSON: ${errorMessage(err)}` };
  }
  const nums = [Number(args.a), Number(args.b)].sort((x, y) => x - y);
  if (nums[0] !== 17 || nums[1] !== 25) return { ok: false, detail: `wrong arguments ${call.arguments}` };
  return { ok: true, detail: `add_numbers(${call.arguments})` };
}

// ---------------------------------------------------------------------------
// KV cache + compute memory (§2.4: the installer lowers -c above 16 GB)
// ---------------------------------------------------------------------------

export interface BufferLine {
  kind: 'KV' | 'RS' | 'compute';
  device: string;
  bytes: number;
}

const BUFFER_RE = /(\S+)\s+(KV|RS|compute) buffer size\s*=\s*([\d.]+)\s*MiB/;
/** Lines llama-server logs once per start, most specific first. */
const START_MARKERS = [/(^|\s)build: \d+/, /main: loading model/, /llama_model_loader: loaded meta data/];

/**
 * Sum the device-side KV cache, recurrent-state and compute buffers llama.cpp logged at its last
 * start (host/CPU buffers are excluded: they do not count against GTT).
 */
export function parseLlamaBuffers(log: string): { bytes: number; buffers: BufferLine[] } | null {
  const lines = log.split(/\r?\n/);
  let start = 0;
  for (const marker of START_MARKERS) {
    const i = lines.findLastIndex((l) => marker.test(l));
    if (i >= 0) {
      start = i;
      break;
    }
  }
  const buffers: BufferLine[] = [];
  for (const line of lines.slice(start)) {
    const m = BUFFER_RE.exec(line);
    if (!m) continue;
    const device = m[1]!.replace(/:$/, '');
    if (/cpu|host/i.test(device)) continue;
    buffers.push({ kind: m[2] as BufferLine['kind'], device, bytes: Math.round(Number(m[3]) * 1024 * 1024) });
  }
  if (!buffers.some((b) => b.kind === 'KV' || b.kind === 'RS')) return null;
  return { bytes: buffers.reduce((s, b) => s + b.bytes, 0), buffers };
}

/** GTT in use, from amdgpu's sysfs counters (max across cards), or null. */
export function readGttUsed(sysRoot: string): number | null {
  const base = join(sysRoot, 'sys/class/drm');
  if (!existsSync(base)) return null;
  let best: number | null = null;
  for (const card of readdirSync(base)) {
    if (!/^card\d+$/.test(card)) continue;
    const f = join(base, card, 'device/mem_info_gtt_used');
    if (!existsSync(f)) continue;
    const n = Number(readFileSync(f, 'utf8').trim());
    if (Number.isFinite(n)) best = Math.max(best ?? 0, n);
  }
  return best;
}

/** Bytes of the GGUF weights the GPU engines load (core quant, mmproj, embed, reranker). */
export function gpuWeightBytes(
  manifest: ModelManifest | null,
  quantDir: string | undefined,
  modelsDir: string,
): number {
  if (!manifest) return 0;
  let total = 0;
  for (const f of manifest.files) {
    if (f.role === 'core' && quantDir && f.local_path.includes(`/${quantDir}/`)) total += f.bytes;
    else if (f.role === 'mmproj' || f.role === 'embed') total += f.bytes;
  }
  const rerankDir = join(modelsDir, 'rerank');
  if (existsSync(rerankDir)) {
    for (const f of readdirSync(rerankDir)) if (f.endsWith('.gguf')) total += statSync(join(rerankDir, f)).size;
  }
  return total;
}
