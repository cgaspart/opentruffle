import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type AgentApi,
  API_PREFIX,
  type AttachmentMeta,
  type AttachmentWriter,
  ContextItemDraft,
  type ContextSink,
  type Logger,
  NotificationDraft,
  type Notifier,
  Sha256,
  THREAD_IDS,
  type ToolCtx,
  type WorkspacePort,
} from '@opentruffle/shared';
import { z } from 'zod';
import { RpcFault, type RpcHandlers } from './bridge.js';
import { KvError, type KvStore } from './kv.js';

// ---------------------------------------------------------------------------
// What `ot.*` does in core (§4.10). `ot.call_tool` enforces an explicit allowlist of safe
// read-only built-ins plus qualified installed app tools (`<app>.<conn>.<tool>`), then goes
// through `agent.callTool` (PermissionGate under the calling run's trigger, audit log, approvals).
// `ot.notify` and `ot.submit_context` reach the notifier and proactive context sink; `ot.kv` is
// the tool's own store. One mutable budget (`RpcBudget`) is shared across nested `tool_run` calls.
// ---------------------------------------------------------------------------

/** Mutable RPC budget shared across a top-level tool run and all its nested `tool_run` children. */
export interface RpcBudget {
  tools: number;
  notifications: number;
  context: number;
  attachments: number;
}

export function createRpcBudget(): RpcBudget {
  return { tools: 0, notifications: 0, context: 0, attachments: 0 };
}

/** Server-verified approval issued by `agent.callTool` during this invocation. */
export interface IssuedApproval {
  id: string;
  tool: string;
  reason: string | null;
}

/** The self-authored tool invocation a call comes from: nesting depth, deadline, and shared budget. */
export interface ToolScope {
  /** Nesting depth of `tool_run` → `ot.call_tool('tool_run')` → …; bounded by MAX_TOOL_DEPTH. */
  depth: number;
  /** Epoch ms when the invocation is killed; a nested run gets no more than what is left. */
  deadline: number;
  /** Shared mutable RPC budget across the whole recursive call tree. */
  counts?: RpcBudget;
}

/** Set while a self-authored tool's `ot.call_tool` runs, so a nested `tool_run` sees its parent. */
export const toolScope = new AsyncLocalStorage<ToolScope>();
export const MAX_TOOL_DEPTH = 3;

/** `{{secret:key}}` placeholders (browser_type credentials) are for the agent only, never for tools. */
const SECRET_PLACEHOLDER_RE = /\{\{\s*secret\s*:/i;

function mentionsSecret(v: unknown, depth = 0): boolean {
  if (typeof v === 'string') return SECRET_PLACEHOLDER_RE.test(v);
  if (depth > 8 || v === null || typeof v !== 'object') return false;
  for (const x of Array.isArray(v) ? v : Object.values(v)) if (mentionsSecret(x, depth + 1)) return true;
  return false;
}

export const RPC_LIMITS = {
  toolCalls: 100,
  notifications: 5,
  contextItems: 50,
  attachments: 10,
  /** Largest single attachment accepted over the JSON-RPC bridge (fits under DEFAULT_MAX_LINE 8 MiB after base64). */
  maxAttachmentBytes: 5 * 1024 * 1024,
  /** Structured data returned to the tool per call. */
  maxDataBytes: 4 * 1024 * 1024,
} as const;

/**
 * Explicit allowlist of safe read-only built-in tools that a sandboxed tool may invoke via
 * `ot.call_tool`. Every other built-in (persistence, schedules, reminders, memory writes,
 * profile/insights, home cards, history/attachments/meetings, apps install/uninstall, frontier,
 * browser, notify_user, long_context_job, tool_create) is denied.
 * Installed app tools (`name.includes('.')`) remain allowed and pass `PermissionGate`.
 */
export const SANDBOX_ALLOWED_BUILTINS: ReadonlySet<string> = new Set([
  'web_search',
  'web_fetch',
  'memory_search',
  'skill_read',
  'tools_find',
  'tool_run',
]);

/** Pattern for qualified installed app tools (`<app>.<connection>.<tool>`). */
const QUALIFIED_APP_TOOL_RE = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_.-]+)+$/i;

/** Whether `ot.call_tool(name, …)` may invoke `name`. */
export function isSandboxAllowedTool(name: string): boolean {
  if (SANDBOX_ALLOWED_BUILTINS.has(name)) return true;
  return name.includes('.') && QUALIFIED_APP_TOOL_RE.test(name);
}

/** `context_items.app_id` for items a self-authored tool submits. */
export const toolAppId = (name: string) => `tool.${name}`;

