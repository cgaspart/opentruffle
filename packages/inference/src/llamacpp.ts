/**
 * llama-server engine (§2.4): the ChatEngine for the `standard`/`lean` profiles, plus the exact
 * launch arguments for the core and embedding servers. The deploy scripts (Chunk 15) and the
 * supervisor share these generators so the flags never drift from §2.4.
 */
import { posix as posixPath } from 'node:path';
import {
  type ChatEngine,
  type ChatRequest,
  CORE_ENGINE_DEFAULTS,
  EMBED_ENGINE_DEFAULTS,
  type InferenceDeps,
  PORTS,
  RERANK_ENGINE_DEFAULTS,
  type SlotId,
  type SlotState,
} from '@opentruffle/shared';
import {
  baseRequestBody,
  createOpenAICompatClient,
  EngineError,
  type EngineFlavor,
  type OpenAIEngineOptions,
} from './engine-openai.js';

// ---------------------------------------------------------------------------
// Request mapping
// ---------------------------------------------------------------------------

/**
 * `chat_template_kwargs` sent for a request's reasoning effort. Exported so Dream can record the
 * exact kwargs the model saw (shared/dream.ts ChatTemplateKwargs). No effort → template defaults.
 */
export function chatTemplateKwargs(req: Pick<ChatRequest, 'reasoning'>): Record<string, unknown> {
  const effort = req.reasoning?.effort;
  if (effort === undefined) return {};
  if (effort === 'off') return { enable_thinking: false };
  return { enable_thinking: true, reasoning_effort: effort };
}

/**
 * A JSON schema llama-server's grammar converter accepts. It rejects boolean `false` schemas, and
 * Zod writes every fixed-length tuple as `prefixItems` + `items: false`, so one such tool schema
 * fails the whole request. The converter already treats a bare `prefixItems` as an exact tuple, so
 * dropping that `items: false` keeps the meaning.
 */
export function llamaCppSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(llamaCppSchema);
  if (schema === null || typeof schema !== 'object') return schema;
  const isTuple = Array.isArray((schema as { prefixItems?: unknown }).prefixItems);
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([k, v]) => !(isTuple && k === 'items' && v === false))
      .map(([k, v]) => [k, llamaCppSchema(v)]),
  );
}

export const llamaCppFlavor: EngineFlavor = {
  name: 'llamacpp',
  body(req, o) {
    const body = baseRequestBody(req, o);
    if (body.tools !== undefined) body.tools = llamaCppSchema(body.tools);
    if (body.response_format !== undefined) body.response_format = llamaCppSchema(body.response_format);
    if (o.slot !== undefined) body.id_slot = o.slot;
    body.cache_prompt = req.cache_prompt ?? true;
    if (req.lora) body.lora = req.lora;
    const kwargs = chatTemplateKwargs(req);
    if (Object.keys(kwargs).length > 0) body.chat_template_kwargs = kwargs;
    return body;
  },
};

/** Slot save file name for a logical name (llama-server rejects path separators). */
export function slotFilename(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  if (!safe) throw new RangeError('slot save name must not be empty');
  return safe.endsWith('.bin') ? safe : `${safe}.bin`;
}

/** Parse Prometheus text exposition into `{metric: value}` (labels dropped, last sample wins). */
export function parsePrometheus(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l || l.startsWith('#')) continue;
    const m = /^([A-Za-z_:][\w:]*)(?:\{[^}]*\})?\s+(\S+)/.exec(l);
    if (!m) continue;
    const v = Number(m[2]);
    if (Number.isFinite(v)) out[m[1] as string] = v;
  }
  return out;
}

/**
 * Derive prefill and decode tok/s from llama-server / Gufo Prometheus samples.
 *
 * Newer llama-server builds reset `prompt_tokens_seconds` / `predicted_tokens_seconds` gauges to
 * 0 while idle, even after thousands of tokens were processed. Prefer the cumulative counters
 * (`*_tokens_total / *_seconds_total`) when positive, fall back to a positive gauge when counters
 * are absent, and omit rates that have no positive measurement yet (so the UI shows "—").
 */
