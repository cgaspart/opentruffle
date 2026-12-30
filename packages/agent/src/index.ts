import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId as kernelNewId, RetryAfterError } from '@opentruffle/kernel';
import {
  AGENT_LIMITS,
  type AgentDeps,
  type AgentModule,
  type Approval,
  CORE_ENGINE_DEFAULTS,
  type CreateAgent,
  DATA_SUBDIRS,
  type EventBus,
  JOB_TYPES,
  type Node,
  routes,
  type SenderOrigin,
  type Thread,
  type ToolProvider,
} from '@opentruffle/shared';
import type { Context, Hono } from 'hono';
import { ApprovalStore } from './approvals.js';
import { AttachmentStore } from './attachments.js';
import { type CompactionLimits, CompactionPreemptedError, Compactor } from './compaction.js';
import { ContextAssembler, chatTemplateKwargs } from './context.js';
import { DynamicTools } from './dynamic-tools.js';
import { createAgentHttp } from './http.js';
import { LinkUnfurler } from './link-previews.js';
import { LONG_JOB_THREAD_KINDS, type LongContextRunner, LongJobs, longJobTool } from './long-jobs.js';
import { NodeStore } from './nodes.js';
import {
  ANSWER_RESERVE_TOKENS,
  COMPACTION_JOB_PRIORITY,
  DEFAULT_CONTEXT_LIMIT_TOKENS,
  type RunLimits,
  RunManager,
} from './run-manager.js';
import { RunStore } from './runs.js';
import { createPiRuntime } from './runtime/pi.js';
import type { AgentRuntime } from './runtime/types.js';
import { Search } from './search.js';
import { SERVER_TASK_THREAD_KINDS, ServerTasks } from './server-tasks/coordinator.js';
import { SlotManager } from './slots.js';
import { ThreadStore } from './threads.js';
import { attachmentTools } from './tools/builtin/attachments.js';
import { historyTools } from './tools/builtin/history.js';
import { serverTaskTools } from './tools/builtin/server-tasks.js';
import { threadTools } from './tools/builtin/threads.js';
import { workspaceTools } from './tools/builtin/workspace.js';
import { type AgentGate, createPermissionGate } from './tools/gate.js';
import { Registry } from './tools/registry.js';
import { createReviewer } from './tools/reviewer.js';
import { UserActions } from './user-actions.js';
import { AgentError, type AgentLimitValues, truncate } from './util.js';
import { WorkspaceStore } from './workspace.js';