export interface RpcDeps {
  agent: Pick<AgentApi, 'callTool'>;
  notifier: Notifier;
  sink: ContextSink;
  kv: KvStore;
  log: Logger;
  /** Optional blob store for `ot.attach()` / `ot.attach_file()`. */
  attachments?: AttachmentWriter;
  /** Optional persistent shared workspace for `ot.get_attachment()` and zero-base64 `ot.attach_file()`. */
  workspace?: WorkspacePort;
  /** Optional list populated with every attachment id created during this invocation. */
  createdAttachments?: string[];
  /** Optional map populated with every real approval returned by `agent.callTool`. */
  issuedApprovals?: Map<string, IssuedApproval>;
  /** Optional overrides for per-run RPC limits (used in tests). */
  limits?: Partial<Record<keyof typeof RPC_LIMITS, number>>;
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
const AttachmentPutParams = z.object({
  filename: z.string().min(1).max(255),
  data_base64: z.string().min(1),
  mime: z.string().max(200).optional(),
  caption: z.string().max(500).optional(),
});
const AttachmentStageParams = z.object({
  id: Sha256,
  dest: z.string().min(1).max(500).optional(),
});
const AttachmentPutWorkspaceParams = z.object({
  path: z.string().min(1).max(500),
  filename: z.string().min(1).max(255).optional(),
  mime: z.string().max(200).optional(),
  caption: z.string().max(500).optional(),
});
const BASE64_RE = /^[A-Za-z0-9+/=\s]*$/;

function safeAttachmentFilename(raw: string): string {
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control chars from filenames
  return leaf.replace(/[\x00-\x1f\x7f]/g, '').trim();
}

function params<T extends z.ZodType>(schema: T, v: unknown, method: string): z.infer<T> {
  const r = schema.safeParse(v);
  if (!r.success) throw new RpcFault('invalid_params', `${method}: ${z.prettifyError(r.error)}`);
  return r.data;
}

/**
 * RPC handlers for one invocation of tool `name` started by a call with `ctx`, running in `scope`
 * (depth 1 for a tool_run the agent made). Calls the tool makes run inside that scope, so a nested
 * `tool_run` sees its depth, deadline and shared budget through `toolScope`; they are cancelled with
 * the invocation's signal, not the outer run's, so nothing the tool started outlives it.
 */
export function createRpcHandlers(
  name: string,
  ctx: ToolCtx,
  deps: RpcDeps,
  scope: ToolScope = { depth: 1, deadline: Number.POSITIVE_INFINITY },
): RpcHandlers {
  const counts = scope.counts ?? createRpcBudget();
  const activeScope: ToolScope = { ...scope, counts };
  const limits = { ...RPC_LIMITS, ...deps.limits };
  const log = deps.log.child({ tool: name, run_id: ctx.runId });
  return {
    progress: (msg) => ctx.progress(msg.slice(0, 200)),
    log: (level, msg) => {
      const fn = level === 'error' ? log.error : level === 'warn' || level === 'warning' ? log.warn : log.info;
      fn.call(log, `tool ${name}: ${msg}`);
    },
    async request(method, raw, signal) {
      switch (method) {
        case 'call_tool': {
          const p = params(CallToolParams, raw, method);
          if (!isSandboxAllowedTool(p.name)) {
            throw new RpcFault('forbidden', `${p.name} cannot be called from a self-authored tool`);
          }
          if (/^browser_/.test(p.name) && mentionsSecret(p.args)) {
            throw new RpcFault(
              'forbidden',
              'stored credentials ({{secret:…}}) cannot be used from a self-authored tool; the user signs in through the browser sign-in page',
            );
          }
          if (++counts.tools > limits.toolCalls) {
            throw new RpcFault('limit', `too many tool calls in one run (limit ${limits.toolCalls})`);
          }
          ctx.progress(`${name} → ${p.name}`);
          if (signal.aborted) throw new RpcFault('aborted', 'the tool run has ended');
          const r = await toolScope.run(activeScope, () =>
            deps.agent.callTool(p.name, p.args, {
              runId: ctx.runId,
              threadId: ctx.threadId,
              trigger: ctx.trigger,
              ...(ctx.cardId ? { cardId: ctx.cardId } : {}),
              signal,
            }),
          );
          if ('approval' in r) {
            deps.issuedApprovals?.set(r.approval.id, {
              id: r.approval.id,
              tool: r.approval.tool,
              reason: r.approval.reason,
            });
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
          if (r.attachment_ids?.length) deps.createdAttachments?.push(...r.attachment_ids);
          return {
            content: r.content,
            data,
            is_error: r.isError === true,
            ...(r.citations?.length ? { citations: r.citations } : {}),
            ...(r.attachment_ids?.length ? { attachment_ids: r.attachment_ids } : {}),
          };
        }
        case 'notify': {
          const p = params(NotifyParams, raw, method);
          if (++counts.notifications > limits.notifications) {
            throw new RpcFault('limit', `too many notifications in one run (limit ${limits.notifications})`);
          }
          const draft = NotificationDraft.parse({ ...p, tag: `tool:${name}:${p.title}`.slice(0, 200) });
          await deps.notifier.notify(draft);
          return { sent: true };
        }
        case 'submit_context': {
          const p = params(SubmitParams, raw, method);
          if (++counts.context > limits.contextItems) {
            throw new RpcFault('limit', `too many context items in one run (limit ${limits.contextItems})`);
          }
          const item = ContextItemDraft.parse({ app_id: toolAppId(name), connection_id: null, ...p });
          await deps.sink.submit(item);
          return { submitted: true };
        }
        case 'attachment.put': {
          const p = params(AttachmentPutParams, raw, method);
          if (!deps.attachments) {
            throw new RpcFault('unavailable', 'attachments are not configured in this sandbox');
          }
          if (ctx.threadId === THREAD_IDS.private) {
            throw new RpcFault('forbidden', 'private chats cannot store attachments');
          }
          if (++counts.attachments > limits.attachments) {
            throw new RpcFault('limit', `too many attachments in one run (limit ${limits.attachments})`);
          }
          const filename = safeAttachmentFilename(p.filename);
          if (!filename) throw new RpcFault('invalid_params', 'attachment.put: filename must be a valid file name');
          if (!BASE64_RE.test(p.data_base64)) {
            throw new RpcFault('invalid_params', 'attachment.put: data_base64 is not valid base64');
          }
          const bytes = Buffer.from(p.data_base64, 'base64');
          if (bytes.byteLength === 0) {
            throw new RpcFault('invalid_params', 'attachment.put: attachment data cannot be empty');
          }
          if (bytes.byteLength > limits.maxAttachmentBytes) {
            throw new RpcFault(
              'limit',
              `attachment is too large (${bytes.byteLength} bytes, limit ${limits.maxAttachmentBytes} bytes)`,
            );
          }
          const meta = await deps.attachments.put(bytes, {
            filename,
            ...(p.mime ? { mime: p.mime } : {}),
            ...(p.caption ? { caption: p.caption } : {}),
          });
          deps.createdAttachments?.push(meta.id);
          return {
            id: meta.id,
            filename: meta.filename,
            mime: meta.mime,
            bytes: meta.bytes,
            url: `${API_PREFIX}/attachments/${meta.id}`,
          };
        }
        case 'attachment.stage': {
          const p = params(AttachmentStageParams, raw, method);
          if (ctx.threadId === THREAD_IDS.private) {
            throw new RpcFault('forbidden', 'private chats cannot access the persistent workspace');
          }
          if (!deps.workspace) {
            throw new RpcFault('unavailable', 'workspace is not configured in this sandbox');
          }
          try {
            const { entry, meta } = deps.workspace.stageAttachment(p.id, p.dest);
            return {
              rel_path: entry.path,
              filename: meta.filename,
              mime: meta.mime,
              bytes: meta.bytes,
            };
          } catch (err) {
            throw new RpcFault('workspace', err instanceof Error ? err.message : String(err));
          }
        }
        case 'attachment.put_workspace': {
          const p = params(AttachmentPutWorkspaceParams, raw, method);
          if (ctx.threadId === THREAD_IDS.private) {
            throw new RpcFault('forbidden', 'private chats cannot store attachments');
          }
          if (!deps.workspace) {
            throw new RpcFault('unavailable', 'workspace is not configured in this sandbox');
          }
          if (++counts.attachments > limits.attachments) {
            throw new RpcFault('limit', `too many attachments in one run (limit ${limits.attachments})`);
          }
          const filename = p.filename !== undefined ? safeAttachmentFilename(p.filename) : undefined;
          if (p.filename !== undefined && !filename) {
            throw new RpcFault('invalid_params', 'attachment.put_workspace: filename must be a valid file name');
          }
          let meta: AttachmentMeta;
          try {
            meta = await deps.workspace.exportAttachment(p.path, {
              ...(filename ? { filename } : {}),
              ...(p.mime ? { mime: p.mime } : {}),
              ...(p.caption ? { caption: p.caption } : {}),
            });
          } catch (err) {
            throw new RpcFault('workspace', err instanceof Error ? err.message : String(err));
          }
          deps.createdAttachments?.push(meta.id);
          return {
            id: meta.id,
            filename: meta.filename,
            mime: meta.mime,
            bytes: meta.bytes,
            url: `${API_PREFIX}/attachments/${meta.id}`,
          };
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