export function extractThroughput(raw: Record<string, number>): { prefill?: number; decode?: number } {
  const rate = (tokensKey: string, secondsKey: string, gaugeKey: string): number | undefined => {
    const tokens = raw[tokensKey];
    const seconds = raw[secondsKey];
    if (tokens !== undefined && seconds !== undefined && tokens > 0 && seconds > 0) {
      const avg = tokens / seconds;
      if (Number.isFinite(avg) && avg > 0) return avg;
    }
    const gauge = raw[gaugeKey];
    if (gauge !== undefined && Number.isFinite(gauge) && gauge > 0) return gauge;
    return undefined;
  };
  const prefill = rate(
    'llamacpp:prompt_tokens_total',
    'llamacpp:prompt_seconds_total',
    'llamacpp:prompt_tokens_seconds',
  );
  const decode = rate(
    'llamacpp:tokens_predicted_total',
    'llamacpp:tokens_predicted_seconds_total',
    'llamacpp:predicted_tokens_seconds',
  );
  return { ...(prefill !== undefined ? { prefill } : {}), ...(decode !== undefined ? { decode } : {}) };
}

export interface LlamaCppEngine extends ChatEngine {
  readonly baseUrl: string;
  /** GET /slots mapped to SlotState (slots outside 0–3 are dropped). */
  slots(): Promise<SlotState[]>;
  /** GET /lora-adapters. */
  adapters(): Promise<{ id: number; path: string; scale: number }[]>;
  /** GET /metrics: average prefill/decode tok/s plus every raw sample. */
  metrics(): Promise<{ prefill?: number; decode?: number; raw: Record<string, number> }>;
  eraseSlot(slot: SlotId): Promise<void>;
}

export type LlamaCppEngineOptions = Omit<OpenAIEngineOptions, 'flavor'>;

export function createLlamaCppEngine(o: LlamaCppEngineOptions): LlamaCppEngine {
  const client = createOpenAICompatClient({ ...o, flavor: llamaCppFlavor });
  const log = o.log.child({ engine: 'llamacpp' });

  const slotAction = (slot: SlotId, action: 'save' | 'restore' | 'erase', filename?: string) =>
    client.request(`/slots/${slot}?action=${action}`, {
      method: 'POST',
      body: JSON.stringify(filename ? { filename } : {}),
      retries: 0,
    });

  const json = async <T>(path: string): Promise<T> => {
    const res = await client.request(path, { retries: 0 });
    if (!res.ok) throw new EngineError('http', `GET ${path} failed (${res.status})`, { status: res.status });
    return (await res.json()) as T;
  };

  return {
    baseUrl: o.baseUrl,
    chat: client.chat,
    complete: client.complete,
    health: client.health,

    async saveSlot(slot, name) {
      const res = await slotAction(slot, 'save', slotFilename(name));
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new EngineError('http', `slot ${slot} save "${name}" failed (${res.status}): ${text}`, {
          status: res.status,
        });
      }
      await res.body?.cancel();
    },

    async restoreSlot(slot, name) {
      const res = await slotAction(slot, 'restore', slotFilename(name));
      if (res.ok) {
        await res.body?.cancel();
        return true;
      }
      const text = await res.text().catch(() => '');
      // 400/404: no such save (or incompatible); 501: server started without --slot-save-path.
      if (res.status === 400 || res.status === 404 || res.status === 501) {
        log.debug('slot restore miss', { slot, name, status: res.status, detail: text });
        return false;
      }
      throw new EngineError('http', `slot ${slot} restore "${name}" failed (${res.status}): ${text}`, {
        status: res.status,
      });
    },

    async eraseSlot(slot) {
      const res = await slotAction(slot, 'erase');
      if (!res.ok && res.status !== 501) {
        throw new EngineError('http', `slot ${slot} erase failed (${res.status})`, { status: res.status });
      }
      await res.body?.cancel();
    },

    async setAdapterScales(scales) {
      for (const s of scales) {
        if (!Number.isInteger(s.id) || s.id < 0 || !Number.isFinite(s.scale)) {
          throw new RangeError(`invalid LoRA adapter scale entry: ${JSON.stringify(s)}`);
        }
      }
      const res = await client.request('/lora-adapters', {
        method: 'POST',
        body: JSON.stringify(scales.map((s) => ({ id: s.id, scale: s.scale }))),
        retries: 0,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new EngineError('http', `setting LoRA scales failed (${res.status}): ${text}`, { status: res.status });
      }
      await res.body?.cancel();
    },

    async slots() {
      const raw = await json<{ id: number; is_processing?: boolean; n_ctx?: number; n_past?: number }[]>('/slots');
      return raw
        .filter((s) => Number.isInteger(s.id) && s.id >= 0 && s.id <= 3)
        .map((s) => ({
          id: s.id as SlotId,
          busy: Boolean(s.is_processing),
          ...(s.n_ctx !== undefined ? { n_ctx: s.n_ctx } : {}),
          ...(s.n_past !== undefined ? { n_past: s.n_past } : {}),
        }));
    },

    async adapters() {
      return json<{ id: number; path: string; scale: number }[]>('/lora-adapters');
    },

    async metrics() {
      const res = await client.request('/metrics', { retries: 0 });
      if (!res.ok) throw new EngineError('http', `GET /metrics failed (${res.status})`, { status: res.status });
      const raw = parsePrometheus(await res.text());
      return { ...extractThroughput(raw), raw };
    },
  };
}