export { ApprovalError, ApprovalStore, extractApprovalAttachments } from './approvals.js';
export {
  AttachmentStore,
  guessMime,
  hasVideoMagic,
  MAX_ATTACHMENT_BYTES,
  parsePages,
  VIDEO_MIMES,
} from './attachments.js';
export {
  CompactionPreemptedError,
  type CompactOptions,
  Compactor,
  MAIN_COMPACTED_SLOT_NAME,
  transcriptLine,
} from './compaction.js';
export {
  ContextAssembler,
  chatTemplateKwargs,
  estimateRequestTokens,
  renderSystem,
  toolCallArguments,
} from './context.js';
export { DynamicTools, inlinedFunctionName, jsonSchemaOf, ToolCallError } from './dynamic-tools.js';
export { blobServePolicy, MAX_OPEN_RANGE_BYTES, parseByteRange } from './http.js';
export { extractUrls, LinkUnfurler, previewFromFetch } from './link-previews.js';
export {
  conservativeTokens,
  isContextOverflow,
  isTransientEngineError,
  LONG_JOB_ACTIVE,
  LONG_JOB_ANSWER_TOKENS,
  LONG_JOB_ENGINE_RETRIES,
  LONG_JOB_THREAD_KINDS,
  LongContextBusyError,
  LongContextJobArgs,
  type LongContextPhase,
  type LongContextRestart,
  type LongContextRunner,
  LongJob,
  LongJobCreate,
  LongJobEngineState,
  LongJobHistory,
  LongJobList,
  LongJobSources,
  LongJobStatus,
  LongJobs,
  type LongJobsDeps,
  longJobTool,
  MAX_OPEN_LONG_JOBS,
} from './long-jobs.js';
export { byRenderKey, NodeStore, renderKey } from './nodes.js';
export { actionLabel, type RecallSource, RunManager, untilAborted, usedRecallCitations } from './run-manager.js';
export { ACTIVE_RUN_STATUSES, type AgentStepManifest, RunStore } from './runs.js';
export { createPiRuntime, validateArgs } from './runtime/pi.js';
export type * from './runtime/types.js';
export { ftsQuery, highlight, Search } from './search.js';
export {
  MAX_OPEN_SERVER_TASKS,
  SERVER_TASK_THREAD_KINDS,
  ServerTasks,
  type ServerTasksDeps,
} from './server-tasks/coordinator.js';
export {
  applySafeFileEdit,
  buildDiffPreview,
  readFileNoFollow,
  resolveWithinRoots,
  SafeFsError,
  sha256Buffer,
  undoSafeFileChange,
  validateConfigContent,
} from './server-tasks/fs-ops.js';
export {
  buildIntendedEffect,
  defaultHostCommandRunner,
  HostBoundaryError,
  HostBoundaryExecutor,
  type HostExecutorDeps,
  type MachineInspection,
  PACKAGE_NAME_RE,
  SERVICE_NAME_RE,
} from './server-tasks/host-executor.js';
export { ResourceLockManager } from './server-tasks/locks.js';
export { capOutput, opFingerprint, redactJson, redactText } from './server-tasks/redact.js';
export { ServerTaskStore } from './server-tasks/store.js';
export {
  BACKGROUND_WORKER_PRIORITY,
  PREEMPTIBLE_TRIGGERS,
  SlotAbortedError,
  SlotManager,
  serializeWorkerChat,
  slotForThread,
  TRIGGER_PRIORITY,
} from './slots.js';
export { isBuiltinThread, THREAD_KIND_NODE, ThreadError, type ThreadJson, ThreadStore } from './threads.js';
export { serverTaskTools } from './tools/builtin/server-tasks.js';
export { workspaceTools } from './tools/builtin/workspace.js';
export { type AgentGate, audit, bareToolName, evaluateGate, isWriteCall, paymentAmountUsd } from './tools/gate.js';
export { Registry, toToolSpec } from './tools/registry.js';
export { createReviewer, threadExcerpt } from './tools/reviewer.js';
export {
  trustedUserActionOf,
  USER_ACTION_KEY,
  UserActionData,
  type UserActionMatch,
  type UserActionOutcome,
  UserActionRequest,
  type UserActionRequestParsed,
  UserActionState,
  UserActions,
  UserActionType,
  userActionOf,
  waitingText,
} from './user-actions.js';
export {
  AgentError,
  type AgentLimitValues,
  canonicalJson,
  estimateTokens,
  isContextOverflowError,
  isFenceLost,
} from './util.js';
export {
  DEFAULT_LIST_LIMIT,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_TOTAL_BYTES,
  WorkspaceError,
  type WorkspaceOptions,
  WorkspaceStore,
} from './workspace.js';

/** Directory of the agent's migrations (range 0100–0199). */
export const AGENT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
export const agentMigrationSource = (): { owner: 'agent'; dir: string } => ({
  owner: 'agent',
  dir: AGENT_MIGRATIONS_DIR,
});

const prompt = (name: string): string => readFileSync(new URL(`../prompts/${name}`, import.meta.url), 'utf8');

export type AgentLimits = AgentLimitValues;

/** Options beyond the AgentDeps contract (tests and the composition root may set them). */
export interface AgentOptions {
  /** The agent loop implementation (default: pi). */
  runtime?: AgentRuntime;
  limits?: Partial<RunLimits & CompactionLimits & Pick<AgentLimits, 'profileCapTokens' | 'globalInsightsCapTokens'>>;
  newId?: () => string;
  /** Mark runs interrupted by a restart fence-lost and resume queued runs (default true). */
  recover?: boolean;
  /** Defer boot recovery until the composition root calls `agent.recover()`. */
  deferRecover?: boolean;
  /** How often a run held back by Dream training re-checks (default 15 s). */
  dreamPollMs?: number;
  /**
   * The core engine's one-off long-context mode for long jobs (§1.4 L4). Read lazily: the
   * composition root sets it on the deps object once Dream (whose engine lock it shares) exists.
   * Without it only jobs that fit a normal slot run.
   */
  longContext?: LongContextRunner;
  /** Override Tailscale login poll interval (ms) for server tasks (tests). */
  serverTaskLoginPollMs?: number;
}

export type AgentFactoryDeps = AgentDeps & AgentOptions;

