import { join } from 'node:path';
import { newId } from '@opentruffle/kernel';
import {
  type CreateSandbox,
  DATA_SUBDIRS,
  type EventBus,
  type SandboxApi,
  type SandboxDeps,
  stripUntrustedUserAction,
  THREAD_IDS,
  type ToolCtx,
  type ToolProvider,
  type ToolResult,
  type UserTool,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import { type InvocationResult, invoke } from './bridge.js';
import { createSandboxHttp } from './http.js';
import { createFileKv } from './kv.js';
import type { CheckOutcome } from './protocol.js';
import {
  createRpcBudget,
  createRpcHandlers,
  type IssuedApproval,
  MAX_TOOL_DEPTH,
  type RPC_LIMITS,
  toolScope,
} from './rpc.js';
import { createContainerRunner, SANDBOX_LIMITS, type SandboxRunner } from './runner.js';
import { BUNDLED_SKILLS_DIR, createSkillLibrary, type SkillLibrary } from './skills.js';
import {
  createUserToolStore,
  type ToolDefinition,
  ToolDefinitionError,
  type UserToolStore,
  validateToolArgs,
} from './store.js';
import { sandboxToolProvider } from './tools.js';

export * from './bridge.js';
export * from './http.js';
export * from './kv.js';
export * from './protocol.js';
export * from './rpc.js';
export * from './runner.js';
export * from './skills.js';
export * from './store.js';
export * from './tools.js';

/** Characters of a tool's result returned to the model. */
export const RESULT_CHARS = 20_000;
/** Structured result kept on the tool_result node. */
export const RESULT_DATA_BYTES = 256 * 1024;

export interface SandboxOptions {
  /** How sandboxes start (default: rootless podman with the release image). */
  runner?: SandboxRunner;
  /** Image for the default container runner. */
  image?: string;
  /** Default `<data_dir>/tools`. */
  toolsDir?: string;
  /** Default `<data_dir>/skills`. */
  skillsDir?: string;
  /** Bundled skill folders (default: the repository's `skills/sites`). */
  bundledSkillDirs?: string[];
  timeoutMs?: number;
  concurrency?: number;
  /** Optional overrides for per-run RPC call caps (used in tests). */
  rpcLimits?: Partial<Record<keyof typeof RPC_LIMITS, number>>;
}

export type SandboxModuleDeps = SandboxDeps & SandboxOptions;

export interface SandboxModule extends SandboxApi {
  readonly store: UserToolStore;
  readonly skills: SkillLibrary;
  readonly runner: SandboxRunner;
  readonly provider: ToolProvider;
  /** `tool_create`: check the code in the sandbox, then save it (a new version if it exists). */
  create(def: ToolDefinition, ctx?: Pick<ToolCtx, 'runId'> & { signal?: AbortSignal }): Promise<ToolResult>;
  /** Compile the code in the sandbox and verify it defines run(args, ot). */
  check(code: string, signal?: AbortSignal): Promise<CheckOutcome>;
  list(): UserTool[];
  setEnabled(name: string, enabled: boolean): UserTool | undefined;
  remove(name: string): boolean;
}

/** Bounds concurrent sandboxes; a waiter whose signal aborts leaves the queue. */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly max: number) {}
  /** Resolves with a release function, or null when `signal` aborts first. */
  async acquire(signal?: AbortSignal): Promise<(() => void) | null> {
    if (signal?.aborted) return null;
    if (this.active >= this.max) {
      const got = await new Promise<boolean>((resolve) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(true);
        };
        const onAbort = () => {
          const i = this.waiting.indexOf(wake);
          if (i >= 0) this.waiting.splice(i, 1);
          resolve(false);
        };
        this.waiting.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (!got) return null;
    } else {
      this.active++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      // The slot passes straight to the next waiter, so a newcomer cannot take it in between.
      if (next) next();
      else this.active--;
    };
  }
  get inUse(): number {
    return this.active;
  }
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (truncated)` : s);

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return 'Done (the tool returned nothing).';
  if (typeof value === 'string') return value || '(empty string)';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function boundedData(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return Buffer.byteLength(JSON.stringify(value)) <= RESULT_DATA_BYTES ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A ToolResult for how one `tool_run` invocation ended. */
export function toolResultFor(
  name: string,
  r: InvocationResult,
  timeoutMs: number,
  issuedApprovals?: ReadonlyMap<string, IssuedApproval>,
  createdAttachments?: readonly string[],
): ToolResult {
  const o = r.outcome;
  const stderrTail = r.stderr.trim() ? `\n\nOutput (stderr, last lines):\n${r.stderr.trim().slice(-1500)}` : '';
  const attachments = createdAttachments?.length ? { attachment_ids: [...new Set(createdAttachments)] } : {};
  switch (o.kind) {
    case 'result': {
      // Strip any untrusted `user_action` key from sandbox return values.
      const safeValue = stripUntrustedUserAction(o.value);
      const data = boundedData(safeValue);
      return {
        content: truncate(formatValue(safeValue), RESULT_CHARS),
        ...(data !== undefined ? { data } : {}),
        ...attachments,
      };
    }
    case 'error': {
      const e = o.error;
      // Only emit `status: 'approval_required'` when the approval_id was actually issued by
      // core's PermissionGate during this invocation.
      const verified = e.approval_id ? issuedApprovals?.get(e.approval_id) : undefined;
      if (verified) {
        return {
          content: `${name} paused: ${verified.tool} needs the user's approval (${verified.reason ?? 'approval required'}). It runs once the user approves; tell the user.`,
          data: { status: 'approval_required', approval_id: verified.id, tool: verified.tool },
        };
      }
      const tb = e.traceback ? `\n\n${e.traceback.trim().slice(-3000)}` : '';
      return { content: `${name} failed: ${e.type}: ${e.message}${tb}`, isError: true };
    }
    case 'timeout':
      return { content: `${name} timed out after ${Math.round(timeoutMs / 1000)} s.${stderrTail}`, isError: true };
    case 'aborted':
      return { content: `${name} was interrupted.`, isError: true };
    case 'crashed':
      return { content: `${name} failed: ${o.reason}.${stderrTail}`, isError: true };
    case 'unavailable':
      return { content: `The sandbox is unavailable: ${o.message}`, isError: true };
  }
}

