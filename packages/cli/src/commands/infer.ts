import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { openaiRoutes } from '@opentruffle/shared';
import { type Args, bool, type Command, intOption, list, numberOption, str } from '../command.js';
import type { Ctx } from '../context.js';
import { CliError, EXIT, errorMessage, isAbortError, UsageError } from '../exit.js';
import { type ApiClient, apiError } from '../http/client.js';
import { McpClient, type McpTool, toolResultText } from '../http/mcp.js';
import { parseSse } from '../http/sse.js';
import { readBody } from '../http/transport.js';

/**
 * `ot infer`: talk to the box's OpenAI-compatible endpoint (`/v1/chat/completions`, API key with
 * scope `infer`, §3.4) directly, without the agent: no memory, no tools unless `--mcp` hands the
 * model the box's own MCP tools (`/mcp`), which the CLI then runs in a loop.
 */

/** A part of a multimodal user message (OpenAI shape, as llama-server and Gufo take it). */
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface CompletionResult {
  text: string;
  reasoning: string;
  tool_calls: ToolCall[];
  finish_reason: string | null;
  model: string | null;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
}

export interface InferSettings {
  model?: string;
  reasoning: boolean | undefined;
  maxTokens?: number;
  temperature?: number;
  stream: boolean;
}

const MAX_TOOL_ROUNDS = 8;

// ---------------------------------------------------------------------------
// Image input (`--attach`, `/attach`): images go to the engine inline as data: URLs (the if2
// API takes jpeg, png and bmp; the engine's decoder also reads gif). Remote http(s) URLs are
// passed through for the engine to fetch.
// ---------------------------------------------------------------------------

/** Largest image sent inline (before base64). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Most images one message may carry. */
export const MAX_IMAGES_PER_MESSAGE = 8;

export interface ImageAttachment {
  /** What the user named (file name or URL), for listings. */
  name: string;
  mime: string | null;
  bytes: number | null;
  /** `data:<mime>;base64,…` or the http(s) URL. */
  url: string;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The image type from its first bytes (extensions lie); null when it is not a supported image. */
export function sniffImageMime(data: Buffer): string | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (data.length >= 26 && data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp';
  return null;
}

const MIB = 1024 * 1024;

/** Read an image file (or take an http(s) / data: URL) for a user message. */
export function loadImage(cwd: string, ref: string, home?: string): ImageAttachment {
  const r = ref.trim();
  if (!r) throw new UsageError('missing image path or URL');
  if (/^https?:\/\//i.test(r)) {
    if (!URL.canParse(r)) throw new UsageError(`not a valid URL: ${r}`);
    return { name: r, mime: null, bytes: null, url: r };
  }
  if (/^data:/i.test(r)) {
    const m = /^data:(image\/(?:png|jpeg|gif|bmp));base64,([A-Za-z0-9+/=]+)$/i.exec(r);
    if (!m) throw new UsageError('a data: URL must be a base64 png, jpeg, gif or bmp image');
    const bytes = Math.floor((m[2]!.length * 3) / 4);
    if (bytes > MAX_IMAGE_BYTES) throw new UsageError(`the image is larger than ${MAX_IMAGE_BYTES / MIB} MiB`);
    return { name: 'data URL', mime: m[1]!.toLowerCase(), bytes, url: r };
  }
  const path = resolve(cwd, home ? r.replace(/^~(?=\/)/, home) : r);
  let data: Buffer;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > MAX_IMAGE_BYTES) {
      throw new CliError(
        `${r} is ${(st.size / MIB).toFixed(1)} MiB; images are limited to ${MAX_IMAGE_BYTES / MIB} MiB`,
        EXIT.usage,
      );
    }
    data = readFileSync(path);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`cannot read ${r}: ${errorMessage(err)}`, EXIT.usage);
  }
  const mime = sniffImageMime(data);
  if (!mime) throw new CliError(`${r} is not a png, jpeg, gif or bmp image`, EXIT.usage);
  return { name: basename(path), mime, bytes: data.length, url: `data:${mime};base64,${data.toString('base64')}` };
}