/** The agent module plus what its HTTP routes and the composition root use. */
export interface Agent extends AgentModule {
  readonly tools: Registry;
  readonly gate: AgentGate;
  readonly threads: ThreadStore;
  readonly nodes: NodeStore;
  readonly runs: RunStore;
  readonly approvals: ApprovalStore;
  readonly attachments: AttachmentStore;
  readonly workspace?: WorkspaceStore;
  readonly search: Search;
  readonly assembler: ContextAssembler;
  readonly compactor: Compactor;
  readonly slots: SlotManager;
  readonly manager: RunManager;
  readonly dynamic: DynamicTools;
  /**
   * Pending sign-in/setup prompts in Convo (C5). Also the shared UserActionsPort the composition
   * root hands to apps as AppsDeps.convo (`installEnded`, `needsSignIn`, `signedIn`, `removed`).
   */
  readonly userActions: UserActions;
  /** The 'agent' tool provider (tools_find, app_call, history_*, context_message, threads_list, attachment_read, doc_extract). */
  readonly provider: ToolProvider;
  /** One-off long-context jobs (§1.4 L4) and their `long_context_job` tool. */
  readonly longJobs: LongJobs;
  /** Delegated background server tasks and sub-agent coordinator (docs/server-tasks.md). */
  readonly serverTasks: ServerTasks;
  decideApproval(id: string, decision: 'approve' | 'reject', note?: string): Approval;
  /** POST /threads (side thread). */
  createSide(input: { parent_node_id?: number; title?: string }): Thread;
  /** Run boot recovery (idempotent; used when `deferRecover: true` sequences engine recovery first). */
  recover(): void;
  /** Abort executing runs and wait for them to settle. */
  stop(): Promise<void>;
  /** Resolves when no run is executing. */
  whenIdle(): Promise<void>;
}

/** Messages before the branch point included as lead-in, and the excerpt's size. */
const BRANCH_LEAD_IN = 4;
const BRANCH_MAX_CHARS = 6000;

/** The branch-point context of a side thread: a short lead-in plus the message it branched off. */
export function branchContext(nodes: NodeStore, parent: Node): string {
  const lead = nodes
    .query(
      `SELECT * FROM nodes WHERE thread_id = ? AND id < ? AND kind = 'message' AND role IN ('user', 'assistant')
         AND status IN ('ok', 'interrupted') ORDER BY id DESC LIMIT ?`,
      parent.thread_id,
      parent.id,
      BRANCH_LEAD_IN,
    )
    .reverse();
  const line = (n: Node, max: number) =>
    `${n.role === 'user' ? 'User' : 'Assistant'}: ${truncate(n.content.trim(), max, '…')}`;
  const body = parent.content.trim();
  if (!body) return '';
  const parts: string[] = [];
  if (lead.length) parts.push(`Earlier in that conversation:\n${lead.map((n) => line(n, 600)).join('\n')}`);
  parts.push(`The message the user branched off [n:${parent.id}]:\n${line(parent, 4000)}`);
  return truncate(`This side chat branches off another conversation.\n\n${parts.join('\n\n')}`, BRANCH_MAX_CHARS, '…');
}

/** One agent per event bus: createAgent, http and tools share it. */
const instances = new WeakMap<EventBus, Agent>();

/**
 * The agent runtime (§4.1–§4.5): threads, nodes, runs, context assembly, compaction, the tool
 * registry and permission gate, behind pi. Registers the `agent.compact` job handler and its
 * own tool provider ('agent').
 */
