/**
 * Scenario engine (§7.2). A scenario matches a chat request on
 * `{system_contains?, last_user_regex?, has_tool_result?, tool_names_include?, slot?}` (plus the
 * mock-only extensions `last_tool_name?`, `tool_result_regex?`, `response_format?` and
 * `schema_name?`) and emits a
 * scripted sequence of steps: `think`, `text`, `tool_call {name, args}` or `json`.
 *
 * Selection: every condition a scenario states must hold. Among matches the highest `priority`
 * wins, then the most specific (most stated conditions), then load order.
 *
 * Templating: string values in steps may use `{{last_user}}`, `{{system}}`, `{{tool_result}}`,
 * `{{last_tool_name}}` and `{{slot}}`. Inside `json`, an object of the form
 * `{$each: <regex>, $in?: last_user|user|system|tool_result|all, $template: <value>}` expands to
 * one rendered `$template` per regex match (de-duplicated), with `{{0}}`, `{{1}}`, … bound to the
 * match and its groups. Use it to echo ids from the prompt (e.g. triage batches). A string that
 * is exactly `{{name|int}}`, `{{name|number}}` or `{{name|json}}` renders as a typed value.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const StringOrList = z.union([z.string(), z.array(z.string())]);

export const ScenarioStep = z.union([
  z.object({ think: z.string() }).strict(),
  z.object({ text: z.string() }).strict(),
  z
    .object({
      tool_call: z
        .object({ name: z.string().min(1), args: z.unknown().optional(), id: z.string().optional() })
        .strict(),
    })
    .strict(),
  z.object({ json: z.unknown() }).strict(),
]);
export type ScenarioStep = z.infer<typeof ScenarioStep>;

export const ScenarioMatch = z
  .object({
    /** Substring(s) of the joined system messages (case-insensitive); all must be present. */
    system_contains: StringOrList.optional(),
    /** Regex tested against the last user message. Plain patterns are case-insensitive; `/p/flags` sets flags. */
    last_user_regex: z.string().optional(),
    /** Whether a tool result follows the last user message. */
    has_tool_result: z.boolean().optional(),
    /** Every listed tool name must be offered in the request's `tools`. */
    tool_names_include: StringOrList.optional(),
    /** Engine slot (`id_slot`). */
    slot: z.number().int().optional(),
    /** Mock extension: the name of the most recent tool result. */
    last_tool_name: z.string().optional(),
    /**
     * Mock extension: regex tested against the content of the most recent tool result (after the
     * last user message; never matches without one). Lets a scenario tell a tool's success from
     * its failure, which the chat request carries only as the result text.
     */
    tool_result_regex: z.string().optional(),
    /** Mock extension: the request's response_format type. */
    response_format: z.enum(['text', 'json_object', 'json_schema']).optional(),
    /** Mock extension: the json_schema `name` (exact). */
    schema_name: z.string().optional(),
  })
  .strict();
export type ScenarioMatch = z.infer<typeof ScenarioMatch>;

export const Scenario = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    priority: z.number().default(0),
    match: ScenarioMatch.default({}),
    steps: z.array(ScenarioStep).min(1),
    /** Streaming pace for this scenario (overrides the server default). */
    tokens_per_second: z.number().positive().optional(),
    /** Fault spec applied to every request this scenario answers (see faults.ts). */
    fault: z.string().optional(),
  })
  .strict();
export type Scenario = z.infer<typeof Scenario>;
export type ScenarioInput = z.input<typeof Scenario>;

/** A YAML file holds one scenario, a list, or `{scenarios: [...]}`. */
const ScenarioFile = z.union([z.array(Scenario), z.object({ scenarios: z.array(Scenario) }).strict(), Scenario]);

export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScenarioError';
  }
}