/** A user message: plain text, or text plus image parts. */
export function userMessage(text: string, images: readonly ImageAttachment[]): ChatMessage {
  if (!images.length) return { role: 'user', content: text };
  if (images.length > MAX_IMAGES_PER_MESSAGE) {
    throw new UsageError(`at most ${MAX_IMAGES_PER_MESSAGE} images per message`);
  }
  return {
    role: 'user',
    content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...images.map((i) => ({ type: 'image_url' as const, image_url: { url: i.url } })),
    ],
  };
}

export const describeImage = (i: ImageAttachment): string =>
  `${i.name}${i.mime ? ` (${i.mime}${i.bytes !== null ? `, ${Math.max(1, Math.round(i.bytes / 1024))} KiB` : ''})` : ''}`;
const CHAT_PATH = openaiRoutes['POST /v1/chat/completions'].path;

interface StreamChunk {
  model?: string;
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: CompletionResult['usage'];
}

interface FullCompletion {
  model?: string;
  choices?: {
    message?: { content?: string | null; reasoning_content?: string | null; tool_calls?: ToolCall[] };
    finish_reason?: string | null;
  }[];
  usage?: CompletionResult['usage'];
}

/** Merge streamed tool-call fragments (by index) into whole calls. */
export function mergeToolCallDeltas(
  acc: ToolCall[],
  deltas: NonNullable<NonNullable<NonNullable<StreamChunk['choices']>[number]['delta']>['tool_calls']>,
): void {
  for (const d of deltas) {
    const i = d.index ?? acc.length;
    acc[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
    const call = acc[i]!;
    if (d.id) call.id = d.id;
    if (d.function?.name) call.function.name += d.function.name;
    if (d.function?.arguments) call.function.arguments += d.function.arguments;
  }
}

/** One chat completion; streams text to `onText` / reasoning to `onReasoning` when streaming. */
export async function complete(
  client: ApiClient,
  messages: ChatMessage[],
  s: InferSettings & {
    tools?: unknown[];
    signal?: AbortSignal;
    onText?: (t: string) => void;
    onReasoning?: (t: string) => void;
  },
): Promise<CompletionResult> {
  const body = {
    ...(s.model ? { model: s.model } : {}),
    messages,
    stream: s.stream,
    ...(s.stream ? { stream_options: { include_usage: true } } : {}),
    ...(s.tools?.length ? { tools: s.tools, tool_choice: 'auto' } : {}),
    ...(s.reasoning !== undefined ? { reasoning: { enabled: s.reasoning } } : {}),
    ...(s.maxTokens ? { max_tokens: s.maxTokens } : {}),
    ...(s.temperature !== undefined ? { temperature: s.temperature } : {}),
  };
  const res = await client.open('POST', CHAT_PATH, {
    json: body,
    headers: { accept: s.stream ? 'text/event-stream' : 'application/json' },
    ...(s.signal ? { signal: s.signal } : {}),
    timeoutMs: 600_000,
  });
  if (res.status < 200 || res.status >= 300) {
    const buf = await readBody(res.body).catch(() => Buffer.alloc(0));
    throw apiError({ status: res.status, headers: res.headers, body: buf }, `POST ${CHAT_PATH}`);
  }
  const type = String(res.headers['content-type'] ?? '');
  if (!s.stream || !type.includes('text/event-stream')) {
    const buf = await readBody(res.body);
    let j: FullCompletion;
    try {
      j = JSON.parse(buf.toString('utf8')) as FullCompletion;
    } catch {
      throw new CliError(`POST ${CHAT_PATH}: response is not JSON`);
    }
    const m = j.choices?.[0]?.message;
    const text = m?.content ?? '';
    if (text) s.onText?.(text);
    return {
      text,
      reasoning: m?.reasoning_content ?? '',
      tool_calls: m?.tool_calls ?? [],
      finish_reason: j.choices?.[0]?.finish_reason ?? null,
      model: j.model ?? null,
      usage: j.usage ?? null,
    };
  }
  const out: CompletionResult = {
    text: '',
    reasoning: '',
    tool_calls: [],
    finish_reason: null,
    model: null,
    usage: null,
  };
  try {
    for await (const frame of parseSse(res.body)) {
      if (frame.data === '[DONE]') break;
      let j: StreamChunk & { error?: { message?: string } };
      try {
        j = JSON.parse(frame.data) as typeof j;
      } catch {
        continue;
      }
      if (j.error) throw new CliError(`the engine reported an error: ${j.error.message ?? JSON.stringify(j.error)}`);
      if (j.model) out.model = j.model;
      if (j.usage) out.usage = j.usage;
      const c = j.choices?.[0];
      if (!c) continue;
      if (c.delta?.reasoning_content) {
        out.reasoning += c.delta.reasoning_content;
        s.onReasoning?.(c.delta.reasoning_content);
      }
      if (c.delta?.content) {
        out.text += c.delta.content;
        s.onText?.(c.delta.content);
      }
      if (c.delta?.tool_calls) mergeToolCallDeltas(out.tool_calls, c.delta.tool_calls);
      if (c.finish_reason) out.finish_reason = c.finish_reason;
    }
  } finally {
    res.body.destroy();
  }
  out.tool_calls = out.tool_calls.filter(Boolean);
  return out;
}

export const mcpToolsAsOpenAi = (tools: McpTool[]) =>
  tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.inputSchema ?? { type: 'object', properties: {} },
    },
  }));

