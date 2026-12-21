import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ChatEngine, ChatMessage, ChatResult, EvalResult, Logger, SlotId, ToolSpec } from '@opentruffle/shared';
import { z } from 'zod';
import { readPackGenerationSpec } from './evalpack.js';
import { buildResult } from './gate.js';
import { errorMessage, parseJson } from './util.js';

/**
 * Generation evals (§4.7.5): IFEval-style instruction following (deterministic checkers) and
 * Hermes-style function calling (AST match), run on llama.cpp with the best and the candidate
 * adapter loaded side by side. Each request selects its adapter with per-request LoRA scales, so
 * the two configurations are compared on identical prompts and users talking to the core during
 * the evals are never served by the candidate. Passing these also proves the GGUF adapter serves.
 *
 * Items come from the eval pack (`<evals>/generation/{ifeval,hermes_fc}.jsonl`, same format as
 * below): fixed-seed subsets of IFEval (150 prompts) and Hermes Function Calling (100 prompts)
 * that scripts/build-evals-pack.py builds from pinned revisions, and that the pack checks
 * (`checkEvalPack`, deploy/lib/evals.sh) require. The deterministic built-in suites (150 + 100
 * synthetic items) are a development fallback for boxes without a pack (FakeTrainer, dev).
 */

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

export const IfevalCheck = z.discriminatedUnion('type', [
  z.object({ type: z.literal('lowercase') }),
  z.object({ type: z.literal('uppercase') }),
  z.object({ type: z.literal('max_words'), n: z.number().int().positive() }),
  z.object({ type: z.literal('min_words'), n: z.number().int().positive() }),
  z.object({ type: z.literal('bullets'), n: z.number().int().positive() }),
  z.object({ type: z.literal('no_commas') }),
  z.object({ type: z.literal('include'), word: z.string().min(1) }),
  z.object({ type: z.literal('exclude'), word: z.string().min(1) }),
  z.object({ type: z.literal('end_with'), phrase: z.string().min(1) }),
  z.object({ type: z.literal('paragraphs'), n: z.number().int().positive() }),
  z.object({ type: z.literal('json') }),
  z.object({ type: z.literal('title') }),
  z.object({ type: z.literal('quoted') }),
  z.object({ type: z.literal('postscript'), marker: z.string().min(1) }),
  z.object({ type: z.literal('placeholders'), n: z.number().int().positive() }),
  z.object({ type: z.literal('highlights'), n: z.number().int().positive() }),
]);
export type IfevalCheck = z.infer<typeof IfevalCheck>;

export const FcExpect = z.union([
  z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) }),
  z.object({ none: z.literal(true) }),
]);
export type FcExpect = z.infer<typeof FcExpect>;

export const GenerationItem = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ifeval'), id: z.string(), prompt: z.string(), checks: z.array(IfevalCheck).min(1) }),
  z.object({
    kind: z.literal('hermes_fc'),
    id: z.string(),
    messages: z.array(z.object({ role: z.enum(['system', 'user']), content: z.string() })),
    tools: z.array(
      z.object({
        type: z.literal('function'),
        function: z.object({
          name: z.string(),
          description: z.string(),
          parameters: z.record(z.string(), z.unknown()),
        }),
      }),
    ),
    expect: FcExpect,
  }),
]);
export type GenerationItem = z.infer<typeof GenerationItem>;

// ---------------------------------------------------------------------------
// IFEval checkers
// ---------------------------------------------------------------------------

const countWords = (s: string) => s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0;