/** Parse scenario YAML text. `source` is used in error messages. */
export function parseScenarios(yamlText: string, source = '<yaml>'): Scenario[] {
  let doc: unknown;
  try {
    doc = parseYaml(yamlText);
  } catch (e) {
    throw new ScenarioError(`${source}: invalid YAML: ${(e as Error).message}`);
  }
  if (doc === null || doc === undefined) return [];
  const parsed = ScenarioFile.safeParse(doc);
  if (!parsed.success) {
    throw new ScenarioError(`${source}: invalid scenario file: ${z.prettifyError(parsed.error)}`);
  }
  const list = Array.isArray(parsed.data)
    ? parsed.data
    : 'scenarios' in parsed.data
      ? parsed.data.scenarios
      : [parsed.data];
  for (const s of list) {
    // Validate regexes and fault specs early so a typo fails at load, not mid-test.
    if (s.match.last_user_regex !== undefined) compileRegex(s.match.last_user_regex, 'i', `${source}#${s.name}`);
    if (s.match.tool_result_regex !== undefined) compileRegex(s.match.tool_result_regex, 'i', `${source}#${s.name}`);
  }
  return list;
}

export function loadScenarioFile(path: string): Scenario[] {
  return parseScenarios(readFileSync(path, 'utf8'), path);
}

/** Load every `*.yaml` / `*.yml` file in `dir` (sorted by file name). */
export function loadScenarioDir(dir: string): Scenario[] {
  const files = readdirSync(dir)
    .filter((f) => /\.ya?ml$/i.test(f))
    .sort();
  return files.flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isFile() ? loadScenarioFile(p) : [];
  });
}

/** Directory of the built-in scenarios shipped with the package. */
export const BUILTIN_SCENARIOS_DIR = fileURLToPath(new URL('../scenarios/', import.meta.url));

export function loadBuiltinScenarios(): Scenario[] {
  return loadScenarioDir(BUILTIN_SCENARIOS_DIR);
}

// ---------------------------------------------------------------------------
// Request inspection
// ---------------------------------------------------------------------------

/** The loosely-typed OpenAI chat request fields the mock reads. */
export interface ChatRequestBody {
  model?: string;
  messages: Array<{
    role: string;
    content?: unknown;
    name?: string;
    tool_call_id?: string;
    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
  }>;
  tools?: Array<{ type?: string; function?: { name?: string; description?: string; parameters?: unknown } }>;
  tool_choice?: unknown;
  response_format?: { type?: string; json_schema?: { name?: string; schema?: unknown } };
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
  n_predict?: number;
  stop?: string | string[];
  id_slot?: number;
  cache_prompt?: boolean;
  chat_template_kwargs?: Record<string, unknown>;
  reasoning_effort?: string;
  reasoning_format?: string;
  [key: string]: unknown;
}

export type ResponseFormatKind = 'text' | 'json_object' | 'json_schema';

export interface RequestContext {
  system: string;
  lastUser: string;
  allUser: string;
  hasToolResult: boolean;
  toolResult: string;
  lastToolName?: string;
  toolNames: string[];
  slot?: number;
  responseFormat: ResponseFormatKind;
  schemaName?: string;
  schema?: Record<string, unknown>;
}

/** Text of a message `content` (string, or the text parts of a content array). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) =>
        p && typeof p === 'object' && (p as { type?: unknown }).type === 'text'
          ? String((p as { text?: unknown }).text ?? '')
          : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function inspectRequest(body: ChatRequestBody, slot?: number): RequestContext {
  const msgs = body.messages;
  const system = msgs
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => contentText(m.content))
    .join('\n');
  let lastUserIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const lastUser = lastUserIdx >= 0 ? contentText(msgs[lastUserIdx]?.content) : '';
  const allUser = msgs
    .filter((m) => m.role === 'user')
    .map((m) => contentText(m.content))
    .join('\n');
  const after = msgs.slice(lastUserIdx + 1);
  const toolMsgs = after.filter((m) => m.role === 'tool');
  const lastTool = toolMsgs.at(-1);
  let lastToolName = lastTool?.name;
  if (lastTool && !lastToolName && lastTool.tool_call_id) {
    // Resolve the name through the assistant turn that issued the call.
    for (const m of msgs) {
      const call = m.tool_calls?.find((c) => c.id === lastTool.tool_call_id);
      if (call?.function?.name) lastToolName = call.function.name;
    }
  }
  const toolNames = (body.tools ?? []).map((t) => t.function?.name).filter((n): n is string => typeof n === 'string');
  const rfType = body.response_format?.type;
  const responseFormat: ResponseFormatKind =
    rfType === 'json_schema' ? 'json_schema' : rfType === 'json_object' ? 'json_object' : 'text';
  const schema = body.response_format?.json_schema?.schema;
  return {
    system,
    lastUser,
    allUser,
    hasToolResult: toolMsgs.length > 0,
    toolResult: lastTool ? contentText(lastTool.content) : '',
    ...(lastToolName ? { lastToolName } : {}),
    toolNames,
    ...(slot !== undefined ? { slot } : {}),
    responseFormat,
    ...(body.response_format?.json_schema?.name ? { schemaName: body.response_format.json_schema.name } : {}),
    ...(schema && typeof schema === 'object' ? { schema: schema as Record<string, unknown> } : {}),
  };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** Compile `pattern` or `/pattern/flags`. Throws ScenarioError on invalid input. */