/** One sandbox module per bus: `createSandbox`, `http` and `tools` share it. */
const instances = new WeakMap<EventBus, SandboxModule>();

/**
 * Self-authored tools (§4.10): `tool_create` saves `tools/<name>/tool.py` + `tool.json` after a
 * syntax check in the sandbox; `tool_run` validates the arguments against the tool's schema and
 * runs it in a fresh sandbox (60 s, 1 GB, read-only tool mount, writable /scratch, no network in
 * air-gap mode) whose `ot.*` calls the RPC bridge answers.
 */
export const createSandbox = ((deps: SandboxModuleDeps): SandboxModule => {
  const existing = instances.get(deps.bus);
  if (existing) return existing;

  const log = deps.log.child({ pkg: 'sandbox' });
  const dataDir = deps.config.data_dir;
  const store = createUserToolStore(deps.db, deps.clock, deps.toolsDir ?? join(dataDir, DATA_SUBDIRS.tools));
  const skills = createSkillLibrary({
    db: deps.db,
    dataSkillsDir: deps.skillsDir ?? join(dataDir, DATA_SUBDIRS.skills),
    bundledDirs: deps.bundledSkillDirs ?? [BUNDLED_SKILLS_DIR],
  });
  const runner =
    deps.runner ??
    createContainerRunner({
      engine: 'podman',
      ...(deps.config.podman.socket ? { socket: deps.config.podman.socket } : {}),
      ...(deps.image ? { image: deps.image } : {}),
      log,
    });
  const timeoutMs = deps.timeoutMs ?? SANDBOX_LIMITS.timeoutMs;
  const slots = new Semaphore(deps.concurrency ?? SANDBOX_LIMITS.concurrency);

  const audit = (actor: string, action: string, target: string, details?: Record<string, unknown>) => {
    try {
      deps.db
        .prepare('INSERT INTO audit_log(ts, actor, action, target, details) VALUES (?, ?, ?, ?, ?)')
        .run(deps.clock.now(), actor, action, target, details ? JSON.stringify(details) : null);
    } catch (err) {
      log.warn('could not write the audit log', { err });
    }
  };

  const check = async (code: string, signal?: AbortSignal): Promise<CheckOutcome> => {
    const release = await slots.acquire(signal);
    if (!release) throw new Error('the code check was interrupted');
    try {
      const r = await invoke({
        runner,
        spec: { id: newId(), mode: 'check', network: false },
        start: { type: 'start', mode: 'check', code },
        handlers: { request: async () => null },
        timeoutMs: 30_000,
        ...(signal ? { signal } : {}),
      });
      const o = r.outcome;
      if (o.kind === 'result') {
        const v = o.value as Partial<{ ok: boolean; error: string }> | null;
        if (v?.ok === true) return { ok: true };
        return { ok: false, error: v?.error ?? 'the code check failed' };
      }
      if (o.kind === 'unavailable') throw new Error(`the sandbox is unavailable: ${o.message}`);
      if (o.kind === 'error') return { ok: false, error: `${o.error.type}: ${o.error.message}` };
      if (o.kind === 'timeout') return { ok: false, error: 'the code check timed out' };
      throw new Error(o.kind === 'crashed' ? o.reason : 'the code check was interrupted');
    } finally {
      release();
    }
  };

  const create: SandboxModule['create'] = async (def, ctx) => {
    let v: ReturnType<UserToolStore['validate']>;
    try {
      v = store.validate(def);
    } catch (err) {
      if (err instanceof ToolDefinitionError) return { content: `Cannot save the tool: ${err.message}`, isError: true };
      throw err;
    }
    let checked: CheckOutcome;
    try {
      checked = await check(v.code, ctx?.signal);
    } catch (err) {
      return { content: `Cannot check the tool's code: ${(err as Error).message}`, isError: true };
    }
    if (!checked.ok) return { content: `The tool's code does not work yet: ${checked.error}`, isError: true };
    const before = store.get(v.name);
    const tool = store.save(v);
    audit(ctx ? `agent:${ctx.runId}` : 'user', before ? 'tool.update' : 'tool.create', tool.name, {
      version: tool.version,
    });
    log.info(before ? 'self-authored tool updated' : 'self-authored tool created', {
      tool: tool.name,
      version: tool.version,
    });
    const example = JSON.stringify({ name: tool.name, args: {} });
    return {
      content: `Saved tool "${tool.name}" (version ${tool.version}). Run it with tool_run(${example}); tools_find finds it too.`,
      data: { name: tool.name, version: tool.version, path: tool.path },
    };
  };

  const run: SandboxApi['run'] = async (name, args, ctx) => {
    const tool = store.get(name);
    if (!tool) {
      return {
        content: `No self-authored tool named "${name}". Use tools_find to search, or tool_create to write one.`,
        isError: true,
      };
    }
    if (!tool.enabled) return { content: `The tool "${name}" is disabled.`, isError: true };
    const a = validateToolArgs(tool.input_schema, args);
    if (!a.ok) return { content: `Invalid arguments for ${name}: ${a.error}`, isError: true };
    const parent = toolScope.getStore();
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > MAX_TOOL_DEPTH) {
      return { content: `Self-authored tools can nest at most ${MAX_TOOL_DEPTH} deep.`, isError: true };
    }
    // A nested run (ot.call_tool('tool_run') from a running tool) does not take a slot: its
    // parent holds one and waits for it, so waiting here could deadlock once every slot is held
    // by a parent. Nesting is bounded by MAX_TOOL_DEPTH and each run answers one request at a
    // time, so at most MAX_TOOL_DEPTH sandboxes run per slot.
    const release = parent ? () => {} : await slots.acquire(ctx.signal);
    if (!release) return { content: `${name} was interrupted.`, isError: true };
    let r: InvocationResult;
    let budgetMs = timeoutMs;
    const issuedApprovals = new Map<string, IssuedApproval>();
    const createdAttachments: string[] = [];
    try {
      // A nested run gets no more than what is left of its parent's deadline. The deadline is
      // fixed here, before the sandbox spawns, and the invocation is cut off at exactly this
      // instant, so a parent and the children it gave its remaining time to share one deadline.
      const now = Date.now();
      if (parent) budgetMs = Math.min(timeoutMs, Math.floor(parent.deadline - now));
      if (parent && budgetMs < 500) {
        return { content: `${name} was not started: its parent tool is about to run out of time.`, isError: true };
      }
      const deadline = now + budgetMs;
      // Share one mutable RPC budget across nested tool_run invocations.
      const counts = parent?.counts ?? createRpcBudget();
      // Private chats never mount or reach the persistent shared workspace.
      const workspace = ctx.threadId === THREAD_IDS.private ? undefined : deps.workspace;
      const handlers = createRpcHandlers(
        name,
        ctx,
        {
          agent: deps.agent,
          notifier: deps.notifier,
          sink: deps.sink,
          kv: createFileKv(store.kvPath(name), {
            exists: () => store.get(name) !== undefined,
            legacyPath: join(store.dir(name), 'kv.json'),
          }),
          log,
          ...(deps.attachments ? { attachments: deps.attachments } : {}),
          ...(workspace ? { workspace } : {}),
          createdAttachments,
          issuedApprovals,
          ...(deps.rpcLimits ? { limits: deps.rpcLimits } : {}),
        },
        { depth, deadline, counts },
      );
      ctx.progress(`Running ${name}`);
      r = await invoke({
        runner,
        spec: {
          id: newId(),
          mode: 'run',
          toolDir: store.dir(name),
          ...(workspace ? { workspaceDir: workspace.rootDir } : {}),
          network: !deps.settings.get('airgap'),
        },
        start: {
          type: 'start',
          mode: 'run',
          args: a.value,
          context: { tool: name, trigger: ctx.trigger, run_id: ctx.runId, thread_id: ctx.threadId },
          deadline_s: Math.max(1, Math.ceil(budgetMs / 1000)),
        },
        handlers,
        timeoutMs: budgetMs,
        deadline,
        signal: ctx.signal,
      });
    } finally {
      release();
    }
    log.info('self-authored tool ran', {
      tool: name,
      outcome: r.outcome.kind,
      ms: r.durationMs,
      requests: r.requests,
      run_id: ctx.runId,
    });
    return toolResultFor(name, r, budgetMs, issuedApprovals, createdAttachments);
  };

  const module: SandboxModule = {
    store,
    skills,
    runner,
    provider: sandboxToolProvider({ create, run, skills }),
    run,
    create,
    check,
    list: () => store.list(),
    setEnabled(name, enabled) {
      const t = store.setEnabled(name, enabled);
      if (t) audit('user', enabled ? 'tool.enable' : 'tool.disable', name);
      return t;
    },
    remove(name) {
      const ok = store.remove(name);
      if (ok) audit('user', 'tool.delete', name);
      return ok;
    },
  };
  instances.set(deps.bus, module);
  return module;
}) satisfies CreateSandbox;

/** Routes for managing self-authored tools and listing skills (`/sandbox/*` in the shared route table). */
export function http(deps: SandboxModuleDeps): Hono {
  return createSandboxHttp(createSandbox(deps));
}

/** `tool_create`, `tool_run`, `skill_read`. */
export function tools(deps: SandboxModuleDeps): ToolProvider {
  return createSandbox(deps).provider;
}
