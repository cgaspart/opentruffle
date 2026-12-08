import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type AgentApi,
  ContextItemDraft,
  type ContextSink,
  type Logger,
  NotificationDraft,
  type Notifier,
  type ToolCtx,
} from '@opentruffle/shared';
import { z } from 'zod';
import { RpcFault, type RpcHandlers } from './bridge.js';
import { KvError, type KvStore } from './kv.js';

// ---------------------------------------------------------------------------
// What `ot.*` does in core (§4.10). `ot.call_tool` goes through `agent.callTool`, which resolves
// built-ins and app tools, runs the permission gate with the invocation's trigger, writes the
// audit log and parks writes that need approval. `ot.notify` and `ot.submit_context` reach the
// notifier and the proactive context sink; `ot.kv` is the tool's own store.
// ---------------------------------------------------------------------------

/** Nesting depth of `tool_run` → `ot.call_tool('tool_run')` → …; bounded by MAX_TOOL_DEPTH. */
export const toolDepth = new AsyncLocalStorage<number>();
export const MAX_TOOL_DEPTH = 3;

export const RPC_LIMITS = {
  toolCalls: 100,
  notifications: 5,
  contextItems: 50,
  /** Structured data returned to the tool per call. */
  maxDataBytes: 4 * 1024 * 1024,
} as const;

/** Tools a sandboxed tool may not call. */
export const SANDBOX_DENIED_TOOLS: ReadonlySet<string> = new Set(['tool_create']);

/** `context_items.app_id` for items a self-authored tool submits. */
export const toolAppId = (name: string) => `tool.${name}`;

export interface RpcDeps {
  agent: Pick<AgentApi, 'callTool'>;
  notifier: Notifier;
  sink: ContextSink;
  kv: KvStore;
  log: Logger;
}

const CallToolParams = z.object({
  name: z.string().min(1).max(256),
  args: z.record(z.string(), z.unknown()).default({}),
});
const NotifyParams = z.object({
  title: z.string().min(1).max(200),
  body: z.string().max(4000).default(''),
  urgency: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  link: z.string().max(2000).optional(),
});
const SubmitParams = z.object({
  content: z.string().min(1).max(20_000),
  uris: z.array(z.string().max(2000)).max(20).default([]),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  external_id: z.string().max(500).optional(),
  occurred_at: z.number().int().optional(),
});
const KeyParams = z.object({ key: z.string() });
const SetParams = z.object({ key: z.string(), value: z.unknown() });

function params<T extends z.ZodType>(schema: T, v: unknown, method: string): z.infer<T> {
  const r = schema.safeParse(v);
  if (!r.success) throw new RpcFault('invalid_params', `${method}: ${z.prettifyError(r.error)}`);
  return r.data;
}

/**
 * RPC handlers for one invocation of tool `name` started by a call with `ctx`, running at nesting
 * `depth` (1 for a tool_run the agent made). Calls the tool makes run at that depth, so a nested
 * `tool_run` sees it through `toolDepth`.
 */
export function createRpcHandlers(name: string, ctx: ToolCtx, deps: RpcDeps, depth = 1): RpcHandlers {
  const counts = { tools: 0, notifications: 0, context: 0 };
  const log = deps.log.child({ tool: name, run_id: ctx.runId });
  return {
    progress: (msg) => ctx.progress(msg.slice(0, 200)),
    log: (level, msg) => {
      const fn = level === 'error' ? log.error : level === 'warn' || level === 'warning' ? log.warn : log.info;
      fn.call(log, `tool ${name}: ${msg}`);
    },
    async request(method, raw) {
      switch (method) {
        case 'call_tool': {
          const p = params(CallToolParams, raw, method);
          if (SANDBOX_DENIED_TOOLS.has(p.name)) {
            throw new RpcFault('forbidden', `${p.name} cannot be called from a self-authored tool`);
          }
          if (++counts.tools > RPC_LIMITS.toolCalls) {
            throw new RpcFault('limit', `too many tool calls in one run (limit ${RPC_LIMITS.toolCalls})`);
          }
          ctx.progress(`${name} → ${p.name}`);
          const r = await toolDepth.run(depth, () =>
            deps.agent.callTool(p.name, p.args, {
              runId: ctx.runId,
              threadId: ctx.threadId,
              trigger: ctx.trigger,
              ...(ctx.cardId ? { cardId: ctx.cardId } : {}),
              signal: ctx.signal,
            }),
          );
          if ('approval' in r) {
            return {
              approval: {
                id: r.approval.id,
                tool: r.approval.tool,
                reason: r.approval.reason,
                state: r.approval.state,
              },
            };
          }
          let data = r.data ?? null;
          if (data !== null) {
            try {
              if (Buffer.byteLength(JSON.stringify(data)) > RPC_LIMITS.maxDataBytes) data = null;
            } catch {
              data = null;
            }
          }
          return {
            content: r.content,
            data,
            is_error: r.isError === true,
            ...(r.citations?.length ? { citations: r.citations } : {}),
          };
        }
        case 'notify': {
          const p = params(NotifyParams, raw, method);
          if (++counts.notifications > RPC_LIMITS.notifications) {
            throw new RpcFault('limit', `too many notifications in one run (limit ${RPC_LIMITS.notifications})`);
          }
          const draft = NotificationDraft.parse({ ...p, tag: `tool:${name}:${p.title}`.slice(0, 200) });
          await deps.notifier.notify(draft);
          return { sent: true };
        }
        case 'submit_context': {
          const p = params(SubmitParams, raw, method);
          if (++counts.context > RPC_LIMITS.contextItems) {
            throw new RpcFault('limit', `too many context items in one run (limit ${RPC_LIMITS.contextItems})`);
          }
          const item = ContextItemDraft.parse({ app_id: toolAppId(name), connection_id: null, ...p });
          await deps.sink.submit(item);
          return { submitted: true };
        }
        case 'kv.get':
          return kv(() => deps.kv.get(params(KeyParams, raw, method).key));
        case 'kv.set': {
          const p = params(SetParams, raw, method);
          return kv(() => {
            deps.kv.set(p.key, p.value);
            return { ok: true };
          });
        }
        case 'kv.delete':
          return kv(() => ({ deleted: deps.kv.delete(params(KeyParams, raw, method).key) }));
        case 'kv.keys':
          return kv(() => ({ keys: deps.kv.keys() }));
        default:
          throw new RpcFault('unknown_method', `unknown method ${method}`);
      }
    },
  };
}

function kv<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof KvError) throw new RpcFault('kv', err.message);
    throw err;
  }
}