export function compileRegex(src: string, defaultFlags: string, where = 'regex'): RegExp {
  const m = /^\/(.*)\/([dgimsuvy]*)$/s.exec(src);
  try {
    return m ? new RegExp(m[1] as string, m[2]) : new RegExp(src, defaultFlags);
  } catch (e) {
    throw new ScenarioError(`${where}: invalid regex ${JSON.stringify(src)}: ${(e as Error).message}`);
  }
}

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function scenarioMatches(s: Scenario, ctx: RequestContext): boolean {
  const m = s.match;
  if (m.system_contains !== undefined) {
    const sys = ctx.system.toLowerCase();
    if (!asList(m.system_contains).every((needle) => sys.includes(needle.toLowerCase()))) return false;
  }
  if (m.last_user_regex !== undefined && !compileRegex(m.last_user_regex, 'i').test(ctx.lastUser)) return false;
  if (m.has_tool_result !== undefined && m.has_tool_result !== ctx.hasToolResult) return false;
  if (m.tool_names_include !== undefined && !asList(m.tool_names_include).every((n) => ctx.toolNames.includes(n))) {
    return false;
  }
  if (m.slot !== undefined && m.slot !== ctx.slot) return false;
  if (m.last_tool_name !== undefined && m.last_tool_name !== ctx.lastToolName) return false;
  if (
    m.tool_result_regex !== undefined &&
    (!ctx.hasToolResult || !compileRegex(m.tool_result_regex, 'i').test(ctx.toolResult))
  ) {
    return false;
  }
  if (m.response_format !== undefined && m.response_format !== ctx.responseFormat) return false;
  if (m.schema_name !== undefined && m.schema_name !== ctx.schemaName) return false;
  return true;
}

export function specificity(s: Scenario): number {
  return Object.values(s.match).filter((v) => v !== undefined).length;
}