export interface TurnResult extends CompletionResult {
  /** Tool calls the CLI ran through MCP, in order. */
  tools_run: { name: string; arguments: unknown; result: string; is_error: boolean }[];
}

/**
 * One user turn: complete, run any MCP tool calls, feed the results back, until the model answers
 * without tool calls (or MAX_TOOL_ROUNDS). Appends everything to `messages`.
 */
export async function runTurn(
  client: ApiClient,
  messages: ChatMessage[],
  s: InferSettings & {
    mcp: McpClient | null;
    tools: McpTool[];
    signal?: AbortSignal;
    onText?: (t: string) => void;
    onReasoning?: (t: string) => void;
    onTool?: (name: string, args: string) => void;
  },
): Promise<TurnResult> {
  const toolsRun: TurnResult['tools_run'] = [];
  const oaTools = s.mcp ? mcpToolsAsOpenAi(s.tools) : [];
  for (let round = 0; ; round++) {
    const r = await complete(client, messages, { ...s, tools: oaTools });
    messages.push({
      role: 'assistant',
      content: r.text || null,
      ...(r.tool_calls.length ? { tool_calls: r.tool_calls } : {}),
    });
    if (!r.tool_calls.length || !s.mcp) return { ...r, tools_run: toolsRun };
    if (round >= MAX_TOOL_ROUNDS) {
      throw new CliError(`the model kept calling tools after ${MAX_TOOL_ROUNDS} rounds; stopping`);
    }
    for (const call of r.tool_calls) {
      s.onTool?.(call.function.name, call.function.arguments);
      let args: Record<string, unknown> = {};
      let result: string;
      let isError = false;
      try {
        args = call.function.arguments.trim() ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
        const res = await s.mcp.callTool(call.function.name, args, s.signal);
        result = toolResultText(res);
        isError = Boolean(res.isError);
      } catch (err) {
        // An aborted request can surface as a plain `Error: aborted` (ECONNRESET): ask the signal.
        if (s.signal?.aborted || isAbortError(err)) throw err;
        result = `Error: ${errorMessage(err)}`;
        isError = true;
      }
      toolsRun.push({ name: call.function.name, arguments: args, result, is_error: isError });
      messages.push({ role: 'tool', tool_call_id: call.id || call.function.name, content: result });
    }
  }
}

