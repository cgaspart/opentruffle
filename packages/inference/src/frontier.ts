/**
 * Frontier handoff (§1.5 A20, §4.2 `ask_frontier`): optionally send one prompt to Anthropic or
 * OpenAI. Off by default, blocked in air-gap mode, keys read from the vault. The `ask_frontier`
 * tool lives here too (provider id 'inference').
 */
import Anthropic from '@anthropic-ai/sdk';
import {
  type CreateFrontier,
  type FrontierClient,
  type FrontierProvider,
  FrontierRequest,
  type InferenceDeps,
  type KernelDeps,
  type SettingsRepo,
  type Tool,
  type ToolProvider,
  type ToolResult,
} from '@opentruffle/shared';

/** Vault keys holding the provider API keys. */
export const FRONTIER_SECRET_KEYS: Record<FrontierProvider, string> = {
  anthropic: 'frontier.anthropic.api_key',
  openai: 'frontier.openai.api_key',
};

/** Model used when Settings → Privacy → frontier leaves the model empty. */
export const DEFAULT_FRONTIER_MODELS: Record<FrontierProvider, string> = {
  anthropic: 'claude-opus-5-6',
  openai: 'gpt-6.3-astra',
};

/** Anthropic models that accept server-side refusal fallbacks (`fallbacks: "default"`). */
const ANTHROPIC_FALLBACK_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
]);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export type FrontierErrorCode =
  | 'disabled'
  | 'airgap'
  | 'no_key'
  | 'auth'
  | 'rate_limited'
  | 'refusal'
  | 'network'
  | 'http';

export class FrontierError extends Error {
  constructor(
    readonly code: FrontierErrorCode,
    message: string,
    o?: { cause?: unknown },
  ) {
    super(message, o);
    this.name = 'FrontierError';
  }
}

export interface FrontierOptions extends InferenceDeps {
  settings: SettingsRepo;
  secret(key: string): Promise<string | undefined>;
  /** API base URLs (tests point these at a mock). */
  anthropicBaseUrl?: string;
  openaiBaseUrl?: string;
  /** Output cap per answer (default 16000). */
  maxTokens?: number;
}

export interface FrontierAnswer {
  text: string;
  provider: FrontierProvider;
  model: string;
}

export interface FrontierClientControl extends FrontierClient {
  /** Like ask() but also reports which provider and model answered. */
  askDetailed(prompt: string, o?: { signal?: AbortSignal }): Promise<FrontierAnswer>;
  /** Why the client is unavailable (null when available). */
  unavailableReason(): FrontierErrorCode | null;
}