export const createAgent = ((deps: AgentFactoryDeps): Agent => {
  const existing = instances.get(deps.bus);
  if (existing) return existing;

  const log = deps.log.child({ pkg: 'agent' });
  const { db, bus, clock, settings } = deps;
  const newId = deps.newId ?? (() => kernelNewId());
  let manager: RunManager | undefined;
  let longJobsRef: LongJobs | undefined;

  const nodes = new NodeStore(db, clock, bus);
  const threads = new ThreadStore(db, clock, bus, (id) => manager?.isRunning(id) ?? false);
  const runs = new RunStore(db, clock, bus);
  const attachments = new AttachmentStore(db, clock, deps.blobsDir, log, {
    ...(deps.retriever ? { retriever: deps.retriever } : {}),
    jobs: deps.jobs,
  });
  const approvals = new ApprovalStore(db, clock, bus, attachments);
  const registry = new Registry(settings, log);
  const workspace = deps.workspaceDir ? new WorkspaceStore(deps.workspaceDir, attachments) : undefined;
  const dynamic = new DynamicTools(db, clock, log, registry, () => deps.apps, settings);
  const search = new Search(db);
  const assembler = new ContextAssembler({
    nodes,
    runs,
    threads,
    registry,
    settings,
    clock,
    log,
    ...(deps.memory ? { memory: deps.memory } : {}),
    attachments,
    inlined: dynamic,
    systemTemplate: prompt('system.md'),
    ...(deps.limits ? { limits: deps.limits } : {}),
  });
  const slots = new SlotManager(deps.chat, log);
  const reviewer = createReviewer({
    chat: deps.chat,
    nodes,
    threads,
    clock,
    log,
    slots,
    attachments,
    ...(deps.memory ? { memory: deps.memory } : {}),
    prompt: prompt('reviewer.md'),
  });
  const gate = createPermissionGate({ db, clock, settings, log, reviewer });
  // The request limit follows the engine's real per-slot context (ctx_total / parallel, §2.4).
  const engines = deps.config?.engines;
  const slotCtx =
    engines && engines.parallel > 0
      ? Math.floor(engines.ctx_total / engines.parallel)
      : CORE_ENGINE_DEFAULTS.ctxPerSlot;
  const contextLimitTokens = deps.limits?.contextLimitTokens ?? Math.max(8192, slotCtx - ANSWER_RESERVE_TOKENS);
  // The §4.5 budgets are sized for a 131K slot: scale the compaction trigger with the configured
  // per-slot context (both down on smaller slots and up when ctx_total is raised), while capping
  // chunk/recompact growth so each summarisation pass stays fast.
  const triggerScale = contextLimitTokens / DEFAULT_CONTEXT_LIMIT_TOKENS;
  const chunkScale = Math.min(1.5, triggerScale);
  const compactionLimits: Partial<CompactionLimits> = {
    compactionTriggerTokens: Math.floor(AGENT_LIMITS.compactionTriggerTokens * triggerScale),
    compactionChunkTokens: Math.floor(AGENT_LIMITS.compactionChunkTokens * chunkScale),
    summaryRecompactTokens: Math.floor(AGENT_LIMITS.summaryRecompactTokens * chunkScale),
    ...(deps.limits ?? {}),
  };
  const compactor = new Compactor({
    nodes,
    threads,
    assembler,
    dynamic,
    chat: deps.chat,
    slots,
    clock,
    log,
    prompt: prompt('compaction.md'),
    isThreadActive: (id) => manager?.isRunning(id) ?? false,
    limits: compactionLimits,
  });
  const unfurler = new LinkUnfurler({ nodes, registry, settings, log });
  const userActions = new UserActions({ db, nodes, threads, clock, log });
  // A connection added through any path (Settings, onboarding, the inline prompt) settles the
  // prompts waiting for it; failures and cancellations come through AppsConvoPort.installEnded.
  const offInstalled = bus.on('app.installed', (e) => {
    try {
      // Only prompts that wait on no install session: one whose own session still waits for the
      // user (another account being added) settles when that session ends.
      const done = { state: 'done' } as const;
      if (e.payload.connection_id) {
        userActions.resolve({ connectionId: e.payload.connection_id, sessionless: true }, done);
      }
      userActions.resolve({ appId: e.payload.app_id, type: 'setup', sessionless: true }, done);
    } catch (err) {
      log.warn('could not resolve user actions after an install', { app: e.payload.app_id, err: String(err) });
    }
  });
  const runLimits: Partial<RunLimits> = { ...(deps.limits ?? {}), contextLimitTokens };
  const mgr = new RunManager({
    db,
    bus,
    jobs: deps.jobs,
    clock,
    log,
    settings,
    chat: deps.chat,
    runtime: deps.runtime ?? createPiRuntime(),
    nodes,
    threads,
    runs,
    approvals,
    assembler,
    registry,
    dynamic,
    gate,
    slots,
    compactor,
    ...(deps.memory ? { memory: deps.memory } : {}),
    ...(deps.retriever ? { retriever: deps.retriever } : {}),
    ...(deps.notifier ? { notifier: deps.notifier } : {}),
    ...(deps.dream ? { dream: deps.dream } : {}),
    unfurler,
    userActions,
    newId,
    limits: runLimits,
    ...(deps.dreamPollMs !== undefined ? { dreamPollMs: deps.dreamPollMs } : {}),
    // Core is down while a long job restarts it (§1.4 L4): new runs wait instead of failing.
    engineHold: () => {
      const r = longJobsRef?.engineRestart();
      return r ? { label: 'Restarting for a long job — back in ~1 min', since: r.since } : null;
    },
  });
  manager = mgr;

  const provider: ToolProvider = {
    id: 'agent',
    tools: () => [
      ...dynamic.metaTools(),
      ...historyTools({ nodes, threads, search }),
      ...threadTools({ threads, appendNode: (t, n) => mgr.appendNode(t, n) }),
      ...attachmentTools(attachments),
      ...(workspace ? workspaceTools(workspace) : []),
    ],
  };
  registry.registerProvider(provider);

  const longJobs: LongJobs = new LongJobs({
    db,
    clock,
    log,
    chat: deps.chat,
    nodes,
    threads,
    attachments,
    appendNode: (t, n) => mgr.appendNode(t, n),
    ...(deps.notifier ? { notifier: deps.notifier } : {}),
    engine: () => deps.longContext,
    enginesHeld: () => {
      if (!deps.dream) return null;
      try {
        return deps.dream().status().current?.status === 'training' ? 'Dream is training the core model' : null;
      } catch {
        return null;
      }
    },
    whenAgentIdle: () => mgr.whenIdle(),
    slots,
    slotTokens: slotCtx,
    newId,
  });
  longJobsRef = longJobs;
  const longJobProvider: ToolProvider = {
    id: 'long-jobs',
    tools: ({ threadKind }) => (LONG_JOB_THREAD_KINDS.includes(threadKind) ? [longJobTool(longJobs)] : []),
  };
  registry.registerProvider(longJobProvider);

  const serverTasks = new ServerTasks({
    db,
    bus,
    jobs: deps.jobs,
    clock,
    log,
    settings,
    chat: deps.chat,
    nodes,
    threads,
    slots,
    ...(deps.notifier ? { notifier: deps.notifier } : {}),
    appendNode: (t, n) => mgr.appendNode(t, n),
    ...(deps.serverTaskHost ? { host: deps.serverTaskHost } : {}),
    backupsDir: deps.serverTaskHost?.backupsDir ?? join(deps.config.data_dir, DATA_SUBDIRS.serverTaskBackups),
    newId,
    ...(deps.serverTaskLoginPollMs !== undefined ? { loginPollMs: deps.serverTaskLoginPollMs } : {}),
  });
  const serverTaskProvider: ToolProvider = {
    id: 'server-tasks',
    tools: ({ threadKind }) => (SERVER_TASK_THREAD_KINDS.includes(threadKind) ? serverTaskTools(serverTasks) : []),
  };
  registry.registerProvider(serverTaskProvider);

  deps.jobs.register(
    JOB_TYPES.compaction,
    async (payload: { thread_id?: number; force?: boolean }, ctx) => {
      const threadId = Number(payload?.thread_id);
      const force = payload?.force === true;
      if (!Number.isInteger(threadId) || !threads.get(threadId)) return { skipped: 'thread not found' };
      if (mgr.isRunning(threadId)) throw new RetryAfterError('a run is active on the thread', 15_000);
      if (!force && !compactor.needs(threads.require(threadId))) return { skipped: 'below the trigger' };
      let rounds: Awaited<ReturnType<Compactor['compactWhileNeeded']>>;
      try {
        rounds = await compactor.compactWhileNeeded(threadId, ctx.signal, {
          background: true,
          ...(force ? { minRounds: 1 } : {}),
        });
      } catch (err) {
        if (err instanceof CompactionPreemptedError || (!ctx.signal.aborted && mgr.isRunning(threadId))) {
          throw new RetryAfterError('compaction preempted by higher-priority work', 15_000);
        }
        throw err;
      }
      const progressed = rounds.some((r) => r.summaryId !== null || r.recompactedId !== null);
      // Still above the trigger after the round budget: continue in a follow-up job.
      if (progressed && !mgr.isRunning(threadId) && compactor.needs(threads.require(threadId))) {
        deps.jobs.enqueue(
          JOB_TYPES.compaction,
          { thread_id: threadId },
          { dedupeKey: `${JOB_TYPES.compaction}:${threadId}`, priority: COMPACTION_JOB_PRIORITY },
        );
      }
      return {
        rounds: rounds.length,
        summary_ids: rounds.flatMap((r) => [r.summaryId, r.recompactedId].filter((x): x is number => x !== null)),
      };
    },
    { concurrency: 1 },
  );

  /**
   * C2: a thread branched off a message starts with that message (and a short excerpt before it)
   * as a context node, so its first turn knows what the side chat is about.
   */
  const seedBranch = (thread: Thread): Thread => {
    if (thread.parent_node_id === null) return thread;
    const parent = nodes.get(thread.parent_node_id);
    if (!parent) return thread;
    const text = branchContext(nodes, parent);
    if (!text) return thread;
    nodes.insert(thread.id, {
      role: 'context',
      kind: 'context_item',
      content: text,
      data: { purpose: 'branch', from_thread_id: parent.thread_id, source_node_id: parent.id },
    });
    return threads.require(thread.id);
  };

  const createSide = (input: { parent_node_id?: number; title?: string }): Thread =>
    seedBranch(
      threads.create(
        {
          kind: 'side',
          ...(input.parent_node_id !== undefined ? { parent_node_id: input.parent_node_id } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
        },
        dynamic.topTools(),
      ),
    );

  let recovered = false;
  const recover = () => {
    if (recovered) return;
    recovered = true;
    mgr.recover();
    longJobs.recover();
    serverTasks.recover();
  };

  const agent: Agent = {
    tools: registry,
    gate,
    threads,
    nodes,
    runs,
    approvals,
    attachments,
    ...(workspace ? { workspace } : {}),
    search,
    assembler,
    compactor,
    slots,
    manager: mgr,
    dynamic,
    userActions,
    provider,
    longJobs,
    serverTasks,
    send: (threadId, msg, opts) => mgr.send(threadId, msg, opts),
    startRun: (threadId, trigger, seed) => mgr.startRun(threadId, trigger, seed),
    interrupt: (threadId) => mgr.interrupt(threadId),
    appendNode: (threadId, node) => mgr.appendNode(threadId, node),
    updateNode(id, patch) {
      const { mergeData, ...rest } = patch;
      const cur = nodes.get(id);
      if (!cur) throw new AgentError('not_found', `node ${id} not found`);
      if (mergeData && rest.data) rest.data = { ...(cur.data ?? {}), ...rest.data };
      return nodes.update(id, rest);
    },
    registerProvider: (p) => registry.registerProvider(p),
    createThread: (t) => seedBranch(threads.create(t, dynamic.topTools())),
    findThread: (q) => threads.find(q),
    getThread: (id) => threads.get(id),
    callTool: (name, args, ctx) => mgr.callTool(name, args, ctx),
    waitRun: (runId, o) => mgr.waitRun(runId, o),
    async reconstructPrompt(runId, step, override) {
      const r = assembler.reconstruct(runId, step, override);
      return {
        messages: r.messages,
        tools: r.tools,
        completion: r.completion,
        chatTemplateKwargs: chatTemplateKwargs(r.reasoning),
      };
    },
    notePresence: (p) => mgr.notePresence(p),
    decideApproval: (id, decision, note) => mgr.decide(id, decision, note),
    createSide,
    recover,
    async stop() {
      offInstalled();
      longJobs.stop();
      await serverTasks.stop();
      serverTasks.dispose();
      await mgr.stop();
      await unfurler.stop();
      await longJobs.whenIdle();
      await serverTasks.whenIdle();
    },
    whenIdle: () => mgr.whenIdle(),
  };
  instances.set(bus, agent);
  if (deps.recover !== false && !deps.deferRecover) {
    recover();
  }
  return agent;
}) satisfies CreateAgent;

/** The agent's HTTP routes (threads, nodes, messages, approvals, search, attachments, run events, server tasks). */
export function http(deps: AgentFactoryDeps, opts?: { senderOrigin?: (c: Context) => SenderOrigin }): Hono {
  const agent = createAgent(deps);
  const app = createAgentHttp({
    bus: deps.bus,
    log: deps.log.child({ pkg: 'agent' }),
    threads: agent.threads,
    nodes: agent.nodes,
    runs: agent.runs,
    manager: agent.manager,
    attachments: agent.attachments,
    search: agent.search,
    approvals: agent.approvals,
    createSide: agent.createSide,
    longJobs: agent.longJobs,
    serverTasks: agent.serverTasks,
    settings: deps.settings,
    ...(deps.serverTaskHost?.customModels ? { customModels: deps.serverTaskHost.customModels } : {}),
    ...(opts?.senderOrigin ? { senderOrigin: opts.senderOrigin } : {}),
  });
  // A10: per-tool icons for the Convo trace.
  app.get(routes['GET /tools/icons'].path, (c) => {
    c.header('cache-control', 'private, max-age=60');
    return c.json({ icons: agent.dynamic.toolIcons() });
  });
  return app;
}

/** The 'agent' tool provider (already registered on the agent's own registry). */
export function tools(deps: AgentFactoryDeps): ToolProvider {
  return createAgent(deps).provider;
}