/** Pick the best matching scenario (see module doc for the ordering). */
export function selectScenario(scenarios: readonly Scenario[], ctx: RequestContext): Scenario | undefined {
  let best: Scenario | undefined;
  for (const s of scenarios) {
    if (!scenarioMatches(s, ctx)) continue;
    if (!best || s.priority > best.priority || (s.priority === best.priority && specificity(s) > specificity(best))) {
      best = s;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export type TemplateVars = Record<string, string>;

export function templateVars(ctx: RequestContext): TemplateVars {
  return {
    last_user: ctx.lastUser,
    system: ctx.system,
    tool_result: ctx.toolResult,
    last_tool_name: ctx.lastToolName ?? '',
    slot: ctx.slot === undefined ? '' : String(ctx.slot),
  };
}

export function renderTemplate(s: string, vars: TemplateVars): string {
  return s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key: string) => vars[key] ?? '');
}

function eachSource(where: unknown, ctx: RequestContext): string {
  switch (where ?? 'last_user') {
    case 'last_user':
      return ctx.lastUser;
    case 'user':
      return ctx.allUser;
    case 'system':
      return ctx.system;
    case 'tool_result':
      return ctx.toolResult;
    case 'all':
      return [ctx.system, ctx.allUser, ctx.toolResult].join('\n');
    default:
      throw new ScenarioError(`$each: unknown $in ${JSON.stringify(where)}`);
  }
}

/** Render a `json` step value: templates in strings, `$each` expansion in objects. */
export function renderJson(value: unknown, ctx: RequestContext, vars: TemplateVars = templateVars(ctx)): unknown {
  if (typeof value === 'string') {
    // A string that is exactly `{{var|int}}`, `{{var|number}}` or `{{var|json}}` becomes a typed value.
    const typed = /^\{\{\s*([\w.]+)\s*\|\s*(int|number|json)\s*\}\}$/.exec(value);
    if (typed) {
      const raw = vars[typed[1] as string] ?? '';
      if (typed[2] === 'json') {
        try {
          return JSON.parse(raw);
        } catch {
          return raw;
        }
      }
      const n = typed[2] === 'int' ? Number.parseInt(raw, 10) : Number(raw);
      return Number.isFinite(n) ? n : null;
    }
    return renderTemplate(value, vars);
  }
  if (Array.isArray(value)) {
    return value.flatMap((v) => {
      const isEach = v !== null && typeof v === 'object' && !Array.isArray(v) && '$each' in v;
      const r = renderJson(v, ctx, vars);
      return isEach && Array.isArray(r) ? r : [r];
    });
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('$each' in obj) {
      const pattern = obj.$each;
      if (typeof pattern !== 'string') throw new ScenarioError('$each must be a regex string');
      const re = compileRegex(pattern, 'g');
      const global = re.global ? re : new RegExp(re.source, `${re.flags}g`);
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const m of eachSource(obj.$in, ctx).matchAll(global)) {
        const key = m[1] ?? m[0];
        if (seen.has(key)) continue;
        seen.add(key);
        const local: TemplateVars = { ...vars };
        m.forEach((g, i) => {
          local[String(i)] = g ?? '';
        });
        out.push(renderJson(obj.$template ?? '{{0}}', ctx, local));
      }
      return out;
    }
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, renderJson(v, ctx, vars)]));
  }
  return value;
}

// ---------------------------------------------------------------------------
// JSON Schema synthesis (honouring json_schema / required tool calls without a scripted answer)
// ---------------------------------------------------------------------------

type Schema = Record<string, unknown>;

function resolveRef(ref: string, root: Schema): Schema | undefined {
  if (!ref.startsWith('#/')) return undefined;
  let cur: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur && typeof cur === 'object' ? (cur as Schema) : undefined;
}

/** A minimal instance that validates against `schema` (common JSON Schema subset). */
export function synthesizeFromSchema(schema: unknown, root: Schema = (schema ?? {}) as Schema, depth = 0): unknown {
  if (depth > 32 || schema === null || typeof schema !== 'object') return null;
  const s = schema as Schema;
  if (typeof s.$ref === 'string') {
    const target = resolveRef(s.$ref, root);
    return target ? synthesizeFromSchema(target, root, depth + 1) : null;
  }
  if ('const' in s) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  if ('default' in s && s.default !== undefined) return s.default;
  for (const key of ['anyOf', 'oneOf'] as const) {
    const alts = s[key];
    if (Array.isArray(alts) && alts.length > 0) {
      const nonNull = alts.find((a) => !(a && typeof a === 'object' && (a as Schema).type === 'null')) ?? alts[0];
      return synthesizeFromSchema(nonNull, root, depth + 1);
    }
  }
  if (Array.isArray(s.allOf) && s.allOf.length > 0) {
    const merged: Schema = { type: 'object', properties: {}, required: [] };
    for (const part of s.allOf) {
      const p = (part && typeof part === 'object' ? part : {}) as Schema;
      const target = typeof p.$ref === 'string' ? (resolveRef(p.$ref, root) ?? {}) : p;
      Object.assign(merged.properties as Schema, (target.properties as Schema) ?? {});
      (merged.required as string[]).push(...(((target.required as string[]) ?? []) as string[]));
    }
    return synthesizeFromSchema(merged, root, depth + 1);
  }
  let type = s.type;
  if (Array.isArray(type)) type = type.find((t) => t !== 'null') ?? type[0];
  if (type === undefined) {
    if (s.properties) type = 'object';
    else if (s.items) type = 'array';
  }
  switch (type) {
    case 'object': {
      const props = (s.properties ?? {}) as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) out[k] = synthesizeFromSchema(v, root, depth + 1);
      return out;
    }
    case 'array': {
      const min = typeof s.minItems === 'number' ? s.minItems : 0;
      return Array.from({ length: min }, () => synthesizeFromSchema(s.items ?? {}, root, depth + 1));
    }
    case 'string': {
      if (s.format === 'date-time') return '2026-01-01T00:00:00Z';
      if (s.format === 'date') return '2026-01-01';
      const min = typeof s.minLength === 'number' ? s.minLength : 1;
      const base = 'mock';
      return base.length >= min ? base : base.padEnd(min, 'x');
    }
    case 'integer':
    case 'number': {
      if (typeof s.minimum === 'number') return type === 'integer' ? Math.ceil(s.minimum) : s.minimum;
      if (typeof s.exclusiveMinimum === 'number') return Math.floor(s.exclusiveMinimum) + 1;
      if (typeof s.maximum === 'number' && s.maximum < 0) return s.maximum;
      return 0;
    }
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return {};
  }
}