export function checkIfeval(check: IfevalCheck, raw: string): boolean {
  const text = raw.trim();
  switch (check.type) {
    case 'lowercase':
      return text.length > 0 && text === text.toLowerCase();
    case 'uppercase':
      return text.length > 0 && text === text.toUpperCase();
    case 'max_words':
      return countWords(text) <= check.n;
    case 'min_words':
      return countWords(text) >= check.n;
    case 'bullets':
      return text.split('\n').filter((l) => /^\s*[*-]\s+\S/.test(l)).length === check.n;
    case 'no_commas':
      return !text.includes(',');
    case 'include':
      return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(check.word)}(?![\\p{L}\\p{N}])`, 'iu').test(text);
    case 'exclude':
      return !new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(check.word)}(?![\\p{L}\\p{N}])`, 'iu').test(text);
    case 'end_with':
      return text
        .replace(/[\s"'”’]+$/u, '')
        .toLowerCase()
        .endsWith(check.phrase.toLowerCase().replace(/[\s"'”’]+$/u, ''));
    case 'paragraphs':
      return text.split(/\n\s*\*\*\*\s*\n/).filter((p) => p.trim()).length === check.n;
    case 'json': {
      const body = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      return parseJson<unknown>(body, undefined) !== undefined;
    }
    case 'title':
      return /<<[^<>\n]+>>/.test(text);
    case 'quoted':
      return /^["“][\s\S]*["”]$/.test(text);
    case 'postscript':
      return new RegExp(`(^|\\n)\\s*${escapeRe(check.marker)}`, 'i').test(text);
    case 'placeholders':
      return (text.match(/\[[^\][\n]+\]/g)?.length ?? 0) >= check.n;
    case 'highlights':
      return (text.match(/\*[^\n*]+\*/g)?.length ?? 0) >= check.n;
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------
// Function-call AST match
// ---------------------------------------------------------------------------

function normValue(v: unknown): unknown {
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return t.toLowerCase();
  }
  if (Array.isArray(v)) return v.map(normValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) out[k] = normValue((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(normValue(a)) === JSON.stringify(normValue(b));

/** Exactly one call, to the expected function, with every expected argument equal (and no unknown ones). */
export function checkFunctionCall(expect: FcExpect, res: Pick<ChatResult, 'tool_calls'>, tools: ToolSpec[]): boolean {
  if ('none' in expect) return res.tool_calls.length === 0;
  if (res.tool_calls.length !== 1) return false;
  const call = res.tool_calls[0] as ChatResult['tool_calls'][number];
  if (call.function.name !== expect.name) return false;
  const args = parseJson<Record<string, unknown> | null>(call.function.arguments, null);
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  for (const [k, v] of Object.entries(expect.args)) if (!Object.hasOwn(args, k) || !sameValue(args[k], v)) return false;
  const spec = tools.find((t) => t.function.name === expect.name);
  const props = (spec?.function.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  for (const k of Object.keys(args)) if (!Object.hasOwn(props, k)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Built-in suites
// ---------------------------------------------------------------------------

const TOPICS = [
  'the history of the bicycle',
  'how to brew pour-over coffee',
  'why the sky is blue',
  'the benefits of a daily walk',
  'how bees make honey',
  'choosing a first houseplant',
  'the rules of chess castling',
  'planning a weekend in Lisbon',
  'how vaccines train the immune system',
  'the life cycle of a star',
  'saving money on groceries',
  'learning to touch type',
  'how tides work',
  'writing a polite complaint letter',
  'the invention of the printing press',
  'keeping sourdough starter alive',
  'how a bill becomes law',
  'basic first aid for a minor burn',
  'the water cycle',
  'preparing for a job interview',
  'how noise-cancelling headphones work',
  'composting at home',
  'the origins of jazz',
  'getting better sleep',
  'how solar panels produce electricity',
];

type CheckRecipe = { text: string; checks: IfevalCheck[] };
const RECIPES: ((i: number) => CheckRecipe)[] = [
  () => ({
    text: 'Your entire response must be in lowercase letters, with no capital letters at all.',
    checks: [{ type: 'lowercase' }],
  }),
  (i) => ({
    text: `Answer in at most ${40 + (i % 4) * 10} words.`,
    checks: [{ type: 'max_words', n: 40 + (i % 4) * 10 }],
  }),
  (i) => ({
    text: `Use exactly ${3 + (i % 3)} bullet points in Markdown, like:\n* first point\n* second point`,
    checks: [{ type: 'bullets', n: 3 + (i % 3) }],
  }),
  () => ({ text: 'Do not use any commas in your response.', checks: [{ type: 'no_commas' }] }),
  () => ({
    text: 'Wrap your entire response in JSON format; you may use Markdown ticks such as ```.',
    checks: [{ type: 'json' }],
  }),
  () => ({
    text: 'Include a title wrapped in double angular brackets, such as <<my title>>.',
    checks: [{ type: 'title' }],
  }),
  (i) => ({
    text: `Write exactly ${2 + (i % 2)} paragraphs, separated from each other by the markdown divider ***.`,
    checks: [{ type: 'paragraphs', n: 2 + (i % 2) }],
  }),
  () => ({
    text: 'Finish your response with this exact phrase: Is there anything else I can help with?',
    checks: [{ type: 'end_with', phrase: 'Is there anything else I can help with?' }],
  }),
  () => ({
    text: 'At the end of your response, add a postscript starting with P.S.',
    checks: [{ type: 'postscript', marker: 'P.S.' }],
  }),
  () => ({
    text: 'Your entire response should be in English and in all capital letters.',
    checks: [{ type: 'uppercase' }],
  }),
  () => ({ text: 'Wrap your entire response with double quotation marks.', checks: [{ type: 'quoted' }] }),
  (i) => ({
    text: `Highlight at least ${2 + (i % 2)} sections with markdown, for example *highlighted section*.`,
    checks: [{ type: 'highlights', n: 2 + (i % 2) }],
  }),
  (i) => ({
    text: `The response must contain at least ${1 + (i % 2)} placeholders in square brackets, such as [address].`,
    checks: [{ type: 'placeholders', n: 1 + (i % 2) }],
  }),
  (i) => ({
    text: `Answer with at least ${120 + (i % 3) * 30} words.`,
    checks: [{ type: 'min_words', n: 120 + (i % 3) * 30 }],
  }),
  (i) => {
    const words = ['simple', 'important', 'practical', 'surprising'];
    const w = words[i % words.length] as string;
    return { text: `Include the keyword "${w}" in your response.`, checks: [{ type: 'include', word: w }] };
  },
  (i) => {
    const words = ['very', 'really', 'basically', 'actually'];
    const w = words[i % words.length] as string;
    return { text: `Do not include the word "${w}" in your response.`, checks: [{ type: 'exclude', word: w }] };
  },
];

/** 150 IFEval-style prompts: 25 topics × 6 instruction combinations (one or two instructions each). */
export function builtinIfevalSuite(): GenerationItem[] {
  const out: GenerationItem[] = [];
  let k = 0;
  for (const [t, topic] of TOPICS.entries()) {
    for (let j = 0; j < 6; j++) {
      const a = RECIPES[(t * 6 + j) % RECIPES.length] as (i: number) => CheckRecipe;
      const parts = [a(k)];
      if (j % 2 === 1) {
        const b = RECIPES[(t * 6 + j + 7) % RECIPES.length] as (i: number) => CheckRecipe;
        const second = b(k + 1);
        const conflict = new Set(['lowercase', 'uppercase', 'json', 'quoted']);
        const types = new Set(parts[0]?.checks.map((c) => c.type));
        const clash =
          second.checks.some((c) => types.has(c.type)) ||
          (second.checks.some((c) => conflict.has(c.type)) && [...types].some((x) => conflict.has(x))) ||
          (types.has('max_words') && second.checks.some((c) => c.type === 'min_words')) ||
          (types.has('min_words') && second.checks.some((c) => c.type === 'max_words'));
        if (!clash) parts.push(second);
      }
      out.push({
        kind: 'ifeval',
        id: `ifeval-${String(k).padStart(3, '0')}`,
        prompt: `Write a short piece about ${topic}. ${parts.map((p) => p.text).join(' ')}`,
        checks: parts.flatMap((p) => p.checks),
      });
      k++;
    }
  }
  return out;
}

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolSpec => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const FC_TOOLS: ToolSpec[] = [
  fn(
    'get_weather',
    'Current weather for a city.',
    { city: { type: 'string' }, unit: { type: 'string', enum: ['celsius', 'fahrenheit'] } },
    ['city', 'unit'],
  ),
  fn(
    'convert_currency',
    'Convert an amount between currencies (ISO codes).',
    { amount: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' } },
    ['amount', 'from', 'to'],
  ),
  fn('set_timer', 'Start a countdown timer.', { minutes: { type: 'integer' }, label: { type: 'string' } }, ['minutes']),
  fn('get_stock_price', 'Latest price for a ticker symbol.', { symbol: { type: 'string' } }, ['symbol']),
  fn(
    'translate_text',
    'Translate text into a target language.',
    { text: { type: 'string' }, target_language: { type: 'string' } },
    ['text', 'target_language'],
  ),
  fn(
    'add_todo',
    'Add an item to the to-do list.',
    { task: { type: 'string' }, priority: { type: 'string', enum: ['low', 'normal', 'high'] } },
    ['task', 'priority'],
  ),
  fn(
    'search_flights',
    'Search flights between airports (IATA codes) on a date (YYYY-MM-DD).',
    { origin: { type: 'string' }, destination: { type: 'string' }, date: { type: 'string' } },
    ['origin', 'destination', 'date'],
  ),
  fn('play_music', 'Play music by an artist.', { artist: { type: 'string' }, shuffle: { type: 'boolean' } }, [
    'artist',
  ]),
  fn(
    'create_event',
    'Create a calendar event.',
    { title: { type: 'string' }, date: { type: 'string' }, time: { type: 'string' } },
    ['title', 'date', 'time'],
  ),
  fn('calculate_tip', 'Tip for a bill.', { bill: { type: 'number' }, percent: { type: 'number' } }, [
    'bill',
    'percent',
  ]),
];

const CITIES = ['Paris', 'Tokyo', 'Nairobi', 'Lima', 'Oslo', 'Toronto', 'Seoul', 'Cairo', 'Madrid'];
const CURRENCIES: [string, string][] = [
  ['USD', 'EUR'],
  ['GBP', 'JPY'],
  ['EUR', 'CHF'],
  ['CAD', 'USD'],
  ['AUD', 'NZD'],
];
const TICKERS = ['AAPL', 'MSFT', 'NVDA', 'AMD', 'TSLA', 'AMZN', 'GOOG', 'META', 'NFLX'];
const LANGS = ['French', 'Spanish', 'German', 'Japanese', 'Italian'];
const PHRASES = ['good morning', 'where is the station', 'thank you very much', 'see you tomorrow', 'how much is this'];
const TASKS = ['renew passport', 'buy milk', 'call the plumber', 'book dentist', 'water the plants'];
const PRIORITIES = ['low', 'normal', 'high'];
const ROUTES: [string, string][] = [
  ['JFK', 'LHR'],
  ['SFO', 'NRT'],
  ['CDG', 'FCO'],
  ['SYD', 'SIN'],
  ['YYZ', 'MEX'],
];
const ARTISTS = ['Miles Davis', 'Nina Simone', 'Radiohead', 'Daft Punk', 'Bach'];
const CHAT = [
  'Thanks, that was helpful!',
  'What is the capital of Australia?',
  'Can you explain what a haiku is?',
  'Tell me a fun fact about octopuses.',
  'How do I say hello in Italian?',
];

/** 100 Hermes-style function-calling prompts: 10 tools × 9 queries, plus 10 where no tool fits. */
export function builtinHermesFcSuite(): GenerationItem[] {
  const out: GenerationItem[] = [];
  const sys = 'You are a function-calling assistant. Call a tool when one fits the request; otherwise answer directly.';
  const push = (id: string, user: string, expect: FcExpect) =>
    out.push({
      kind: 'hermes_fc',
      id,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: user },
      ],
      tools: FC_TOOLS,
      expect,
    });
  for (let i = 0; i < 9; i++) {
    const city = CITIES[i % CITIES.length] as string;
    const unit = i % 2 ? 'fahrenheit' : 'celsius';
    push(`fc-weather-${i}`, `What's the weather like in ${city} right now? Give it in ${unit}.`, {
      name: 'get_weather',
      args: { city, unit },
    });
    const [from, to] = CURRENCIES[i % CURRENCIES.length] as [string, string];
    const amount = 25 * (i + 1);
    push(`fc-currency-${i}`, `Convert ${amount} ${from} to ${to}.`, {
      name: 'convert_currency',
      args: { amount, from, to },
    });
    const minutes = 5 + i * 5;
    push(`fc-timer-${i}`, `Set a timer for ${minutes} minutes.`, { name: 'set_timer', args: { minutes } });
    const symbol = TICKERS[i % TICKERS.length] as string;
    push(`fc-stock-${i}`, `How is ${symbol} trading? Get the latest price for the ticker ${symbol}.`, {
      name: 'get_stock_price',
      args: { symbol },
    });
    const lang = LANGS[i % LANGS.length] as string;
    const phrase = PHRASES[i % PHRASES.length] as string;
    push(`fc-translate-${i}`, `Translate "${phrase}" into ${lang}.`, {
      name: 'translate_text',
      args: { text: phrase, target_language: lang },
    });
    const task = TASKS[i % TASKS.length] as string;
    const priority = PRIORITIES[i % PRIORITIES.length] as string;
    push(`fc-todo-${i}`, `Add "${task}" to my to-do list with ${priority} priority.`, {
      name: 'add_todo',
      args: { task, priority },
    });
    const [origin, destination] = ROUTES[i % ROUTES.length] as [string, string];
    const date = `2027-0${1 + (i % 9)}-1${i % 9}`;
    push(`fc-flights-${i}`, `Find flights from ${origin} to ${destination} on ${date}.`, {
      name: 'search_flights',
      args: { origin, destination, date },
    });
    const artist = ARTISTS[i % ARTISTS.length] as string;
    push(`fc-music-${i}`, `Play some ${artist}.`, { name: 'play_music', args: { artist } });
    const title = `Review ${i + 1}`;
    const time = `${String(9 + (i % 8)).padStart(2, '0')}:00`;
    const evDate = `2027-02-${String(10 + i).padStart(2, '0')}`;
    push(`fc-event-${i}`, `Create a calendar event called "${title}" on ${evDate} at ${time}.`, {
      name: 'create_event',
      args: { title, date: evDate, time },
    });
    const bill = 40 + i * 12;
    const percent = [15, 18, 20][i % 3] as number;
    push(`fc-tip-${i}`, `What's a ${percent}% tip on a $${bill} bill?`, {
      name: 'calculate_tip',
      args: { bill, percent },
    });
  }
  for (let i = 0; i < 10; i++) push(`fc-none-${i}`, CHAT[i % CHAT.length] as string, { none: true });
  return out;
}

/**
 * Load the generation eval suites from the eval pack (`<evalsDir>/generation/<metric>.jsonl`).
 *
 * When `o.requirePack` is true (production / container trainer), this verifies `manifest.json`,
 * the pinned file path, SHA-256 digest, item count, uniqueness of IDs and schema validity for
 * every line, failing closed (throwing) instead of silently falling back to the synthetic suites.
 */
export function loadGenerationSuite(
  evalsDir: string | null,
  log?: Logger,
  o: { requirePack?: boolean } = {},
): { ifeval: GenerationItem[]; hermes_fc: GenerationItem[] } {
  const requirePack = o.requirePack === true;

  const parsePackStrict = (dir: string, name: 'ifeval' | 'hermes_fc'): GenerationItem[] => {
    const specRes = readPackGenerationSpec(dir, name);
    if (!specRes.ok) throw new Error(`generation eval pack invalid: ${specRes.reason}`);
    const { spec } = specRes;
    const raw = readFileSync(spec.path);
    const digest = createHash('sha256').update(raw).digest('hex');
    if (digest !== spec.sha256.toLowerCase()) {
      throw new Error(`generation.${name}: ${spec.path} does not match its sha256 in the manifest`);
    }
    const items: GenerationItem[] = [];
    const seenIds = new Set<string>();
    for (const [i, line] of raw.toString('utf8').split('\n').entries()) {
      if (!line.trim()) continue;
      const r = GenerationItem.safeParse(parseJson(line, null));
      if (!r.success || r.data.kind !== name) {
        throw new Error(`generation.${name}: malformed eval item at line ${i + 1}`);
      }
      if (seenIds.has(r.data.id)) {
        throw new Error(`generation.${name}: duplicate eval item id ${JSON.stringify(r.data.id)} at line ${i + 1}`);
      }
      seenIds.add(r.data.id);
      items.push(r.data);
    }
    if (items.length !== spec.count) {
      throw new Error(`generation.${name}: expected ${spec.count} items from manifest, found ${items.length}`);
    }
    return items;
  };

  if (requirePack) {
    if (!evalsDir) throw new Error('generation eval pack required, but evalsDir is not set');
    return {
      ifeval: parsePackStrict(evalsDir, 'ifeval'),
      hermes_fc: parsePackStrict(evalsDir, 'hermes_fc'),
    };
  }

  const fromPack = (name: 'ifeval' | 'hermes_fc'): GenerationItem[] | null => {
    if (!evalsDir) return null;
    // When a built manifest is present, verify its pinned file + sha256 strictly.
    if (existsSync(join(evalsDir, 'manifest.json'))) {
      return parsePackStrict(evalsDir, name);
    }
    const file = join(evalsDir, 'generation', `${name}.jsonl`);
    if (!existsSync(file)) return null;
    const items: GenerationItem[] = [];
    const seenIds = new Set<string>();
    for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      if (!line.trim()) continue;
      const r = GenerationItem.safeParse(parseJson(line, null));
      if (!r.success || r.data.kind !== name) {
        log?.warn('dream: invalid generation eval item skipped', { file, line: i + 1 });
        continue;
      }
      if (seenIds.has(r.data.id)) {
        log?.warn('dream: duplicate generation eval item id skipped', { file, line: i + 1, id: r.data.id });
        continue;
      }
      seenIds.add(r.data.id);
      items.push(r.data);
    }
    return items.length ? items : null;
  };
  return {
    ifeval: fromPack('ifeval') ?? builtinIfevalSuite(),
    hermes_fc: fromPack('hermes_fc') ?? builtinHermesFcSuite(),
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface GenerationEvalCacheOptions {
  /** Cache file for the `best` model (e.g. `_base_gen_eval_cache.json` or `<active>/gen_eval_cache.json`). */
  bestPath: string;
  /** Identity key for `best` (base model + adapter GGUF signature); mismatches invalidate the cache. */
  bestModelKey: string;
  /** Cache file for the `candidate` adapter (persisted so promotion warms the next night's `best` cache). */
  candidatePath: string;
  /** Identity key for `candidate`. */
  candidateModelKey: string;
}

export interface GenerationEvalOptions {
  chat: ChatEngine;
  log: Logger;
  /** Per-request LoRA scales selecting each configuration (llama-server adapter ids). */
  candidateScales: { id: number; scale: number }[];
  bestScales: { id: number; scale: number }[];
  suite: { ifeval: GenerationItem[]; hermes_fc: GenerationItem[] };
  /** Slots used concurrently (the core restarts for the evals, so every slot is free). */
  slots?: SlotId[];
  signal?: AbortSignal;
  /** Stop starting new items after this instant (Unix ms); unfinished items are left out. */
  deadline?: number;
  now?: () => number;
  seed?: number;
  resamples?: number;
  onProgress?: (done: number, total: number) => void;
  /** Optional persistent per-model cache for deterministic `best` / `candidate` pass/fail outcomes. */
  cache?: GenerationEvalCacheOptions;
}

interface StoredGenCache {
  schema_version: 1;
  model_key: string;
  suites: Record<string, { fingerprint: string; outcomes: Record<string, boolean> }>;
}

function suiteFingerprint(metric: 'ifeval' | 'hermes_fc', items: readonly GenerationItem[], seed: number): string {
  const h = createHash('sha256');
  h.update(`gen-eval-cache/1|${metric}|seed=${seed}`);
  for (const item of items) h.update(`\n${JSON.stringify(item)}`);
  return h.digest('hex');
}

function loadGenCache(path: string, modelKey: string, log: Logger): StoredGenCache['suites'] {
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredGenCache>;
    if (raw.schema_version !== 1 || raw.model_key !== modelKey || !raw.suites || typeof raw.suites !== 'object') {
      return {};
    }
    return raw.suites;
  } catch (e) {
    log.warn('dream: ignoring unreadable generation eval cache', { path, err: errorMessage(e) });
    return {};
  }
}

function saveGenCache(path: string, modelKey: string, suites: StoredGenCache['suites'], log: Logger): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    const payload: StoredGenCache = { schema_version: 1, model_key: modelKey, suites };
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    log.warn('dream: could not save generation eval cache', { path, err: errorMessage(e) });
  }
}

async function runItem(
  o: GenerationEvalOptions,
  item: GenerationItem,
  scales: { id: number; scale: number }[],
  slot: SlotId,
): Promise<boolean> {
  const messages: ChatMessage[] = item.kind === 'ifeval' ? [{ role: 'user', content: item.prompt }] : item.messages;
  const res = await o.chat.complete(
    {
      messages,
      ...(item.kind === 'hermes_fc' ? { tools: item.tools, tool_choice: 'auto' as const } : {}),
      temperature: 0,
      seed: o.seed ?? 1234,
      max_tokens: item.kind === 'ifeval' ? 768 : 256,
      reasoning: { effort: 'off' },
      cache_prompt: true,
      lora: scales,
    },
    { slot, ...(o.signal ? { signal: o.signal } : {}) },
  );
  if (item.kind === 'ifeval') return item.checks.every((c) => checkIfeval(c, res.text));
  return checkFunctionCall(item.expect, res, item.tools);
}

/** Minimum fraction of suite items that must complete without error for a metric to be emitted. */
export const MIN_GENERATION_COMPLETION = 0.9;

/** Run both suites for both configurations; incomplete suites are omitted so the gate fails closed. */
export async function runGenerationEvals(o: GenerationEvalOptions): Promise<EvalResult[]> {
  const now = o.now ?? Date.now;
  const seed = o.seed ?? 1234;
  // Keep Slot 0 (Main user chat) free so live conversations are not thrashed during generation evals.
  const slots = o.slots?.length ? o.slots : ([3, 2, 1] as SlotId[]);
  const items = [...o.suite.ifeval, ...o.suite.hermes_fc];

  const fps = {
    ifeval: suiteFingerprint('ifeval', o.suite.ifeval, seed),
    hermes_fc: suiteFingerprint('hermes_fc', o.suite.hermes_fc, seed),
  } as const;
  const bestStored = o.cache ? loadGenCache(o.cache.bestPath, o.cache.bestModelKey, o.log) : {};
  const candStored = o.cache ? loadGenCache(o.cache.candidatePath, o.cache.candidateModelKey, o.log) : {};
  const bestKnown: Record<'ifeval' | 'hermes_fc', Record<string, boolean>> = {
    ifeval: bestStored.ifeval?.fingerprint === fps.ifeval ? { ...bestStored.ifeval.outcomes } : {},
    hermes_fc: bestStored.hermes_fc?.fingerprint === fps.hermes_fc ? { ...bestStored.hermes_fc.outcomes } : {},
  };
  const candKnown: Record<'ifeval' | 'hermes_fc', Record<string, boolean>> = {
    ifeval: candStored.ifeval?.fingerprint === fps.ifeval ? { ...candStored.ifeval.outcomes } : {},
    hermes_fc: candStored.hermes_fc?.fingerprint === fps.hermes_fc ? { ...candStored.hermes_fc.outcomes } : {},
  };
  let bestCacheHits = 0;
  let bestCacheDirty = false;
  let candCacheDirty = false;

  const outcome = new Map<string, { cand: boolean; best: boolean }>();
  let next = 0;
  let done = 0;
  let failures = 0;
  const worker = async (slot: SlotId) => {
    while (next < items.length) {
      if (o.signal?.aborted) throw o.signal.reason;
      if (o.deadline !== undefined && now() >= o.deadline) return;
      const item = items[next++] as GenerationItem;
      try {
        const cand = await runItem(o, item, o.candidateScales, slot);
        candKnown[item.kind][item.id] = cand;
        candCacheDirty = true;
        const cachedBest = bestKnown[item.kind][item.id];
        let best: boolean;
        if (typeof cachedBest === 'boolean') {
          best = cachedBest;
          bestCacheHits++;
        } else {
          best = await runItem(o, item, o.bestScales, slot);
          bestKnown[item.kind][item.id] = best;
          bestCacheDirty = true;
        }
        outcome.set(item.id, { cand, best });
      } catch (e) {
        if (o.signal?.aborted) throw o.signal.reason;
        failures++;
        if (failures <= 3) o.log.warn('dream: generation eval request failed', { item: item.id, err: errorMessage(e) });
      }
      done++;
      o.onProgress?.(done, items.length);
    }
  };
  await Promise.all(slots.map((s) => worker(s)));

  if (o.cache) {
    if (bestCacheHits > 0) {
      o.log.info('dream: reused cached best generation eval items', { hits: bestCacheHits, total: items.length });
    }
    if (bestCacheDirty) {
      saveGenCache(
        o.cache.bestPath,
        o.cache.bestModelKey,
        {
          ifeval: { fingerprint: fps.ifeval, outcomes: bestKnown.ifeval },
          hermes_fc: { fingerprint: fps.hermes_fc, outcomes: bestKnown.hermes_fc },
        },
        o.log,
      );
    }
    if (candCacheDirty) {
      saveGenCache(
        o.cache.candidatePath,
        o.cache.candidateModelKey,
        {
          ifeval: { fingerprint: fps.ifeval, outcomes: candKnown.ifeval },
          hermes_fc: { fingerprint: fps.hermes_fc, outcomes: candKnown.hermes_fc },
        },
        o.log,
      );
    }
  }

  const results: EvalResult[] = [];
  for (const metric of ['ifeval', 'hermes_fc'] as const) {
    const total = o.suite[metric].length;
    const paired = o.suite[metric]
      .map((i) => outcome.get(i.id))
      .filter((x): x is { cand: boolean; best: boolean } => !!x);
    const minRequired = Math.ceil(total * MIN_GENERATION_COMPLETION);
    if (total === 0 || paired.length < minRequired) {
      if (total > 0) {
        o.log.warn('dream: generation eval incomplete; omitting metric so the gate rejects', {
          metric,
          completed: paired.length,
          total,
          minRequired,
        });
      }
      continue;
    }
    const ones = paired.map(() => 1);
    results.push(
      buildResult({
        metric,
        kind: 'generation',
        measure: 'generation',
        higherIsBetter: true,
        candidate: { num: paired.map((p) => (p.cand ? 1 : 0)), den: ones },
        best: { num: paired.map((p) => (p.best ? 1 : 0)), den: ones },
        ...(o.seed !== undefined ? { seed: o.seed } : {}),
        ...(o.resamples !== undefined ? { resamples: o.resamples } : {}),
      }),
    );
  }
  return results;
}