export const createLlamaCppChatEngine = (deps: InferenceDeps & { baseUrl: string; model?: string }) =>
  createLlamaCppEngine(deps);

// ---------------------------------------------------------------------------
// Launch arguments (§2.4)
// ---------------------------------------------------------------------------

/** Mount points inside the engine containers (§2.4 volumes). */
export const CONTAINER_PATHS = {
  models: '/models',
  adapters: '/adapters',
  slotCache: '/cache/slots',
} as const;

export interface CoreArgsInput {
  /** Container path of the first GGUF split. */
  modelPath: string;
  /** Container path of the vision projector. */
  mmprojPath: string;
  /** `-c` (default CORE_ENGINE_DEFAULTS.ctxTotal; the installer may lower it to ctxTotalReduced). */
  ctxTotal?: number;
  /** `-np` (default 4). */
  parallel?: number;
  port?: number;
  host?: string;
  slotSavePath?: string;
  /** OT_LORA_ARGS (see loraArgs). */
  lora?: string[];
}

/** The exact `llama-server` argv (without the binary) for `ot-llm-core` (§2.4). */
export function coreEngineArgs(i: CoreArgsInput): string[] {
  const d = CORE_ENGINE_DEFAULTS;
  // biome-ignore format: keep one line per §2.4 line
  return [
    '--host', i.host ?? '0.0.0.0', '--port', String(i.port ?? PORTS.llmCore), '--alias', d.alias,
    '-m', i.modelPath,
    '--mmproj', i.mmprojPath,
    '-ot', 'per_layer_token_embd=CPU',
    '-ngl', '999', '-fa', 'on', '--load-mode', 'none', '--jinja',
    '-c', String(i.ctxTotal ?? d.ctxTotal), '-np', String(i.parallel ?? d.parallel),
    '-b', String(d.batch), '-ub', String(d.ubatch),
    '--spec-type', 'draft-mtp', '--spec-draft-n-max', String(d.specDraftNMax),
    '--cache-reuse', String(d.cacheReuse),
    '--slot-save-path', i.slotSavePath ?? CONTAINER_PATHS.slotCache,
    '--reasoning-format', d.reasoningFormat,
    '--metrics', '--slots',
    ...(i.lora ?? []),
  ];
}

export interface EmbedArgsInput {
  /** Container path of the embedding GGUF (default /models/embed/<EMBED_ENGINE_DEFAULTS.filename>). */
  modelPath?: string;
  port?: number;
  host?: string;
}

/** The exact `llama-server` argv for `ot-llm-embed` (§2.4). */
export function embedEngineArgs(i: EmbedArgsInput = {}): string[] {
  const d = EMBED_ENGINE_DEFAULTS;
  // biome-ignore format: keep one line per §2.4 line
  return [
    '--host', i.host ?? '0.0.0.0', '--port', String(i.port ?? PORTS.llmEmbed), '--alias', d.alias,
    '-m', i.modelPath ?? `${CONTAINER_PATHS.models}/embed/${d.filename}`,
    '--embedding', '--pooling', d.pooling, '-ngl', '999', '-fa', 'on',
    '-c', String(d.ctx), '-np', String(d.parallel), '-b', String(d.batch), '-ub', String(d.batch),
  ];
}

export interface RerankArgsInput {
  /** Container path of the reranker GGUF (default /models/rerank/<RERANK_ENGINE_DEFAULTS.filename>). */
  modelPath?: string;
  port?: number;
  host?: string;
}