export function createFrontierClient(o: FrontierOptions): FrontierClientControl {
  const doFetch = o.fetch ?? fetch;
  const maxTokens = o.maxTokens ?? 16_000;
  const log = o.log.child({ mod: 'frontier' });

  function unavailableReason(): FrontierErrorCode | null {
    const f = o.settings.get('frontier');
    if (!f.enabled || !f.provider) return 'disabled';
    if (o.settings.get('airgap')) return 'airgap';
    return null;
  }

  async function askAnthropic(apiKey: string, model: string, prompt: string, signal?: AbortSignal): Promise<string> {
    const client = new Anthropic({
      apiKey,
      fetch: doFetch,
      maxRetries: 2,
      ...(o.anthropicBaseUrl ? { baseURL: o.anthropicBaseUrl } : {}),
    });
    const messages = [{ role: 'user' as const, content: prompt }];
    try {
      const msg = ANTHROPIC_FALLBACK_MODELS.has(model)
        ? await client.beta.messages.create(
            { model, max_tokens: maxTokens, messages, betas: [FALLBACK_BETA], fallbacks: 'default' },
            signal ? { signal } : undefined,
          )
        : await client.messages.create({ model, max_tokens: maxTokens, messages }, signal ? { signal } : undefined);
      if (msg.stop_reason === 'refusal') {
        throw new FrontierError('refusal', `${model} declined to answer this request`);
      }
      const text = msg.content
        .filter((b): b is Extract<(typeof msg.content)[number], { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      if (msg.stop_reason === 'max_tokens') log.warn('frontier answer hit max_tokens', { model });
      return text;
    } catch (e) {
      if (e instanceof FrontierError) throw e;
      if (signal?.aborted) throw signal.reason ?? e;
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
        throw new FrontierError('auth', `Anthropic rejected the API key: ${e.message}`, { cause: e });
      }
      if (e instanceof Anthropic.RateLimitError) {
        throw new FrontierError('rate_limited', `Anthropic rate limit: ${e.message}`, { cause: e });
      }
      if (e instanceof Anthropic.APIConnectionError) {
        throw new FrontierError('network', `Anthropic unreachable: ${e.message}`, { cause: e });
      }
      if (e instanceof Anthropic.APIError) {
        throw new FrontierError('http', `Anthropic API error ${e.status ?? ''}: ${e.message}`, { cause: e });
      }
      throw e;
    }
  }

  async function askOpenAI(apiKey: string, model: string, prompt: string, signal?: AbortSignal): Promise<string> {
    const base = (o.openaiBaseUrl ?? 'https://api.openai.com').replace(/\/+$/, '');
    const timeout = AbortSignal.timeout(120_000);
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await doFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          max_completion_tokens: maxTokens,
        }),
        signal: reqSignal,
      });
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      throw new FrontierError('network', `OpenAI unreachable: ${(e as Error).message}`, { cause: e });
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      throw new FrontierError('network', `OpenAI response read failed: ${(e as Error).message}`, { cause: e });
    }
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? msg;
      } catch {
        // keep raw text
      }
      if (res.status === 401 || res.status === 403)
        throw new FrontierError('auth', `OpenAI rejected the API key: ${msg}`);
      if (res.status === 429) throw new FrontierError('rate_limited', `OpenAI rate limit: ${msg}`);
      throw new FrontierError('http', `OpenAI API error ${res.status}: ${msg}`);
    }
    let body: {
      choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[];
    };
    try {
      body = JSON.parse(text) as typeof body;
    } catch (e) {
      throw new FrontierError('http', `OpenAI returned invalid JSON: ${text.slice(0, 200)}`, { cause: e });
    }
    const choice = body.choices?.[0];
    if (choice?.message?.refusal) throw new FrontierError('refusal', `${model} declined: ${choice.message.refusal}`);
    if (choice?.finish_reason === 'content_filter') {
      throw new FrontierError('refusal', `${model} filtered this request`);
    }
    return (choice?.message?.content ?? '').trim();
  }

  async function askDetailed(prompt: string, opt: { signal?: AbortSignal } = {}): Promise<FrontierAnswer> {
    const reason = unavailableReason();
    if (reason === 'airgap') throw new FrontierError('airgap', 'Frontier handoff is blocked in air-gap mode');
    if (reason) throw new FrontierError('disabled', 'Frontier handoff is not enabled (Settings → Privacy)');
    const f = o.settings.get('frontier');
    const provider = f.provider as FrontierProvider;
    const model = f.model?.trim() || DEFAULT_FRONTIER_MODELS[provider];
    const apiKey = await o.secret(FRONTIER_SECRET_KEYS[provider]);
    if (!apiKey)
      throw new FrontierError('no_key', `No ${provider} API key in the vault (${FRONTIER_SECRET_KEYS[provider]})`);
    log.info('frontier handoff', { provider, model, prompt_chars: prompt.length });
    const text =
      provider === 'anthropic'
        ? await askAnthropic(apiKey, model, prompt, opt.signal)
        : await askOpenAI(apiKey, model, prompt, opt.signal);
    return { text, provider, model };
  }

  return {
    available: () => unavailableReason() === null,
    provider: () => {
      const f = o.settings.get('frontier');
      return f.enabled ? f.provider : null;
    },
    ask: async (prompt, opt) => (await askDetailed(prompt, opt)).text,
    askDetailed,
    unavailableReason,
  };
}

export const createFrontier: CreateFrontier = (deps) => createFrontierClient(deps);

// ---------------------------------------------------------------------------
// ask_frontier tool (§4.2)
// ---------------------------------------------------------------------------

export interface FrontierToolDeps extends Pick<KernelDeps, 'db' | 'settings' | 'log'> {
  frontier: FrontierClient & Partial<Pick<FrontierClientControl, 'askDetailed'>>;
  /** Cap on the context taken from include_node_ids (default 60k chars). */
  maxContextChars?: number;
}

interface NodeRow {
  id: number;
  thread_id: number;
  role: string;
  kind: string;
  content: string;
}

export const ASK_FRONTIER_TOOL = 'ask_frontier';