function settingsFrom(ctx: Ctx, a: Args): InferSettings {
  const r = str(a, 'reasoning');
  if (r !== undefined && !['on', 'off'].includes(r)) throw new UsageError('--reasoning must be on or off');
  const maxTokens = intOption(a, 'max-tokens', { min: 1 });
  const temperature = numberOption(a, 'temperature', { min: 0 });
  const model = str(a, 'model');
  return {
    ...(model ? { model } : {}),
    reasoning: r === undefined ? undefined : r === 'on',
    ...(maxTokens ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    stream: !bool(a, 'no-stream') && !ctx.json,
  };
}

function systemPrompt(ctx: Ctx, a: Args): string | undefined {
  const file = str(a, 'system-file');
  if (file) {
    try {
      return readFileSync(resolve(ctx.deps.cwd, file), 'utf8');
    } catch (err) {
      throw new CliError(`cannot read ${file}: ${errorMessage(err)}`, EXIT.usage);
    }
  }
  return str(a, 'system');
}

async function connectMcp(
  ctx: Ctx,
  client: ApiClient,
  signal?: AbortSignal,
): Promise<{ mcp: McpClient; tools: McpTool[] }> {
  const mcp = new McpClient(client, ctx.deps.version);
  const tools = await mcp.listTools(signal);
  return { mcp, tools };
}

const REPL_HELP = `Commands:
  /help                 this help
  /attach <file|url>    add an image (png, jpeg, gif, bmp) to your next message
  /attach               list the images waiting for your next message
  /detach               drop them
  /reset                forget the conversation (keeps the system prompt)
  /system [text]        show or set the system prompt (resets the conversation)
  /reasoning on|off     turn reasoning on or off (default: the server's)
  /model [id]           show or set the model
  /temperature [t|off]  show or set the sampling temperature
  /max-tokens [n|off]   show or set the answer length limit
  /mcp [on|off]         list the box's MCP tools, or give them to the model
  /exit                 quit (or Ctrl-D)
Ctrl-C stops the current answer.`;

async function repl(ctx: Ctx, client: ApiClient, a: Args): Promise<number> {
  const s = settingsFrom(ctx, a);
  let system = systemPrompt(ctx, a);
  const messages: ChatMessage[] = system ? [{ role: 'system', content: system }] : [];
  let mcp: McpClient | null = null;
  let tools: McpTool[] = [];
  if (bool(a, 'mcp')) ({ mcp, tools } = await connectMcp(ctx, client));
  const showReasoning = bool(a, 'show-reasoning');
  const attachArgs = list(a, 'attach');
  if (attachArgs.length > MAX_IMAGES_PER_MESSAGE) {
    throw new UsageError(`at most ${MAX_IMAGES_PER_MESSAGE} images per message`);
  }
  let pending: ImageAttachment[] = attachArgs.map((f) => loadImage(ctx.deps.cwd, f, ctx.env.HOME));
  if (pending.length) ctx.err(`${pending.length} image(s) will go with your first message`);
  ctx.err(
    `Connected to ${client.origin}${CHAT_PATH}${mcp ? ` with ${tools.length} MCP tools` : ''}. /help for commands, Ctrl-D to quit.`,
  );
  for (;;) {
    const line = await ctx.io.prompt('infer › ');
    if (line === null) break;
    const input = line.trim();
    if (!input) continue;
    try {
      if (input.startsWith('/')) {
        const [cmd = '', ...rest] = input.slice(1).split(/\s+/);
        const arg = rest.join(' ').trim();
        if (cmd === 'exit' || cmd === 'quit') break;
        if (cmd === 'help') ctx.err(REPL_HELP);
        else if (cmd === 'reset') {
          messages.splice(0, messages.length, ...(system ? [{ role: 'system' as const, content: system }] : []));
          ctx.err('conversation cleared');
        } else if (cmd === 'system') {
          if (!arg) ctx.err(system ? `system prompt: ${system}` : 'no system prompt');
          else {
            system = arg;
            messages.splice(0, messages.length, { role: 'system', content: system });
            ctx.err('system prompt set; conversation cleared');
          }
        } else if (cmd === 'reasoning') {
          if (arg !== 'on' && arg !== 'off')
            ctx.err(
              `reasoning ${s.reasoning === undefined ? 'default' : s.reasoning ? 'on' : 'off'} (/reasoning on|off)`,
            );
          else {
            s.reasoning = arg === 'on';
            ctx.err(`reasoning ${arg}`);
          }
        } else if (cmd === 'model') {
          if (arg) s.model = arg;
          ctx.err(`model ${s.model ?? '(server default)'}`);
        } else if (cmd === 'attach') {
          if (arg) {
            if (pending.length >= MAX_IMAGES_PER_MESSAGE)
              throw new UsageError(`at most ${MAX_IMAGES_PER_MESSAGE} images per message`);
            const img = loadImage(ctx.deps.cwd, arg, ctx.env.HOME);
            pending.push(img);
            ctx.err(`attached ${describeImage(img)}; it goes with your next message`);
          } else if (!pending.length) ctx.err('no images attached (/attach <file|url>)');
          else for (const i of pending) ctx.err(`  ${describeImage(i)}`);
        } else if (cmd === 'detach') {
          ctx.err(pending.length ? `dropped ${pending.length} image(s)` : 'no images attached');
          pending = [];
        } else if (cmd === 'temperature' || cmd === 'temp') {
          if (arg === 'off') delete s.temperature;
          else if (arg) {
            const t = Number(arg);
            if (!Number.isFinite(t) || t < 0) throw new UsageError('/temperature takes a number ≥ 0 or off');
            s.temperature = t;
          }
          ctx.err(`temperature ${s.temperature ?? '(server default)'}`);
        } else if (cmd === 'max-tokens') {
          if (arg === 'off') delete s.maxTokens;
          else if (arg) {
            if (!/^\d+$/.test(arg) || Number(arg) < 1)
              throw new UsageError('/max-tokens takes a positive integer or off');
            s.maxTokens = Number(arg);
          }
          ctx.err(`max tokens ${s.maxTokens ?? '(server default)'}`);
        } else if (cmd === 'mcp') {
          if (arg === 'off') {
            mcp = null;
            ctx.err('MCP tools off');
          } else {
            const fresh = await connectMcp(ctx, client);
            tools = fresh.tools;
            if (arg === 'on') {
              mcp = fresh.mcp;
              ctx.err(`MCP tools on (${tools.length})`);
            }
            for (const t of tools) ctx.err(`  ${t.name}${t.description ? `  ${t.description.split('\n')[0]}` : ''}`);
            if (!arg)
              ctx.err(mcp ? 'the model can call these (/mcp off to stop)' : 'give them to the model with /mcp on');
          }
        } else ctx.err(`unknown command /${cmd} (try /help)`);
        continue;
      }
      const images = pending;
      const msg = userMessage(input, images);
      pending = [];
      messages.push(msg);
      const before = messages.length;
      let wroteText = false;
      let turnSignal: AbortSignal | undefined;
      try {
        await ctx.deps.interrupts.scope((signal) => {
          turnSignal = signal;
          return runTurn(client, messages, {
            ...s,
            stream: !bool(a, 'no-stream'),
            mcp,
            tools,
            signal,
            onText: (t) => {
              wroteText = true;
              ctx.io.stdout.write(t);
            },
            ...(showReasoning ? { onReasoning: (t: string) => ctx.io.stderr.write(t) } : {}),
            onTool: (name, args) => ctx.err(`\n→ ${name}(${args})`),
          });
        });
        if (wroteText) ctx.out();
      } catch (err) {
        if (wroteText) ctx.out();
        // Drop the unanswered turn so the next question starts clean; its images stay attached.
        messages.splice(before - 1);
        pending = [...images, ...pending];
        if (turnSignal?.aborted || isAbortError(err)) {
          ctx.err(`stopped${images.length ? ` (${images.length} image(s) still attached)` : ''}`);
          continue;
        }
        throw err;
      }
    } catch (err) {
      ctx.err(`error: ${errorMessage(err)}`);
      if (err instanceof CliError && err.exitCode === EXIT.auth) return err.exitCode;
    }
  }
  return EXIT.ok;
}

export const inferCommand: Command = {
  name: 'infer',
  summary: 'chat with the model directly over /v1 (no agent, no memory); REPL or one-shot',
  usage: '[prompt...]',
  description: `Without a prompt (and with a terminal) starts a REPL; /mcp lists the box's MCP tools and
/mcp on lets the model call them; /attach adds an image to the next message. A prompt argument or piped stdin is one-shot. stdin is
read only when no prompt argument is given, or with --stdin (then appended to the prompt).
Needs an API key with scope infer (and mcp for --mcp).

Examples:
  ot infer "translate to German: good morning"
  git diff | ot infer --system "review this diff" --json
  git diff | ot infer --stdin "summarise this diff in one line"
  ot infer --mcp "what is on my home screen?"
  ot infer --attach receipt.jpg "what did I pay for parking?"`,
  options: {
    model: { type: 'string', value: '<id>', description: 'model id (default: the server default)' },
    system: { type: 'string', value: '<text>', description: 'system prompt' },
    'system-file': { type: 'string', value: '<file>', description: 'system prompt from a file' },
    reasoning: { type: 'string', value: 'on|off', description: 'turn reasoning on or off' },
    'show-reasoning': { type: 'boolean', description: 'print the reasoning on stderr' },
    mcp: { type: 'boolean', description: "let the model call the box's MCP tools" },
    'max-tokens': { type: 'string', value: '<n>', description: 'maximum tokens to generate' },
    temperature: { type: 'string', value: '<t>', description: 'sampling temperature' },
    'no-stream': { type: 'boolean', description: 'wait for the whole answer' },
    timeout: { type: 'string', value: '<seconds>', description: 'give up after this long (one-shot)' },
    stdin: { type: 'boolean', description: 'append stdin to the prompt argument' },
    attach: {
      type: 'string',
      multiple: true,
      value: '<file|url>',
      description: 'send an image (png, jpeg, gif, bmp; up to 20 MiB) with the prompt',
    },
  },
  async run(ctx, a) {
    const client = ctx.client();
    let prompt = a.positionals.join(' ').trim();
    // Like `ot convo`: stdin is the prompt only without a prompt argument (a `while read` loop or
    // an open stdin pipe must not be consumed), unless --stdin asks to append it.
    const readStdin = bool(a, 'stdin') || (!prompt && !ctx.io.stdinIsTTY);
    const piped = readStdin ? (await ctx.io.readStdin()).trim() : '';
    if (piped) prompt = prompt ? `${prompt}\n\n${piped}` : piped;
    if (!prompt) {
      if (ctx.json || !ctx.io.stdinIsTTY) throw new UsageError('missing prompt (pass it as an argument or on stdin)');
      return repl(ctx, client, a);
    }
    const s = settingsFrom(ctx, a);
    const system = systemPrompt(ctx, a);
    const timeout = intOption(a, 'timeout', { min: 1 });
    const attachArgs = list(a, 'attach');
    if (attachArgs.length > MAX_IMAGES_PER_MESSAGE) {
      throw new UsageError(`at most ${MAX_IMAGES_PER_MESSAGE} images per message`);
    }
    const images = attachArgs.map((f) => loadImage(ctx.deps.cwd, f, ctx.env.HOME));
    const messages: ChatMessage[] = [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      userMessage(prompt, images),
    ];
    const started = ctx.deps.now();
    const timedOut = Symbol('timeout');
    let wrote = false;
    try {
      const r = await ctx.deps.interrupts.scope(async (interrupt) => {
        const ac = new AbortController();
        const onInt = () => ac.abort(interrupt.reason);
        interrupt.addEventListener('abort', onInt, { once: true });
        const timer = timeout ? setTimeout(() => ac.abort(timedOut), timeout * 1000) : undefined;
        try {
          const m = bool(a, 'mcp') ? await connectMcp(ctx, client, ac.signal) : { mcp: null, tools: [] };
          return await runTurn(client, messages, {
            ...s,
            ...m,
            signal: ac.signal,
            ...(ctx.json
              ? {}
              : {
                  onText: (t: string) => {
                    wrote = true;
                    ctx.io.stdout.write(t);
                  },
                  ...(bool(a, 'show-reasoning') ? { onReasoning: (t: string) => ctx.io.stderr.write(t) } : {}),
                  onTool: (name: string, args: string) => ctx.err(`→ ${name}(${args})`),
                }),
          });
        } catch (err) {
          if (ac.signal.reason === timedOut) throw new CliError(`no answer within ${timeout} s`, EXIT.timeout);
          // Aborting a streaming response surfaces as `Error: aborted` (ECONNRESET), not AbortError.
          if (ac.signal.aborted) throw new CliError('interrupted', EXIT.interrupted);
          throw err;
        } finally {
          clearTimeout(timer);
          interrupt.removeEventListener('abort', onInt);
        }
      });
      if (ctx.json) {
        ctx.printJson({
          ok: true,
          model: r.model,
          text: r.text,
          reasoning: r.reasoning || null,
          finish_reason: r.finish_reason,
          tool_calls: r.tool_calls,
          tools_run: r.tools_run,
          images: images.map((i) => ({ name: i.name, mime: i.mime, bytes: i.bytes })),
          usage: r.usage,
          wall_ms: ctx.deps.now() - started,
        });
      } else if (wrote && !r.text.endsWith('\n')) ctx.out();
      return EXIT.ok;
    } catch (err) {
      if (wrote) ctx.out();
      if (isAbortError(err)) throw new CliError('interrupted', EXIT.interrupted);
      throw err;
    }
  },
};