/** The exact `llama-server` argv for `ot-llm-rerank` (§2.4, §4.6). */
export function rerankEngineArgs(i: RerankArgsInput = {}): string[] {
  const d = RERANK_ENGINE_DEFAULTS;
  // biome-ignore format: keep one line per §2.4 line
  return [
    '--host', i.host ?? '0.0.0.0', '--port', String(i.port ?? PORTS.llmRerank), '--alias', d.alias,
    '-m', i.modelPath ?? `${CONTAINER_PATHS.models}/rerank/${d.filename}`,
    '--reranking', '--pooling', d.pooling, '-ngl', '999', '-fa', 'on',
    '-c', String(d.ctx), '-np', String(d.parallel), '-b', String(d.batch), '-ub', String(d.batch),
  ];
}

export interface AdapterPaths {
  activePath?: string;
  previousPath?: string;
  candidatePath?: string;
}

/** Adapter order on the command line, which is also the llama-server adapter id order. */
export const ADAPTER_ORDER = ['activePath', 'previousPath', 'candidatePath'] as const;

/**
 * Map a host adapter path (`<dataDir>/adapters/<id>/adapter.gguf`) to its container path
 * (`/adapters/<id>/adapter.gguf`). Rejects traversal (`..`), control/newline/backslash characters
 * and non-GGUF paths so `$OT_ENGINE_ARGS` (quoted via `shellJoin` and expanded by systemd) cannot
 * escape `/adapters` or inject lines/escapes into the EnvironmentFile.
 */
export function toContainerAdapterPath(path: string, dataDir: string): string {
  if (/[\0\r\n\\]/.test(path) || path.split('/').includes('..')) {
    throw new RangeError(`adapter path ${JSON.stringify(path)} contains unsafe characters or traversal`);
  }
  const norm = posixPath.normalize(path);
  let candidate: string;
  if (norm.startsWith(`${CONTAINER_PATHS.adapters}/`)) {
    candidate = norm;
  } else {
    const hostRoot = `${posixPath.normalize(dataDir).replace(/\/+$/, '')}/adapters/`;
    if (norm.startsWith(hostRoot)) {
      candidate = posixPath.normalize(`${CONTAINER_PATHS.adapters}/${norm.slice(hostRoot.length)}`);
    } else {
      throw new RangeError(`adapter ${path} is not under ${hostRoot} and is not mounted into the engine container`);
    }
  }
  const rel = posixPath.relative(CONTAINER_PATHS.adapters, candidate);
  if (!rel || rel === '..' || rel.startsWith('../') || !candidate.endsWith('.gguf')) {
    throw new RangeError(`adapter path ${path} is invalid or escapes ${CONTAINER_PATHS.adapters}`);
  }
  return candidate;
}

/**
 * OT_LORA_ARGS (§2.4): `--lora <active> --lora <previous> [--lora <candidate>] --lora-init-without-apply`,
 * empty until the first promoted adapter. Adapter ids follow the order of the present paths.
 */
export function loraArgs(a: AdapterPaths, dataDir: string): string[] {
  const paths = ADAPTER_ORDER.map((k) => a[k]).filter((p): p is string => Boolean(p));
  if (paths.length === 0) return [];
  return [...paths.flatMap((p) => ['--lora', toContainerAdapterPath(p, dataDir)]), '--lora-init-without-apply'];
}

/** Scales after a (re)start: the active adapter at 1.0, every other loaded adapter at 0.0. */
export function initialAdapterScales(a: AdapterPaths): { id: number; scale: number }[] {
  const present = ADAPTER_ORDER.filter((k) => Boolean(a[k]));
  return present.map((k, id) => ({ id, scale: k === 'activePath' ? 1 : 0 }));
}

/** Quote argv for a systemd EnvironmentFile value / POSIX shell word list. */
export function shellJoin(args: readonly string[]): string {
  return args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** Inverse of shellJoin for the subset it produces (single quotes, '\'' escapes). */
export function shellSplit(s: string): string[] {
  const out: string[] = [];
  const re = /'((?:[^']|'\\'')*)'|(\S+)/g;
  let cur = '';
  let last = -1;
  for (const m of s.matchAll(re)) {
    const word = m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : (m[2] as string);
    if (last >= 0 && m.index === last) cur += word;
    else {
      if (last >= 0) out.push(cur);
      cur = word;
    }
    last = m.index + m[0].length;
  }
  if (last >= 0) out.push(cur);
  return out;
}