/** Builds the prompt sent to the frontier model, quoting the selected nodes as context. */
export function frontierPrompt(prompt: string, nodes: NodeRow[], maxChars: number): string {
  if (nodes.length === 0) return prompt;
  let budget = maxChars;
  const blocks: string[] = [];
  for (const n of nodes) {
    if (budget <= 0) break;
    const body = n.content.length > budget ? `${n.content.slice(0, budget)}…` : n.content;
    budget -= body.length;
    blocks.push(`<node id="${n.id}" role="${n.role}" kind="${n.kind}">\n${body}\n</node>`);
  }
  return `${prompt}\n\nContext from the conversation:\n${blocks.join('\n')}`;
}

export function frontierTools(deps: FrontierToolDeps): ToolProvider {
  const maxChars = deps.maxContextChars ?? 60_000;
  const perUse = () => deps.settings.get('frontier').approval === 'per_use';
  const aborted = (): ToolResult => ({ content: 'Frontier request aborted (run interrupted).', isError: true });
  const tool = (): Tool => ({
    name: ASK_FRONTIER_TOOL,
    description:
      "Hand a question to a frontier cloud model (the user's configured Anthropic or OpenAI account) and return its answer. " +
      'Use only when the task clearly needs a stronger model. The prompt and any included nodes leave the device.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The self-contained question or task for the frontier model.' },
        include_node_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Conversation node ids to include as context.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    // Data leaves the device, so the tool is never read-only. The §4.3 gate has no "always ask"
    // annotation (ALWAYS_APPROVE_TOOLS in shared/tools.ts is a fixed list without ask_frontier;
    // reported as a contract gap), and `destructiveHint` only marks a write, which read_write
    // allows without asking. For approval 'per_use' the tool is therefore tagged `payment`: under
    // read_write the gate then always asks (unless the user set "auto-pay under $X", which has no
    // amount to compare here), proactive triggers ask, auto_review goes to the reviewer and
    // read_only denies. The getters read the live setting, so a change applies without
    // rebuilding the toolset.
    annotations: {
      readOnlyHint: false,
      get destructiveHint() {
        return perUse();
      },
      get payment() {
        return perUse();
      },
    },
    async execute(args, ctx) {
      const parsed = FrontierRequest.safeParse(args);
      if (!parsed.success) return { content: `invalid arguments: ${parsed.error.message}`, isError: true };
      if (ctx.signal.aborted) return aborted();
      if (!deps.frontier.available()) {
        return { content: 'Frontier handoff is not available (disabled or air-gap mode).', isError: true };
      }
      const ids = [...new Set(parsed.data.include_node_ids ?? [])];
      if (ids.length > 100) {
        return { content: `too many include_node_ids (${ids.length}, max 100)`, isError: true };
      }
      let nodes: NodeRow[] = [];
      if (ids.length > 0) {
        // Only nodes of the calling thread may leave the device: other conversations and System
        // threads stay local even if the model (or an injected prompt) names their ids.
        const rows = deps.db
          .prepare<NodeRow>(
            `SELECT id, thread_id, role, kind, content FROM nodes WHERE thread_id = ? AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
          )
          .all(ctx.threadId, ...ids);
        nodes = rows.filter((r) => r.thread_id === ctx.threadId);
        const missing = ids.filter((id) => !nodes.some((r) => r.id === id));
        if (missing.length > 0) {
          return { content: `unknown node ids (not in this thread): ${missing.join(', ')}`, isError: true };
        }
      }
      const full = frontierPrompt(parsed.data.prompt, nodes, maxChars);
      const opt = { signal: ctx.signal };
      try {
        if (deps.frontier.askDetailed) {
          const a = await deps.frontier.askDetailed(full, opt);
          return { content: a.text, data: { provider: a.provider, model: a.model, included_node_ids: ids } };
        }
        const text = await deps.frontier.ask(full, opt);
        return { content: text, data: { provider: deps.frontier.provider(), included_node_ids: ids } };
      } catch (e) {
        if (ctx.signal.aborted) return aborted();
        deps.log.warn('ask_frontier failed', { err: (e as Error).message });
        return { content: `Frontier request failed: ${(e as Error).message}`, isError: true };
      }
    },
  });
  return {
    id: 'inference',
    tools: () => (deps.frontier.available() ? [tool()] : []),
  };
}