// ---------------------------------------------------------------------------
// Step resolution
// ---------------------------------------------------------------------------

export type ResolvedStep =
  | { type: 'think'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; args: string; id?: string }
  | { type: 'json'; value: unknown };

export interface ResolveOptions {
  /** False when the request disabled reasoning: `think` steps are dropped. */
  thinking: boolean;
  toolChoice?: unknown;
  tools?: ChatRequestBody['tools'];
}

/** The echo used when no scenario matches (the built-in fallback scenario normally catches this). */
export const FALLBACK_STEPS: ScenarioStep[] = [{ text: 'Echo: {{last_user}}' }];

/**
 * Turn a scenario (or the fallback) into concrete steps for one request, applying the request's
 * response_format, tool_choice and reasoning settings.
 */
export function resolveSteps(scenario: Scenario | undefined, ctx: RequestContext, o: ResolveOptions): ResolvedStep[] {
  const vars = templateVars(ctx);
  const steps = scenario?.steps ?? FALLBACK_STEPS;
  const out: ResolvedStep[] = [];
  for (const step of steps) {
    if ('think' in step) {
      if (o.thinking) out.push({ type: 'think', text: renderTemplate(step.think, vars) });
    } else if ('text' in step) {
      out.push({ type: 'text', text: renderTemplate(step.text, vars) });
    } else if ('tool_call' in step) {
      const args = renderJson(step.tool_call.args ?? {}, ctx, vars);
      out.push({
        type: 'tool_call',
        name: step.tool_call.name,
        args: typeof args === 'string' ? args : JSON.stringify(args),
        ...(step.tool_call.id ? { id: step.tool_call.id } : {}),
      });
    } else {
      out.push({ type: 'json', value: renderJson(step.json, ctx, vars) });
    }
  }

  if (ctx.responseFormat !== 'text') {
    // Structured output: reasoning may precede it, but the answer is exactly one JSON document.
    const json = out.find((s): s is Extract<ResolvedStep, { type: 'json' }> => s.type === 'json');
    const value = json ? json.value : ctx.schema ? synthesizeFromSchema(ctx.schema) : {};
    return [...out.filter((s) => s.type === 'think'), { type: 'json', value }];
  }

  const choice = o.toolChoice;
  if (choice === 'none') {
    const kept = out.filter((s) => s.type !== 'tool_call');
    return kept.some((s) => s.type !== 'think') ? kept : [...kept, { type: 'text', text: 'OK.' }];
  }
  const forced =
    choice && typeof choice === 'object' ? (choice as { function?: { name?: string } }).function?.name : undefined;
  const required = choice === 'required' || forced !== undefined;
  if (required) {
    const calls = out.filter((s) => s.type === 'tool_call');
    const satisfied = forced ? calls.some((c) => c.name === forced) : calls.length > 0;
    if (!satisfied) {
      const tool = (o.tools ?? []).find((t) => (forced ? t.function?.name === forced : Boolean(t.function?.name)));
      const name = forced ?? tool?.function?.name;
      if (name) {
        const args = synthesizeFromSchema(tool?.function?.parameters ?? { type: 'object' });
        return [...out.filter((s) => s.type === 'think'), { type: 'tool_call', name, args: JSON.stringify(args) }];
      }
    }
  }
  return out;
}
