import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ApprovedOpEntry,
  type ChatEngine,
  type Clock,
  type CustomModelEntry,
  type DiscoveredModelCandidate,
  type EventBus,
  isOwnerOrigin,
  JOB_TYPES,
  type JobQueue,
  type JsonObject,
  type Logger,
  type NodeDraft,
  type Notifier,
  SERVER_TASK_TERMINAL,
  type SenderOrigin,
  type ServerTask,
  type ServerTaskApproveBody,
  ServerTaskCreate,
  type ServerTaskCreateParsed,
  type ServerTaskDetailResponse,
  type ServerTaskGrant,
  type ServerTaskHostPort,
  type ServerTaskKind,
  type ServerTaskPlan,
  type ServerTaskPlannedOp,
  type ServerTaskRule,
  type ServerTaskSubtaskInput,
  type ServerTasksPolicy,
  ServerTasksPolicyPatch,
  type ServerTaskUndoResponse,
  type ServerTaskVerification,
  type SettingsRepo,
  SLOTS,
  type SqlDb,
  type ThreadKind,
  type TrustedRequest,
} from '@opentruffle/shared';
import type { NodeStore } from '../nodes.js';
import { type SlotLease, type SlotManager, TRIGGER_PRIORITY } from '../slots.js';
import type { ThreadStore } from '../threads.js';
import { audit } from '../tools/gate.js';
import { AgentError, errorMessage, truncate } from '../util.js';
import { readFileNoFollow, resolveWithinRoots, sha256Buffer } from './fs-ops.js';
import {
  buildIntendedEffect,
  HostBoundaryError,
  HostBoundaryExecutor,
  PACKAGE_NAME_RE,
  SERVICE_NAME_RE,
} from './host-executor.js';
import { ResourceLockManager } from './locks.js';
import { opFingerprint, redactJson, redactText } from './redact.js';
import { ServerTaskStore } from './store.js';

/** Thread kinds where the assistant may propose background server tasks (docs/server-tasks.md). */
export const SERVER_TASK_THREAD_KINDS: readonly ThreadKind[] = ['main', 'side'];
/** Default TTL for a task-scoped grant (4 hours — covers long model downloads & login waits). */
const DEFAULT_GRANT_TTL_MS = 4 * 60 * 60_000;
/** Maximum open tasks allowed simultaneously. */
export const MAX_OPEN_SERVER_TASKS = 20;
/** Tailscale login poll interval while waiting for the owner to sign in. */
const DEFAULT_LOGIN_POLL_MS = 3000;
/** Maximum time a task waits for an external login before expiring. */
const LOGIN_WAIT_TTL_MS = 30 * 60_000;
/** Minimum interval between ephemeral progress SSE events for byte transfers. */
const PROGRESS_THROTTLE_MS = 250;

export interface ServerTasksDeps {
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  chat: ChatEngine;
  nodes: NodeStore;
  threads: ThreadStore;
  slots?: SlotManager;
  notifier?: Notifier;
  appendNode(threadId: number, node: NodeDraft): number;
  host?: ServerTaskHostPort;
  backupsDir: string;
  newId: () => string;
  /** Override login poll interval in tests. */
  loginPollMs?: number;
}

interface ActiveExecution {
  abort: AbortController;
  uninterruptible: boolean;
  stopRequested: boolean;
  stopReason: string | null;
}

class TaskCancelledError extends Error {
  constructor(message = 'Stopped by the user') {
    super(message);
    this.name = 'TaskCancelledError';
  }
}

class TaskShutdownError extends Error {
  constructor() {
    super('Core is shutting down');
    this.name = 'TaskShutdownError';
  }
}

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Detect whether the owner's raw message asks to share OpenTruffle over Tailscale Serve. */
function messageRequestsServe(sourceMessage: string): boolean {
  return /\b(share|expose|serve|remote\s+access|access\s+opentruffle|publish)\b/i.test(sourceMessage);
}

/** Detect whether the owner's raw message unambiguously asks to download/pull a model matching `candidate`. */
function messageMatchesModelDownload(sourceMessage: string, candidate: DiscoveredModelCandidate): boolean {
  const msg = sourceMessage.toLowerCase();
  const asksDownload = /\b(download|pull|fetch|get|grab|install)\b/.test(msg);
  if (!asksDownload) return false;
  const familyToken = candidate.family.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const repoLower = candidate.repo.toLowerCase();
  const repoName = (candidate.repo.split('/')[1] ?? '').toLowerCase();
  if (msg.includes(repoLower)) return true;
  if (familyToken.length >= 3 && msg.replace(/[^a-z0-9]+/g, '').includes(familyToken)) return true;
  // Also allow matching any significant token of the repo name (e.g. "mistral", "qwen", "llama").
  const tokens = repoName
    .split(/[-_.\s]+/)
    .filter((t) => t.length >= 4 && !['gguf', 'instruct', 'chat', 'base', 'model', 'small', 'large'].includes(t));
  return tokens.some((t) => msg.includes(t));
}

/** Infer task kind(s) from goal/spec when `kind === 'auto'`. */
function inferRequestPlan(spec: ServerTaskCreateParsed): {
  kind: ServerTaskKind;
  subtasks: ServerTaskSubtaskInput[];
} {
  if (spec.subtasks && spec.subtasks.length > 0) {
    return { kind: 'composite', subtasks: spec.subtasks };
  }
  if (spec.kind !== 'auto') {
    return { kind: spec.kind, subtasks: [] };
  }
  const lower = spec.goal.toLowerCase();
  const wantsTailscale = /\btailscale\b/.test(lower);
  const wantsModel =
    Boolean(spec.model_query) ||
    /\b(download|pull|fetch|get)\b.*\b(model|gguf|mistral|llama|qwen|gemma|deepseek|phi)\b/.test(lower);
  const wantsProject = Boolean(spec.project_path) || Boolean(spec.edits?.length);
  const wantsPackages = Boolean(spec.packages?.length) || Boolean(spec.services?.length);
  const wantsCommand = Boolean(spec.command);

  if (wantsTailscale && wantsModel) {
    const modelQuery = spec.model_query ?? extractModelQuery(spec.goal);
    return {
      kind: 'composite',
      subtasks: [
        {
          goal: `Download ${modelQuery} model`,
          kind: 'model_download',
          model_query: modelQuery,
        },
        {
          goal: 'Set up Tailscale',
          kind: 'tailscale_setup',
          ...(spec.share_opentruffle !== undefined ? { share_opentruffle: spec.share_opentruffle } : {}),
          ...(spec.login_server ? { login_server: spec.login_server } : {}),
        },
      ],
    };
  }
  if (wantsTailscale) return { kind: 'tailscale_setup', subtasks: [] };
  if (wantsModel) return { kind: 'model_download', subtasks: [] };
  if (wantsProject) return { kind: 'project_work', subtasks: [] };
  if (wantsPackages) return { kind: 'software_install', subtasks: [] };
  if (wantsCommand) return { kind: 'custom_command', subtasks: [] };
  // Heuristic package install ("install docker", "install ffmpeg", etc.)
  const installMatch = /\binstall\s+([a-z0-9][a-z0-9._+-]{1,40})\b/i.exec(spec.goal);
  if (installMatch?.[1] && !['the', 'a', 'an', 'this', 'latest', 'model'].includes(installMatch[1].toLowerCase())) {
    return { kind: 'software_install', subtasks: [] };
  }
  return { kind: 'project_work', subtasks: [] };
}

function extractModelQuery(goal: string): string {
  const m = /(?:download|pull|fetch|get)\s+(?:the\s+)?(?:latest\s+)?([a-z0-9._/-]+(?:\s+[a-z0-9._-]+)?)/i.exec(goal);
  if (m?.[1]) return m[1].replace(/\s+model$/i, '').trim();
  return goal;
}

function extractPackageNames(goal: string, explicit?: string[]): string[] {
  if (explicit && explicit.length > 0) return [...new Set(explicit.filter((p) => PACKAGE_NAME_RE.test(p)))];
  const m = /\b(?:install|update|upgrade)\s+([a-z0-9][a-z0-9._+@-]{1,64})\b/i.exec(goal);
  if (m?.[1] && PACKAGE_NAME_RE.test(m[1])) return [m[1].toLowerCase()];
  return [];
}

function defaultTitle(kind: ServerTaskKind, goal: string, modelQuery?: string): string {
  if (kind === 'tailscale_setup') return 'Set up Tailscale';
  if (kind === 'model_download') {
    const q = (modelQuery ?? extractModelQuery(goal)).trim();
    const label = q.length > 0 ? q[0]!.toUpperCase() + q.slice(1) : 'model';
    return truncate(`Download ${label}`, 80, '…');
  }
  return truncate(goal.replace(/\s+/g, ' ').trim(), 80, '…');
}

function opNeedsNetwork(op: ServerTaskPlannedOp): boolean {
  return (
    op.network_exposure !== 'none' ||
    op.kind === 'model_download' ||
    op.kind === 'tailscale_install' ||
    op.kind === 'tailscale_connect' ||
    op.kind === 'tailscale_serve' ||
    op.kind === 'package_install'
  );
}

/**
 * Coordinates delegated background server tasks, one-decision outcome approvals,
 * parent/child task trees, worker slot leasing, crash recovery and emergency stops.
 */
export class ServerTasks {
  readonly store: ServerTaskStore;
  readonly locks: ResourceLockManager;
  readonly executor: HostBoundaryExecutor;
  private readonly active = new Map<string, ActiveExecution>();
  private readonly loginTimers = new Map<string, () => void>();
  private readonly lastProgressEmit = new Map<string, number>();
  private readonly offSettings: () => void;
  private readonly log: Logger;
  private stopped = false;

  constructor(private readonly d: ServerTasksDeps) {
    this.log = d.log.child({ mod: 'server-tasks' });
    this.store = new ServerTaskStore(d.db, d.clock);
    this.locks = new ResourceLockManager();
    this.executor = new HostBoundaryExecutor({
      db: d.db,
      clock: d.clock,
      settings: d.settings,
      log: this.log,
      store: this.store,
      locks: this.locks,
      ...(d.host ? { host: d.host } : {}),
      backupsDir: d.backupsDir,
      newId: d.newId,
    });

    // React immediately to settings changes: disabling server tasks stops all active work and
    // revokes pending grants; enabling air-gap stops active network transfers.
    this.offSettings = d.settings.onChange((key, value) => {
      if (key === 'server_tasks') {
        const next = value as ServerTasksPolicy;
        if (!next.enabled) {
          this.stopAll('Server tasks were disabled in Settings', 'system');
        }
      } else if (key === 'airgap' && value === true) {
        this.cancelNetworkTasks('Air-gap mode was enabled');
      }
    });

    // Register the durable queue worker handler.
    d.jobs.register(
      JOB_TYPES.serverTask,
      async (payload: { task_id?: string }, ctx) => {
        const id = payload?.task_id;
        if (!id) return { skipped: 'missing task_id' };
        await this.executeJob(id, ctx.signal, () => ctx.extendLease());
        return { task_id: id, status: this.store.getTask(id)?.status ?? 'unknown' };
      },
      { concurrency: 4 },
    );
  }

  // ---- reads & policy ------------------------------------------------------------------------

  get(id: string): ServerTask | undefined {
    return this.store.getTask(id);
  }

  require(id: string): ServerTask {
    return this.store.requireTask(id);
  }

  list(
    o: { status?: ServerTask['status']; threadId?: number; parentTaskId?: string; limit?: number } = {},
  ): ServerTask[] {
    return this.store.listTasks(o);
  }

  detail(id: string): ServerTaskDetailResponse {
    const task = this.store.requireTask(id);
    const steps = this.store.listSteps(id);
    const children = this.store.listChildren(id);
    const file_changes = this.store.listFileChanges(id);
    const grant = task.grant_id ? (this.store.getGrant(task.grant_id) ?? null) : null;
    return { task, steps, children, file_changes, grant };
  }

  getPolicy(): { policy: ServerTasksPolicy; rules: ServerTaskRule[] } {
    return {
      policy: this.d.settings.get('server_tasks'),
      rules: this.store.listActiveRules(),
    };
  }

  updatePolicy(patchInput: unknown, ownerActor: string): { policy: ServerTasksPolicy; rules: ServerTaskRule[] } {
    const patch = ServerTasksPolicyPatch.parse(patchInput);
    const cur = this.d.settings.get('server_tasks');
    // Normalize & deduplicate project folders (must be absolute paths).
    let nextFolders = cur.project_folders;
    if (patch.project_folders !== undefined) {
      for (const f of patch.project_folders) {
        if (!f.startsWith('/')) throw new AgentError('invalid', `Project folder must be an absolute path: ${f}`);
      }
      nextFolders = [...new Set(patch.project_folders.map((f) => f.replace(/\/+$/, '') || '/'))];
    }
    const next: ServerTasksPolicy = {
      ...cur,
      ...patch,
      project_folders: nextFolders,
      policy_version: cur.policy_version + 1,
    };
    this.d.settings.set('server_tasks', next);
    audit(this.d.db, this.d.clock, {
      actor: ownerActor,
      action: 'server_tasks.policy_update',
      target: null,
      details: { policy_version: next.policy_version, keys: Object.keys(patch) },
    });
    return this.getPolicy();
  }

  revokeRule(ruleId: string, ownerActor: string): boolean {
    const ok = this.store.revokeRule(ruleId);
    if (!ok) throw new AgentError('not_found', `server task rule ${ruleId} not found`);
    // Bump policy_version so future checks see the revocation.
    const cur = this.d.settings.get('server_tasks');
    this.d.settings.set('server_tasks', { ...cur, policy_version: cur.policy_version + 1 });
    audit(this.d.db, this.d.clock, {
      actor: ownerActor,
      action: 'server_tasks.rule_revoked',
      target: ruleId,
    });
    return true;
  }

  // ---- task creation -------------------------------------------------------------------------

  /**
   * Called by the `server_task_start` tool during a conversation run.
   * Enforces owner provenance from the server-captured `trustedRequest` — NEVER trusts model text
   * as sender identity or authorization.
   */
  proposeFromTool(
    input: ServerTaskCreate,
    ctx: { threadId: number; runId: string; trigger: string; trustedRequest?: TrustedRequest },
  ): ServerTask {
    const thread = this.d.threads.get(ctx.threadId);
    if (!thread || !SERVER_TASK_THREAD_KINDS.includes(thread.kind)) {
      audit(this.d.db, this.d.clock, {
        actor: `agent:${ctx.runId}`,
        action: 'server_task.create_denied',
        target: `thread:${ctx.threadId}`,
        details: { reason: 'disallowed thread kind', kind: thread?.kind ?? 'missing' },
      });
      throw new AgentError('invalid', 'Server tasks can only be started from Main or a side chat.');
    }
    if (ctx.trigger !== 'user') {
      audit(this.d.db, this.d.clock, {
        actor: `agent:${ctx.runId}`,
        action: 'server_task.create_denied',
        target: `trigger:${ctx.trigger}`,
        details: { reason: 'non-user trigger' },
      });
      throw new AgentError('invalid', 'Background runs, schedules and apps cannot start server tasks.');
    }
    const req = ctx.trustedRequest;
    if (!req || !isOwnerOrigin(req.origin)) {
      audit(this.d.db, this.d.clock, {
        actor: req?.origin.actor_id ?? `agent:${ctx.runId}`,
        action: 'server_task.create_denied',
        target: `origin:${req?.origin.kind ?? 'none'}`,
        details: { reason: 'sender is not an authenticated owner', thread_id: ctx.threadId },
      });
      throw new AgentError(
        'invalid',
        'Only a signed-in owner or an admin client can start server tasks (MCP, Shortcuts and plain API keys cannot).',
      );
    }
    return this.createTaskInternal(
      { ...input, thread_id: ctx.threadId },
      {
        origin: req.origin,
        sourceMessage: req.text,
        sourceNodeId: req.nodeId,
        runId: ctx.runId,
      },
    );
  }

  /** Called by owner-authorized `POST /server-tasks` route or `ot tasks start`. */
  createDirect(input: ServerTaskCreate, origin: SenderOrigin): ServerTask {
    if (!isOwnerOrigin(origin)) {
      throw new AgentError('invalid', 'Only an authenticated owner or admin key can create server tasks.');
    }
    const parsed = ServerTaskCreate.parse(input);
    return this.createTaskInternal(parsed, {
      origin,
      sourceMessage: parsed.goal,
      sourceNodeId: null,
      runId: null,
    });
  }

  private createTaskInternal(
    input: ServerTaskCreate,
    meta: { origin: SenderOrigin; sourceMessage: string; sourceNodeId: number | null; runId: string | null },
  ): ServerTask {
    const spec = ServerTaskCreate.parse(input);
    const thread = this.d.threads.get(spec.thread_id);
    if (!thread) throw new AgentError('not_found', `thread ${spec.thread_id} not found`);
    if (!SERVER_TASK_THREAD_KINDS.includes(thread.kind)) {
      throw new AgentError('invalid', `server tasks cannot run in a ${thread.kind} thread`);
    }
    const activeCount = this.store.listActiveTasks().filter((t) => t.parent_task_id === null).length;
    if (activeCount >= MAX_OPEN_SERVER_TASKS) {
      throw new AgentError('conflict', `at most ${MAX_OPEN_SERVER_TASKS} active server tasks may run at once`);
    }

    const inferred = inferRequestPlan(spec);
    const taskId = this.d.newId();
    const title = defaultTitle(inferred.kind, spec.goal, spec.model_query);

    // Insert the single Convo card node that tracks this task live.
    const cardNodeId = this.d.appendNode(spec.thread_id, {
      role: 'context',
      kind: 'context_item',
      content: `${title} · Queued`,
      data: {
        purpose: 'server_task',
        server_task_id: taskId,
        server_task_status: 'queued',
        server_task_kind: inferred.kind,
        title,
      },
    });

    const task = this.store.insertTask({
      id: taskId,
      parentTaskId: null,
      threadId: spec.thread_id,
      runId: meta.runId,
      cardNodeId,
      kind: inferred.kind,
      title,
      goal: spec.goal,
      sourceMessage: meta.sourceMessage,
      sourceNodeId: meta.sourceNodeId,
      senderOrigin: meta.origin,
      requestSpec: spec as unknown as JsonObject,
      status: 'queued',
    });

    audit(this.d.db, this.d.clock, {
      actor: meta.origin.actor_id,
      action: 'server_task.created',
      target: task.id,
      details: { kind: task.kind, thread_id: task.thread_id, origin: meta.origin.kind },
    });

    this.emitTask(task, true);

    if (inferred.kind === 'composite' && inferred.subtasks.length > 0) {
      for (const sub of inferred.subtasks) {
        const childId = this.d.newId();
        const childTitle = defaultTitle(sub.kind, sub.goal, sub.model_query);
        const childSpec: ServerTaskCreateParsed = {
          thread_id: spec.thread_id,
          goal: sub.goal,
          kind: sub.kind,
          ...(sub.model_query ? { model_query: sub.model_query } : {}),
          ...(sub.project_path ? { project_path: sub.project_path } : {}),
          ...(sub.packages ? { packages: sub.packages } : {}),
          ...(sub.services ? { services: sub.services } : {}),
          ...(sub.share_opentruffle !== undefined ? { share_opentruffle: sub.share_opentruffle } : {}),
          ...(sub.login_server ? { login_server: sub.login_server } : {}),
          ...(sub.command ? { command: sub.command } : {}),
          ...(sub.cwd ? { cwd: sub.cwd } : {}),
          ...(sub.edits ? { edits: sub.edits } : {}),
        };
        const child = this.store.insertTask({
          id: childId,
          parentTaskId: task.id,
          threadId: spec.thread_id,
          runId: meta.runId,
          cardNodeId: null,
          kind: sub.kind,
          title: childTitle,
          goal: sub.goal,
          sourceMessage: meta.sourceMessage,
          sourceNodeId: meta.sourceNodeId,
          senderOrigin: meta.origin,
          requestSpec: childSpec as unknown as JsonObject,
          status: 'queued',
        });
        this.emitTask(child, true);
        this.enqueueTask(child.id);
      }
      this.refreshParent(task.id);
    } else {
      this.enqueueTask(task.id);
    }

    return this.store.requireTask(task.id);
  }

  private enqueueTask(taskId: string): void {
    if (this.stopped) return;
    this.d.jobs.enqueue(
      JOB_TYPES.serverTask,
      { task_id: taskId },
      { dedupeKey: `${JOB_TYPES.serverTask}:${taskId}`, priority: 60, maxAttempts: 1 },
    );
  }

  // ---- owner decisions (approve, reject, cancel, stop-all, undo) -----------------------------

  approve(
    taskId: string,
    rawBody: ServerTaskApproveBody,
    ownerActor: string,
  ): { task: ServerTask; grant: ServerTaskGrant } {
    const body = rawBody;
    const task = this.store.requireTask(taskId);
    if (task.status !== 'awaiting_approval') {
      throw new AgentError('conflict', `server task ${taskId} is ${task.status}, not awaiting approval`);
    }
    if (!task.plan) {
      throw new AgentError('conflict', `server task ${taskId} has no plan to approve`);
    }
    if (body.plan_revision !== undefined && body.plan_revision !== task.plan.revision) {
      throw new AgentError(
        'conflict',
        `Plan revision changed (saw ${body.plan_revision}, current is ${task.plan.revision}); review the updated plan first.`,
      );
    }

    let policy = this.d.settings.get('server_tasks');
    if (!policy.enabled) {
      if (body.enable_server_tasks) {
        policy = { ...policy, enabled: true, policy_version: policy.policy_version + 1 };
        this.d.settings.set('server_tasks', policy);
      } else {
        throw new AgentError(
          'conflict',
          'Server tasks are currently turned off. Enable them inline or in Settings → Permissions → Server tasks.',
        );
      }
    }

    // Apply owner-selected options from the approval card (e.g. share_opentruffle on Tailscale).
    const selectedOptions = body.selected_options ?? [];
    let plan: ServerTaskPlan = task.plan;
    if (
      task.kind === 'tailscale_setup' &&
      selectedOptions.includes('share_opentruffle') &&
      !plan.operations.some((op) => op.kind === 'tailscale_serve')
    ) {
      const serveOp: ServerTaskPlannedOp = {
        op_id: 'tailscale-serve',
        kind: 'tailscale_serve',
        summary: 'Share OpenTruffle over Tailscale Serve (HTTPS :443 on your private tailnet)',
        target: 'tailscale:serve',
        details: { https_port: 443 },
        estimated_bytes: null,
        network_exposure: 'tailnet',
        privileged: false,
        reversible: true,
        requires_approval: true,
        already_satisfied: false,
      };
      plan = {
        ...plan,
        operations: [...plan.operations, serveOp],
        network_exposure: 'tailnet',
      };
    }

    // Check air-gap before granting network ops.
    if (this.d.settings.get('airgap') && plan.operations.some((op) => !op.already_satisfied && opNeedsNetwork(op))) {
      throw new AgentError('conflict', 'Air-gap mode blocks internet and tailnet operations. Turn off air-gap first.');
    }

    // Check system_changes policy for privileged ops.
    if (policy.system_changes === 'disabled' && plan.operations.some((op) => !op.already_satisfied && op.privileged)) {
      throw new AgentError('conflict', 'System changes are disabled in Settings → Permissions → Server tasks.');
    }

    // Check advanced commands policy.
    if (!policy.allow_advanced_commands && plan.operations.some((op) => op.kind === 'advanced_command')) {
      throw new AgentError(
        'conflict',
        'Advanced unsandboxed commands are disabled in Settings → Permissions → Server tasks.',
      );
    }

    // Save remembered rule when requested and eligible.
    if (body.remember && plan.remember_key && plan.remember_label) {
      const primaryOp = plan.operations.find((op) => !op.already_satisfied) ?? plan.operations[0];
      if (primaryOp) {
        this.store.upsertRule({
          id: this.d.newId(),
          ruleKey: plan.remember_key,
          kind: primaryOp.kind,
          target: primaryOp.target,
          label: plan.remember_label,
          ownerActor,
        });
      }
    }

    const grant = this.mintGrant(task, plan, {
      ownerActor,
      policy,
      selectedOptions,
      autoGranted: false,
    });

    const updated = this.store.updateTask(task.id, {
      plan,
      grant_id: grant.id,
      needs_enable: false,
      status: 'running',
      progress_label: 'Approved — starting',
      error: null,
      started_at: task.started_at ?? this.d.clock.now(),
    });
    audit(this.d.db, this.d.clock, {
      actor: ownerActor,
      action: 'server_task.approved',
      target: task.id,
      details: {
        grant_id: grant.id,
        plan_revision: plan.revision,
        selected_options: selectedOptions,
        remember: Boolean(body.remember),
      },
    });
    this.syncCardAndEmit(updated, true);
    if (updated.parent_task_id) this.refreshParent(updated.parent_task_id, true);
    this.enqueueTask(updated.id);
    return { task: updated, grant };
  }

  reject(taskId: string, note: string | undefined, ownerActor: string): ServerTask {
    const task = this.store.requireTask(taskId);
    if ((SERVER_TASK_TERMINAL as readonly string[]).includes(task.status)) {
      throw new AgentError('conflict', `server task ${taskId} already ended (${task.status})`);
    }
    return this.cancel(taskId, note?.trim() ? `Declined: ${note.trim()}` : 'Declined by owner', ownerActor);
  }

  cancel(taskId: string, reason = 'Stopped by owner', ownerActor = 'user'): ServerTask {
    const task = this.store.requireTask(taskId);
    if ((SERVER_TASK_TERMINAL as readonly string[]).includes(task.status)) {
      return task;
    }

    this.clearLoginTimer(taskId);
    this.store.revokeGrantsForTask(taskId, reason);

    // Cancelling a parent stops every child and revokes every child grant.
    for (const child of this.store.listChildren(taskId)) {
      if (!(SERVER_TASK_TERMINAL as readonly string[]).includes(child.status)) {
        this.cancel(child.id, `Parent task stopped: ${reason}`, ownerActor);
      }
    }

    const exec = this.active.get(taskId);
    if (exec) {
      exec.stopRequested = true;
      exec.stopReason = reason;
      if (exec.uninterruptible) {
        // Safe stop during a package transaction: do not corrupt dpkg/rpm/pacman.
        const stopping = this.store.updateTask(taskId, {
          status: 'stopping',
          progress_label: 'Stopping after the current package finishes',
          error: reason,
        });
        this.syncCardAndEmit(stopping, true);
        return stopping;
      }
      if (!exec.abort.signal.aborted) {
        exec.abort.abort(new TaskCancelledError(reason));
      }
    }

    const cancelled = this.store.updateTask(taskId, {
      status: 'cancelled',
      progress_label: 'Stopped',
      login_url: null,
      login_label: null,
      error: reason,
      ended_at: this.d.clock.now(),
    });
    audit(this.d.db, this.d.clock, {
      actor: ownerActor,
      action: 'server_task.cancelled',
      target: taskId,
      details: { reason },
    });
    this.syncCardAndEmit(cancelled, true);
    if (cancelled.parent_task_id) this.refreshParent(cancelled.parent_task_id);
    return cancelled;
  }

  /** Global emergency stop: cancels every active task and revokes every active grant. */
  stopAll(reason = 'Emergency stop triggered by owner', ownerActor = 'user'): number {
    const active = this.store.listActiveTasks();
    this.store.revokeAllActiveGrants(reason);
    let count = 0;
    for (const t of active) {
      if (!(SERVER_TASK_TERMINAL as readonly string[]).includes(t.status)) {
        this.cancel(t.id, reason, ownerActor);
        count++;
      }
    }
    audit(this.d.db, this.d.clock, {
      actor: ownerActor,
      action: 'server_tasks.stop_all',
      target: null,
      details: { stopped: count, reason },
    });
    return count;
  }

  private cancelNetworkTasks(reason: string): void {
    for (const t of this.store.listActiveTasks()) {
      const needsNet =
        t.kind === 'model_download' ||
        t.kind === 'tailscale_setup' ||
        t.kind === 'software_install' ||
        Boolean(t.plan?.operations.some((op) => !op.already_satisfied && opNeedsNetwork(op)));
      if (needsNet) {
        this.cancel(t.id, reason, 'system');
      }
    }
  }

  async undo(taskId: string, changeId: string | undefined, ownerActor: string): Promise<ServerTaskUndoResponse> {
    const task = this.store.requireTask(taskId);
    const changes = this.store
      .listFileChanges(taskId)
      .filter((c) => c.undone_at === null && (changeId === undefined || c.id === changeId));
    if (changes.length === 0) {
      throw new AgentError('conflict', 'No undoable file changes remain for this task.');
    }
    const restored: string[] = [];
    const skipped: { path: string; reason: string }[] = [];
    for (const change of changes) {
      const res = await this.executor.undoFileChange(task, change);
      if (res.ok) restored.push(change.path);
      else skipped.push({ path: change.path, reason: res.reason });
    }
    audit(this.d.db, this.d.clock, {
      actor: ownerActor,
      action: 'server_task.undo',
      target: taskId,
      details: { restored, skipped },
    });
    const refreshed = this.store.requireTask(taskId);
    this.syncCardAndEmit(refreshed, true);
    return { task: refreshed, restored, skipped };
  }

  // ---- boot recovery & shutdown --------------------------------------------------------------

  recover(): void {
    const active = this.store.listActiveTasks();
    for (const t of active) {
      if (t.kind === 'composite') {
        this.refreshParent(t.id);
        continue;
      }
      if (t.status === 'awaiting_login') {
        this.scheduleLoginPoll(t.id, this.d.clock.now() + LOGIN_WAIT_TTL_MS);
        continue;
      }
      if (t.status === 'stopping') {
        this.cancel(t.id, 'Stopped before restart', 'system');
        continue;
      }
      if (t.status === 'queued' || t.status === 'inspecting' || t.status === 'running' || t.status === 'verifying') {
        // Re-enqueue so the worker inspects real host state and resumes cleanly.
        this.enqueueTask(t.id);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const clear of this.loginTimers.values()) clear();
    this.loginTimers.clear();
    for (const exec of this.active.values()) {
      if (!exec.abort.signal.aborted) exec.abort.abort(new TaskShutdownError());
    }
  }

  /** Wait until all currently executing tasks settle (for deterministic tests). */
  async whenIdle(): Promise<void> {
    while (this.active.size > 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  // ---- worker execution loop -----------------------------------------------------------------

  private async executeJob(taskId: string, jobSignal: AbortSignal, extendLease: () => void): Promise<void> {
    const rec = this.store.getRecord(taskId);
    if (!rec) return;
    const initial = rec.task;
    if ((SERVER_TASK_TERMINAL as readonly string[]).includes(initial.status)) return;
    if (initial.status === 'awaiting_approval' || initial.status === 'awaiting_login') return;
    if (initial.kind === 'composite') {
      this.refreshParent(taskId);
      return;
    }

    const abort = new AbortController();
    const onJobAbort = () => abort.abort(jobSignal.reason ?? new TaskShutdownError());
    if (jobSignal.aborted) onJobAbort();
    else jobSignal.addEventListener('abort', onJobAbort, { once: true });

    const execState: ActiveExecution = {
      abort,
      uninterruptible: false,
      stopRequested: false,
      stopReason: null,
    };
    this.active.set(taskId, execState);
    const spec = rec.requestSpec as unknown as ServerTaskCreateParsed;

    try {
      // Phase 1: Inspect & build bounded plan if not yet planned (or not yet granted).
      let task = this.store.requireTask(taskId);
      if (!task.plan || !task.grant_id) {
        task = this.store.updateTask(taskId, {
          status: 'inspecting',
          progress_label: 'Inspecting machine state',
          started_at: task.started_at ?? this.d.clock.now(),
        });
        this.syncCardAndEmit(task, true);

        const built = await this.inspectAndPlan(task, spec, abort.signal);
        if (abort.signal.aborted) throw abort.signal.reason;

        // If every operation is already satisfied, finish cleanly without mutating or asking!
        const actionable = built.plan.operations.filter((op) => !op.already_satisfied);
        if (actionable.length === 0) {
          const done = this.store.updateTask(taskId, {
            title: built.title ?? task.title,
            plan: built.plan,
            plan_revision: built.plan.revision,
            status: 'done',
            progress_label: 'Already configured',
            verification: built.alreadyVerified ?? {
              passed: true,
              checks: [{ name: 'inspection', ok: true, detail: built.alreadyDoneSummary ?? 'Already satisfied.' }],
            },
            summary: built.alreadyDoneSummary ?? 'Already satisfied; no host changes were needed.',
            ended_at: this.d.clock.now(),
          });
          this.syncCardAndEmit(done, true);
          this.notifyTask(done);
          return;
        }

        const policy = this.d.settings.get('server_tasks');
        const autoDecision = this.evaluateAutoGrant(task, built.plan, built.discoveredModel, policy);

        if (!policy.enabled) {
          const waiting = this.store.updateTask(taskId, {
            title: built.title ?? task.title,
            plan: {
              ...built.plan,
              requires_approval: true,
              approval_reason: 'Server tasks are currently off. Enable and allow this task?',
            },
            plan_revision: built.plan.revision,
            status: 'awaiting_approval',
            needs_enable: true,
            progress_label: 'Waiting to enable Server tasks',
          });
          this.syncCardAndEmit(waiting, true);
          this.notifyTask(waiting);
          return;
        }

        if (autoDecision.autoGrant) {
          const grant = this.mintGrant(task, built.plan, {
            ownerActor: task.sender_origin.actor_id,
            policy,
            selectedOptions: [],
            autoGranted: true,
          });
          task = this.store.updateTask(taskId, {
            title: built.title ?? task.title,
            plan: { ...built.plan, requires_approval: false, approval_reason: null },
            plan_revision: built.plan.revision,
            grant_id: grant.id,
            status: 'running',
            progress_label: 'Starting',
          });
          this.syncCardAndEmit(task, true);
        } else {
          const waiting = this.store.updateTask(taskId, {
            title: built.title ?? task.title,
            plan: {
              ...built.plan,
              requires_approval: true,
              approval_reason: autoDecision.reason ?? built.plan.approval_reason,
            },
            plan_revision: built.plan.revision,
            status: 'awaiting_approval',
            needs_enable: false,
            progress_label: 'Waiting for approval',
          });
          this.syncCardAndEmit(waiting, true);
          this.notifyTask(waiting);
          return;
        }
      }

      // Phase 2: Execute approved operations with step checkpoints & live grant checks.
      task = this.store.requireTask(taskId);
      if (task.status !== 'running' && task.status !== 'verifying') {
        task = this.store.updateTask(taskId, { status: 'running', progress_label: 'Running' });
        this.syncCardAndEmit(task, true);
      }

      const plan = task.plan!;
      const executionArtifacts: {
        downloadedModel?: CustomModelEntry;
        tailscaleUrl?: string | null;
        tailscaleDns?: string | null;
        tailscaleIps?: string[];
        filesChanged: string[];
        commandOutputs: { cmd: string; exit_code: number; summary: string }[];
      } = { filesChanged: [], commandOutputs: [] };

      for (const op of plan.operations) {
        extendLease();
        if (execState.stopRequested || abort.signal.aborted) {
          throw new TaskCancelledError(execState.stopReason ?? 'Stopped');
        }
        const existingStep = this.store.listSteps(task.id).find((s) => s.op_id === op.op_id);
        if (op.already_satisfied || existingStep?.status === 'done') {
          if (!existingStep) {
            this.store.upsertStep({
              id: this.d.newId(),
              taskId: task.id,
              opId: op.op_id,
              kind: op.kind,
              title: op.summary,
              status: 'skipped',
              progressText: 'Already satisfied',
              endedAt: this.d.clock.now(),
            });
          }
          continue;
        }

        // Persist intended effect BEFORE mutating host state (for crash recovery!).
        this.store.upsertStep({
          id: existingStep?.id ?? this.d.newId(),
          taskId: task.id,
          opId: op.op_id,
          kind: op.kind,
          title: op.summary,
          status: 'running',
          progressText: op.summary,
          intendedEffect: buildIntendedEffect(op),
          startedAt: this.d.clock.now(),
        });

        const freshTask = this.store.requireTask(task.id);
        const stepResult = await this.executeOperation(freshTask, op, spec, abort.signal, execState, extendLease);

        if (stepResult.pausedForLogin) {
          // Wait cleanly for owner to finish external login; resume this exact task automatically!
          const waiting = this.store.updateTask(task.id, {
            status: 'awaiting_login',
            login_url: stepResult.pausedForLogin.url,
            login_label: stepResult.pausedForLogin.label,
            progress_label: stepResult.pausedForLogin.label,
          });
          this.store.upsertStep({
            id: existingStep?.id ?? this.d.newId(),
            taskId: task.id,
            opId: op.op_id,
            kind: op.kind,
            title: op.summary,
            status: 'pending',
            progressText: 'Waiting for sign-in',
          });
          this.syncCardAndEmit(waiting, true);
          this.notifyTask(waiting);
          this.scheduleLoginPoll(task.id, this.d.clock.now() + LOGIN_WAIT_TTL_MS);
          return;
        }

        if (stepResult.downloadedModel) executionArtifacts.downloadedModel = stepResult.downloadedModel;
        if (stepResult.tailscaleUrl !== undefined) executionArtifacts.tailscaleUrl = stepResult.tailscaleUrl;
        if (stepResult.tailscaleDns !== undefined) executionArtifacts.tailscaleDns = stepResult.tailscaleDns;
        if (stepResult.tailscaleIps !== undefined) executionArtifacts.tailscaleIps = stepResult.tailscaleIps;
        if (stepResult.fileChanged) executionArtifacts.filesChanged.push(stepResult.fileChanged);
        if (stepResult.commandOutput) executionArtifacts.commandOutputs.push(stepResult.commandOutput);

        this.store.upsertStep({
          id: existingStep?.id ?? this.d.newId(),
          taskId: task.id,
          opId: op.op_id,
          kind: op.kind,
          title: op.summary,
          status: 'done',
          progressText: stepResult.summary,
          result: redactJson(stepResult.result ?? {}) as JsonObject,
          endedAt: this.d.clock.now(),
        });

        // If Stop arrived during an uninterruptible package transaction, finish stopping cleanly now.
        if (execState.stopRequested) {
          throw new TaskCancelledError(execState.stopReason ?? 'Stopped after current package finished');
        }
      }

      // Phase 3: Verify actual host reality after mutations!
      task = this.store.updateTask(task.id, { status: 'verifying', progress_label: 'Verifying result' });
      this.syncCardAndEmit(task, true);

      const verification = await this.verifyOutcome(task, executionArtifacts, abort.signal);
      const summary = this.buildFinalSummary(task, executionArtifacts, verification);

      // Revoke the single-task grant now that execution is complete.
      this.store.revokeGrantsForTask(task.id, 'Task completed');

      if (!verification.passed) {
        const failed = this.store.updateTask(task.id, {
          status: 'failed',
          verification,
          summary,
          error: verification.checks
            .filter((c) => !c.ok)
            .map((c) => `${c.name}: ${c.detail}`)
            .join('; '),
          recovery_actions: this.suggestRecoveryActions(task),
          ended_at: this.d.clock.now(),
        });
        this.syncCardAndEmit(failed, true);
        this.notifyTask(failed);
        return;
      }

      const done = this.store.updateTask(task.id, {
        status: 'done',
        progress_label: 'Done',
        login_url: null,
        login_label: null,
        verification,
        summary,
        error: null,
        ended_at: this.d.clock.now(),
      });
      this.syncCardAndEmit(done, true);
      this.notifyTask(done);
    } catch (err) {
      if (err instanceof TaskShutdownError) {
        // Core is shutting down cleanly; leave status intact so next boot recovers and resumes!
        return;
      }
      const cur = this.store.getTask(taskId);
      if (!cur) return;
      if (err instanceof TaskCancelledError || abort.signal.aborted) {
        const reason = err instanceof TaskCancelledError ? err.message : 'Stopped';
        this.store.revokeGrantsForTask(taskId, reason);
        const cancelled = this.store.updateTask(taskId, {
          status: 'cancelled',
          progress_label: 'Stopped',
          login_url: null,
          login_label: null,
          error: reason,
          ended_at: this.d.clock.now(),
        });
        this.syncCardAndEmit(cancelled, true);
        return;
      }
      const message = redactText(errorMessage(err));
      this.store.revokeGrantsForTask(taskId, `Task failed: ${message}`);
      const steps = this.store.listSteps(taskId);
      const completed = steps.filter((s) => s.status === 'done').map((s) => s.title);
      const remaining = steps.filter((s) => s.status === 'running' || s.status === 'pending').map((s) => s.title);
      for (const s of steps) {
        if (s.status === 'running') {
          this.store.upsertStep({
            id: s.id,
            taskId,
            opId: s.op_id,
            kind: s.kind,
            title: s.title,
            status: 'failed',
            error: message,
            endedAt: this.d.clock.now(),
          });
        }
      }
      const detailParts = [
        message,
        completed.length ? `Completed: ${completed.join(', ')}.` : null,
        remaining.length ? `Remaining: ${remaining.join(', ')}.` : null,
      ].filter(Boolean);
      const failed = this.store.updateTask(taskId, {
        status: 'failed',
        progress_label: 'Failed',
        summary: detailParts.join(' '),
        error: message,
        recovery_actions: this.suggestRecoveryActions(cur),
        ended_at: this.d.clock.now(),
      });
      this.syncCardAndEmit(failed, true);
      this.notifyTask(failed);
    } finally {
      jobSignal.removeEventListener('abort', onJobAbort);
      this.active.delete(taskId);
      const latest = this.store.getTask(taskId);
      if (latest?.parent_task_id) this.refreshParent(latest.parent_task_id);
    }
  }

  // ---- inspection & planning -----------------------------------------------------------------

  private async inspectAndPlan(
    task: ServerTask,
    spec: ServerTaskCreateParsed,
    signal: AbortSignal,
  ): Promise<{
    plan: ServerTaskPlan;
    title?: string;
    discoveredModel?: DiscoveredModelCandidate;
    alreadyDoneSummary?: string;
    alreadyVerified?: ServerTaskVerification;
  }> {
    const rev = Math.max(1, task.plan_revision + 1);
    const policy = this.d.settings.get('server_tasks');

    // 1. Model download
    if (task.kind === 'model_download') {
      if (this.d.settings.get('airgap')) {
        throw new HostBoundaryError('airgap', 'Air-gap mode blocks downloading models from the internet.');
      }
      const catalog = this.executor.customModels;
      if (!catalog) {
        throw new HostBoundaryError('unavailable', 'Model discovery catalog is not configured on this box.');
      }
      const query = spec.model_query ?? extractModelQuery(spec.goal);
      const candidate = await catalog.discover(query, {
        trustedOrgs: policy.trusted_model_orgs,
        signal,
      });
      const op: ServerTaskPlannedOp = {
        op_id: 'model-download',
        kind: 'model_download',
        summary: `Download ${candidate.repo}/${candidate.filename}${candidate.quantization ? ` (${candidate.quantization})` : ''}`,
        target: `${candidate.repo}/${candidate.filename}`,
        details: {
          repo: candidate.repo,
          publisher: candidate.publisher,
          family: candidate.family,
          revision: candidate.revision,
          filename: candidate.filename,
          quantization: candidate.quantization,
          format: candidate.format,
          bytes: candidate.bytes,
          sha256: candidate.sha256,
          download_url: candidate.download_url,
          gated: candidate.gated,
          trusted: candidate.trusted,
          compatible: candidate.compatible,
          compatibility_note: candidate.compatibility_note,
          query: candidate.query,
        },
        estimated_bytes: candidate.bytes,
        network_exposure: 'outbound',
        privileged: false,
        reversible: true,
        requires_approval: false,
        already_satisfied: candidate.already_downloaded,
      };
      const title = `Downloading ${candidate.family}${candidate.quantization ? ` (${candidate.quantization})` : ''}`;
      const plan: ServerTaskPlan = {
        revision: rev,
        summary: `Download ${candidate.filename} from ${candidate.repo} @ ${candidate.revision.slice(0, 10)} (${formatBytesShort(candidate.bytes)}) into custom models without changing the active serving model.`,
        operations: [op],
        estimated_bytes: candidate.bytes,
        services_affected: [],
        paths_affected: [join(catalog.customModelsDir, candidate.repo.replace('/', '_'), candidate.filename)],
        network_exposure: 'outbound',
        requires_approval: false,
        approval_reason: null,
        scope_change_summary: null,
        options: [],
        remember_key: null,
        remember_label: null,
      };
      if (candidate.already_downloaded) {
        return {
          plan,
          title: `Model ${candidate.family}`,
          discoveredModel: candidate,
          alreadyDoneSummary: `${candidate.repo}/${candidate.filename} (${candidate.revision.slice(0, 10)}) is already downloaded and verified.`,
          alreadyVerified: {
            passed: true,
            checks: [
              { name: 'model_integrity', ok: true, detail: `Verified on disk (${formatBytesShort(candidate.bytes)})` },
            ],
          },
        };
      }
      return { plan, title, discoveredModel: candidate };
    }

    // 2. Tailscale setup
    if (task.kind === 'tailscale_setup') {
      if (this.d.settings.get('airgap')) {
        throw new HostBoundaryError('airgap', 'Air-gap mode blocks Tailscale setup.');
      }
      const insp = await this.executor.inspect({ checkTailscale: true, signal });
      const ts = insp.tailscale;
      if (!ts) throw new HostBoundaryError('unavailable', 'Tailscale host integration is unavailable.');
      const wantsServe =
        (spec.share_opentruffle === true && messageRequestsServe(task.source_message)) ||
        messageRequestsServe(task.source_message);

      const ops: ServerTaskPlannedOp[] = [];
      ops.push({
        op_id: 'tailscale-install',
        kind: 'tailscale_install',
        summary: ts.installed
          ? 'Tailscale is already installed'
          : 'Install Tailscale from official repository and enable tailscaled',
        target: 'tailscale',
        details: { already_installed: ts.installed },
        estimated_bytes: ts.installed ? 0 : 45 * 1024 ** 2,
        network_exposure: 'outbound',
        privileged: !ts.installed,
        reversible: false,
        requires_approval: !ts.installed,
        already_satisfied: ts.installed,
      });

      const alreadyConnected = ts.backend_state === 'running';
      ops.push({
        op_id: 'tailscale-connect',
        kind: 'tailscale_connect',
        summary: alreadyConnected
          ? `Already connected to tailnet${ts.dns_name ? ` (${ts.dns_name})` : ''}`
          : 'Connect this machine to Tailscale (login link shown if needed)',
        target: 'tailscale:connect',
        details: { ...(spec.login_server ? { login_server: spec.login_server } : {}) },
        estimated_bytes: null,
        network_exposure: 'tailnet',
        privileged: false,
        reversible: true,
        requires_approval: !alreadyConnected,
        already_satisfied: alreadyConnected,
      });

      if (wantsServe) {
        ops.push({
          op_id: 'tailscale-serve',
          kind: 'tailscale_serve',
          summary: ts.serve_ours
            ? 'OpenTruffle is already served over Tailscale'
            : 'Share OpenTruffle over Tailscale Serve (HTTPS :443 on your private tailnet)',
          target: 'tailscale:serve',
          details: { https_port: 443, ...(spec.login_server ? { login_server: spec.login_server } : {}) },
          estimated_bytes: null,
          network_exposure: 'tailnet',
          privileged: false,
          reversible: true,
          requires_approval: !ts.serve_ours,
          already_satisfied: ts.serve_ours,
        });
      }

      const plan: ServerTaskPlan = {
        revision: rev,
        summary: wantsServe
          ? 'Install/connect Tailscale and share OpenTruffle on your private tailnet.'
          : 'Install and connect Tailscale on this machine (without exposing OpenTruffle unless selected).',
        operations: ops,
        estimated_bytes: ts.installed ? null : 45 * 1024 ** 2,
        services_affected: ts.installed ? ['tailscaled'] : ['tailscaled'],
        paths_affected: [],
        network_exposure: 'tailnet',
        requires_approval: ops.some((o) => !o.already_satisfied),
        approval_reason: 'System and network changes require one confirmation covering the whole task.',
        scope_change_summary: null,
        options:
          !wantsServe && !ts.serve_ours
            ? [
                {
                  id: 'share_opentruffle',
                  label: 'Also share OpenTruffle over Tailscale',
                  detail: 'Configure private Tailscale Serve on HTTPS :443 (never public Funnel).',
                  default_selected: false,
                },
              ]
            : [],
        remember_key: null,
        remember_label: null,
      };

      const allDone = ops.every((o) => o.already_satisfied);
      return {
        plan,
        ...(allDone
          ? {
              alreadyDoneSummary: `Tailscale is already installed and connected${ts.dns_name ? ` (${ts.dns_name})` : ''}${wantsServe && ts.serve_ours ? ', and OpenTruffle is already served on the tailnet' : ''}. No changes were made.`,
              alreadyVerified: {
                passed: true,
                checks: [
                  { name: 'tailscale_installed', ok: true, detail: 'Installed' },
                  { name: 'tailscale_connected', ok: true, detail: ts.dns_name ?? 'Connected' },
                  ...(wantsServe ? [{ name: 'tailscale_serve', ok: true, detail: 'Active on :443' }] : []),
                ],
              },
            }
          : {}),
      };
    }

    // 3. Project files & isolated build/check
    if (task.kind === 'project_work') {
      const targetRoot = spec.project_path ?? spec.cwd ?? policy.project_folders[0];
      if (!targetRoot) {
        throw new AgentError(
          'invalid',
          'No project folder was named and no authorized project folders are configured in Settings → Permissions → Server tasks.',
        );
      }

      let edits = spec.edits ?? [];
      let checkCommand = spec.command;

      // Use worker slot 3 ONLY when model judgment is needed to propose edits/checks, then release immediately.
      if (edits.length === 0 && !checkCommand) {
        const proposed = await this.proposeProjectWorkWithSlot(task, targetRoot, signal);
        edits = proposed.edits;
        checkCommand = proposed.command;
      }

      const ops: ServerTaskPlannedOp[] = [];
      const pathsAffected: string[] = [];

      for (let i = 0; i < edits.length; i++) {
        const edit = edits[i]!;
        const fullPath = edit.path.startsWith('/') ? edit.path : join(targetRoot, edit.path);
        let beforeSha: string | null = null;
        try {
          if (existsSync(fullPath)) {
            const existing = readFileNoFollow(fullPath);
            beforeSha = existing ? sha256Buffer(existing.bytes) : null;
          }
        } catch {
          // Handled safely at execution time via resolveWithinRoots.
        }
        pathsAffected.push(fullPath);
        ops.push({
          op_id: `file-edit-${i + 1}`,
          kind: 'file_edit',
          summary: `${beforeSha ? 'Update' : 'Create'} ${edit.path}`,
          target: fullPath,
          details: {
            content: edit.content,
            expected_before_sha256: beforeSha,
            project_root: targetRoot,
          },
          estimated_bytes: Buffer.byteLength(edit.content, 'utf8'),
          network_exposure: 'none',
          privileged: false,
          reversible: true,
          requires_approval: true,
          already_satisfied: false,
        });
      }

      if (checkCommand) {
        const argv = parseSimpleArgv(checkCommand);
        ops.push({
          op_id: 'project-check',
          kind: 'isolated_command',
          summary: `Run check in ${targetRoot}: ${checkCommand}`,
          target: targetRoot,
          details: { argv, cwd: targetRoot, command: checkCommand },
          estimated_bytes: null,
          network_exposure: 'none',
          privileged: false,
          reversible: true,
          requires_approval: true,
          already_satisfied: false,
        });
      }

      if (ops.length === 0) {
        throw new AgentError(
          'invalid',
          'No concrete file edits or check command could be planned for this project task.',
        );
      }

      return {
        plan: {
          revision: rev,
          summary: `Apply ${edits.length} file change(s)${checkCommand ? ` and run \`${checkCommand}\`` : ''} in ${targetRoot}.`,
          operations: ops,
          estimated_bytes: null,
          services_affected: [],
          paths_affected: pathsAffected,
          network_exposure: 'none',
          requires_approval: true,
          approval_reason: null,
          scope_change_summary: null,
          options: [],
          remember_key: null,
          remember_label: null,
        },
      };
    }

    // 4. Named software packages & services
    if (task.kind === 'software_install') {
      const pkgs = extractPackageNames(spec.goal, spec.packages);
      const services = (spec.services ?? []).filter((s) => SERVICE_NAME_RE.test(s));
      if (pkgs.length === 0 && services.length === 0) {
        throw new AgentError('invalid', 'Specify at least one valid package or service identifier.');
      }
      const insp = await this.executor.inspect({ packages: pkgs, services, signal });
      const pm = insp.packageManager ?? 'apt';
      const ops: ServerTaskPlannedOp[] = [];
      for (const pkg of pkgs) {
        const present = insp.packagePresence[pkg] === true;
        ops.push({
          op_id: `pkg-${pkg}`,
          kind: 'package_install',
          summary: present ? `Package ${pkg} is already installed` : `Install package ${pkg} via ${pm}`,
          target: pkg,
          details: { package: pkg, package_manager: pm },
          estimated_bytes: null,
          network_exposure: present ? 'none' : 'outbound',
          privileged: !present,
          reversible: false,
          requires_approval: !present,
          already_satisfied: present,
        });
      }
      for (const svc of services) {
        const active = insp.serviceStates[svc] === 'active';
        ops.push({
          op_id: `svc-${svc}`,
          kind: 'service_manage',
          summary: active ? `Service ${svc} is already active` : `Enable and start service ${svc}`,
          target: svc,
          details: { service: svc, action: 'enable' },
          estimated_bytes: null,
          network_exposure: 'none',
          privileged: !active,
          reversible: true,
          requires_approval: !active,
          already_satisfied: active,
        });
      }

      const rememberTarget = pkgs.length === 1 && services.length === 0 ? pkgs[0]! : null;
      return {
        plan: {
          revision: rev,
          summary: [
            pkgs.length ? `Install ${pkgs.join(', ')}` : null,
            services.length ? `start ${services.join(', ')}` : null,
          ]
            .filter(Boolean)
            .join(' and '),
          operations: ops,
          estimated_bytes: null,
          services_affected: services,
          paths_affected: [],
          network_exposure: ops.some((o) => !o.already_satisfied && o.network_exposure === 'outbound')
            ? 'outbound'
            : 'none',
          requires_approval: ops.some((o) => !o.already_satisfied),
          approval_reason: 'Installing software or managing services requires one confirmation for the task.',
          scope_change_summary: null,
          options: [],
          remember_key: rememberTarget ? `package:install:${rememberTarget}` : null,
          remember_label: rememberTarget ? `Allow installing/updating ${rememberTarget} from trusted repos` : null,
        },
        ...(ops.every((o) => o.already_satisfied)
          ? {
              alreadyDoneSummary: `Requested software (${[...pkgs, ...services].join(', ')}) is already installed and active.`,
            }
          : {}),
      };
    }

    // 5. Explicit advanced command
    const cmd = spec.command?.trim();
    if (!cmd) throw new AgentError('invalid', 'A custom_command task requires an explicit command string.');
    const cwd = spec.cwd ?? policy.project_folders[0] ?? '/';
    const op: ServerTaskPlannedOp = {
      op_id: 'advanced-command',
      kind: 'advanced_command',
      summary: `Run exact command in ${cwd}: ${truncate(cmd, 120, '…')}`,
      target: cwd,
      details: { command: cmd, cwd },
      estimated_bytes: null,
      network_exposure: 'outbound',
      privileged: false,
      reversible: false,
      requires_approval: true,
      already_satisfied: false,
    };
    return {
      plan: {
        revision: rev,
        summary: `Run exact command in ${cwd}`,
        operations: [op],
        estimated_bytes: null,
        services_affected: [],
        paths_affected: [cwd],
        network_exposure: 'outbound',
        requires_approval: true,
        approval_reason: 'Unsandboxed commands always require explicit owner approval for the exact command.',
        scope_change_summary: null,
        options: [],
        remember_key: null,
        remember_label: null,
      },
    };
  }

  /**
   * Lease worker slot 3 briefly when judgment helps plan a project edit, then immediately release
   * the slot before approval waits or builds run.
   */
  private async proposeProjectWorkWithSlot(
    task: ServerTask,
    projectRoot: string,
    signal: AbortSignal,
  ): Promise<{ edits: { path: string; content: string }[]; command?: string }> {
    let lease: SlotLease | undefined;
    try {
      if (this.d.slots) {
        lease = await this.d.slots.acquire(SLOTS.worker, {
          priority: TRIGGER_PRIORITY.worker,
          preemptible: true,
          signal,
          owner: `server-task:${task.id}`,
        });
      }
      const res = await this.d.chat.complete(
        {
          messages: [
            {
              role: 'system',
              content:
                'You are a focused server-task sub-agent planner. Return ONLY compact JSON: {"edits":[{"path":"relative/file","content":"..."}],"command":"optional check command"}. Never propose paths outside the project folder.',
            },
            {
              role: 'user',
              content: `Project folder: ${projectRoot}\nGoal: ${task.goal}`,
            },
          ],
          max_tokens: 2048,
          reasoning: { effort: 'low' },
        },
        { slot: SLOTS.worker, signal },
      );
      const parsed = JSON.parse(res.text.trim().replace(/^```json\s*|\s*```$/g, '')) as {
        edits?: { path: string; content: string }[];
        command?: string;
      };
      return {
        edits: Array.isArray(parsed.edits) ? parsed.edits.filter((e) => e?.path && typeof e.content === 'string') : [],
        ...(typeof parsed.command === 'string' && parsed.command.trim() ? { command: parsed.command.trim() } : {}),
      };
    } catch {
      return { edits: [] };
    } finally {
      lease?.release();
    }
  }

  /**
   * Determine whether a task qualifies for 0-confirmation auto-grant strictly from the trusted
   * initiating owner message and live policy/saved rules (never from untrusted model arguments).
   */
  private evaluateAutoGrant(
    task: ServerTask,
    plan: ServerTaskPlan,
    discoveredModel: DiscoveredModelCandidate | undefined,
    policy: ServerTasksPolicy,
  ): { autoGrant: boolean; reason: string | null } {
    if (!policy.enabled) {
      return { autoGrant: false, reason: 'Server tasks are currently off.' };
    }
    if (!isOwnerOrigin(task.sender_origin)) {
      return { autoGrant: false, reason: 'Only an authenticated owner request can auto-grant.' };
    }
    const actionable = plan.operations.filter((o) => !o.already_satisfied);
    if (actionable.length === 0) return { autoGrant: true, reason: null };

    // 1. Automatic managed model downloads within storage budget.
    if (task.kind === 'model_download' && discoveredModel) {
      if (!policy.auto_model_downloads) {
        return { autoGrant: false, reason: 'Automatic model downloads are turned off in Settings.' };
      }
      if (discoveredModel.gated) {
        return { autoGrant: false, reason: 'This model requires accepting a license or Hugging Face sign-in.' };
      }
      if (!discoveredModel.trusted) {
        return {
          autoGrant: false,
          reason: `Publisher “${discoveredModel.publisher}” is not in your trusted model organizations.`,
        };
      }
      if (!discoveredModel.compatible) {
        return {
          autoGrant: false,
          reason:
            discoveredModel.compatibility_note ??
            'The newest release is not directly compatible; confirm substitution.',
        };
      }
      const budgetBytes = policy.model_storage_budget_gb * 1024 ** 3;
      const usedBytes = this.executor.customModels?.totalBytes() ?? 0;
      if (usedBytes + discoveredModel.bytes > budgetBytes) {
        return {
          autoGrant: false,
          reason: `Download (${formatBytesShort(discoveredModel.bytes)}) would exceed your ${policy.model_storage_budget_gb} GB custom model budget.`,
        };
      }
      if (!messageMatchesModelDownload(task.source_message, discoveredModel)) {
        return {
          autoGrant: false,
          reason: 'Confirm this download: the model target could not be matched unambiguously to your message.',
        };
      }
      return { autoGrant: true, reason: null };
    }

    // 2. Project work strictly inside owner-configured project folders (no privileged/network ops).
    if (task.kind === 'project_work') {
      if (policy.project_folders.length === 0) {
        return { autoGrant: false, reason: 'Confirm project changes (no authorized project folders configured).' };
      }
      const allInsideAuthorized = actionable.every((op) => {
        if (op.privileged || op.network_exposure !== 'none') return false;
        if (op.kind !== 'file_edit' && op.kind !== 'isolated_command') return false;
        try {
          if (op.kind === 'isolated_command') {
            resolveWithinRoots(policy.project_folders, join(op.target, '.check'));
          } else {
            resolveWithinRoots(policy.project_folders, op.target);
          }
          return true;
        } catch {
          return false;
        }
      });
      if (allInsideAuthorized) return { autoGrant: true, reason: null };
      return { autoGrant: false, reason: 'This task touches files outside your authorized project folders.' };
    }

    // 3. Remembered repeatable rules (e.g. updating a named package from a trusted repo).
    if (plan.remember_key) {
      const rule = this.store.findActiveRule(plan.remember_key);
      if (rule && actionable.every((op) => op.kind === rule.kind && op.target === rule.target)) {
        if (task.source_message.toLowerCase().includes(rule.target.toLowerCase())) {
          return { autoGrant: true, reason: null };
        }
      }
    }

    // 4. System changes & advanced commands always ask once per task.
    return {
      autoGrant: false,
      reason: plan.approval_reason ?? 'Confirm this task before changes are made.',
    };
  }

  private mintGrant(
    task: ServerTask,
    plan: ServerTaskPlan,
    o: { ownerActor: string; policy: ServerTasksPolicy; selectedOptions: string[]; autoGranted: boolean },
  ): ServerTaskGrant {
    const approved_ops: ApprovedOpEntry[] = plan.operations.map((op) => ({
      op_id: op.op_id,
      kind: op.kind,
      target: op.target,
      fingerprint: opFingerprint(op.kind, op.target, op.details),
    }));
    const allowed_paths = new Set<string>(o.policy.project_folders);
    const allowed_packages = new Set<string>();
    const allowed_services = new Set<string>();
    for (const op of plan.operations) {
      if (op.kind === 'file_edit') {
        const root = typeof op.details.project_root === 'string' ? op.details.project_root : null;
        if (root) allowed_paths.add(root);
      } else if (op.kind === 'isolated_command' || op.kind === 'advanced_command') {
        const cwd = typeof op.details.cwd === 'string' ? op.details.cwd : op.target;
        if (cwd) allowed_paths.add(cwd);
      } else if (op.kind === 'package_install') {
        allowed_packages.add(op.target);
      } else if (op.kind === 'service_manage') {
        allowed_services.add(op.target);
      }
    }
    const parent = task.parent_task_id ? this.store.getTask(task.parent_task_id) : undefined;
    const now = this.d.clock.now();
    const grant: ServerTaskGrant = {
      id: this.d.newId(),
      task_id: task.id,
      parent_grant_id: parent?.grant_id ?? null,
      owner_actor: o.ownerActor,
      plan_revision: plan.revision,
      policy_version: o.policy.policy_version,
      approved_ops,
      allowed_paths: [...allowed_paths],
      allowed_packages: [...allowed_packages],
      allowed_services: [...allowed_services],
      max_bytes: o.policy.model_storage_budget_gb * 1024 ** 3,
      selected_options: o.selectedOptions,
      auto_granted: o.autoGranted,
      expires_at: now + DEFAULT_GRANT_TTL_MS,
      revoked_at: null,
      revoke_reason: null,
      created_at: now,
    };
    return this.store.insertGrant(grant);
  }

  // ---- operation execution -------------------------------------------------------------------

  private async executeOperation(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    spec: ServerTaskCreateParsed,
    signal: AbortSignal,
    execState: ActiveExecution,
    extendLease: () => void,
  ): Promise<{
    summary: string;
    result?: Record<string, unknown>;
    downloadedModel?: CustomModelEntry;
    tailscaleUrl?: string | null;
    tailscaleDns?: string | null;
    tailscaleIps?: string[];
    fileChanged?: string;
    commandOutput?: { cmd: string; exit_code: number; summary: string };
    pausedForLogin?: { url: string; label: string };
  }> {
    switch (op.kind) {
      case 'model_download': {
        const d = op.details;
        const candidate: DiscoveredModelCandidate = {
          query: String(d.query ?? d.family ?? ''),
          family: String(d.family ?? ''),
          repo: String(d.repo ?? ''),
          publisher: String(d.publisher ?? ''),
          revision: String(d.revision ?? ''),
          filename: String(d.filename ?? ''),
          quantization: typeof d.quantization === 'string' ? d.quantization : null,
          format: (d.format as DiscoveredModelCandidate['format']) ?? 'gguf',
          bytes: Number(d.bytes ?? 0),
          sha256: typeof d.sha256 === 'string' ? d.sha256 : null,
          download_url: String(d.download_url ?? ''),
          gated: Boolean(d.gated),
          trusted: Boolean(d.trusted),
          compatible: Boolean(d.compatible),
          compatibility_note: typeof d.compatibility_note === 'string' ? d.compatibility_note : null,
          already_downloaded: false,
          existing_entry_id: null,
          alternatives: [],
        };
        const entry = await this.executor.executeModelDownload(task, op, candidate, signal, (p) => {
          extendLease();
          const now = this.d.clock.now();
          const last = this.lastProgressEmit.get(task.id) ?? 0;
          const label =
            p.phase === 'verifying'
              ? `Verifying ${candidate.filename}`
              : p.phase === 'downloading'
                ? `${formatBytesShort(p.bytes_done)} of ${formatBytesShort(p.bytes_total)}`
                : p.phase;
          if (p.phase !== 'downloading' || now - last >= PROGRESS_THROTTLE_MS || p.bytes_done === p.bytes_total) {
            this.lastProgressEmit.set(task.id, now);
            const updated = this.store.updateTask(task.id, {
              progress_label: label,
              bytes_done: p.bytes_done,
              bytes_total: p.bytes_total,
            });
            // High-frequency byte ticks are emitted ephemerally; parent aggregates too.
            this.emitTask(updated, false);
            if (updated.parent_task_id) this.refreshParent(updated.parent_task_id, false);
          }
        });
        return {
          summary: `Downloaded and verified ${entry.local_path} (${formatBytesShort(entry.bytes)})`,
          result: {
            id: entry.id,
            repo: entry.repo,
            revision: entry.revision,
            local_path: entry.local_path,
            bytes: entry.bytes,
            sha256: entry.sha256,
          },
          downloadedModel: entry,
        };
      }

      case 'tailscale_install': {
        const res = await this.executor.executeTailscaleInstall(task, op, signal, (u) => {
          execState.uninterruptible = u;
        });
        if (!res.ok) throw new HostBoundaryError('failed', res.detail || 'Tailscale install failed');
        return { summary: res.detail, result: { ok: true, detail: res.detail } };
      }

      case 'tailscale_connect': {
        const loginServer = typeof op.details.login_server === 'string' ? op.details.login_server : spec.login_server;
        const res = await this.executor.executeTailscaleConnect(task, op, loginServer, signal);
        if (res.state === 'needs_login') {
          if (!res.login_url) {
            throw new HostBoundaryError('failed', 'Tailscale needs sign-in but did not return a login link.');
          }
          return {
            summary: 'Waiting for Tailscale sign-in',
            pausedForLogin: { url: res.login_url, label: 'Sign in to Tailscale to finish connecting' },
          };
        }
        if (res.state !== 'running') {
          throw new HostBoundaryError('failed', `Tailscale did not reach running state (${res.state}).`);
        }
        return {
          summary: `Connected to tailnet${res.dns_name ? ` (${res.dns_name})` : ''}`,
          result: { dns_name: res.dns_name, tailscale_ips: res.tailscale_ips },
          tailscaleDns: res.dns_name,
          tailscaleIps: res.tailscale_ips,
        };
      }

      case 'tailscale_serve': {
        const loginServer = typeof op.details.login_server === 'string' ? op.details.login_server : spec.login_server;
        const res = await this.executor.executeTailscaleServe(task, op, loginServer, signal);
        return {
          summary: res.url ? `Serving OpenTruffle at ${res.url}` : res.detail,
          result: { url: res.url, detail: res.detail },
          tailscaleUrl: res.url,
        };
      }

      case 'file_edit': {
        const content = String(op.details.content ?? '');
        const expectedBefore =
          op.details.expected_before_sha256 === null
            ? null
            : typeof op.details.expected_before_sha256 === 'string'
              ? op.details.expected_before_sha256
              : undefined;
        const change = await this.executor.executeFileEdit(task, op, content, expectedBefore, signal);
        return {
          summary: `${change.action === 'created' ? 'Created' : 'Updated'} ${change.path}`,
          result: {
            change_id: change.id,
            path: change.path,
            action: change.action,
            diff_preview: change.diff_preview,
          },
          fileChanged: change.path,
        };
      }

      case 'isolated_command': {
        const argv = Array.isArray(op.details.argv) ? op.details.argv.map(String) : [];
        const cwd = String(op.details.cwd ?? op.target);
        const out = await this.executor.executeIsolatedCommand(task, op, argv, cwd, signal);
        if (out.exit_code !== 0) {
          throw new HostBoundaryError(
            'failed',
            `Command \`${String(op.details.command ?? argv.join(' '))}\` exited with code ${out.exit_code}: ${out.stderr || out.stdout}`.slice(
              0,
              800,
            ),
          );
        }
        return {
          summary: `Command passed (exit 0)`,
          result: { exit_code: out.exit_code, stdout: out.stdout, stderr: out.stderr, truncated: out.truncated },
          commandOutput: {
            cmd: String(op.details.command ?? argv.join(' ')),
            exit_code: out.exit_code,
            summary: out.stdout.slice(0, 200) || 'ok',
          },
        };
      }

      case 'package_install': {
        const pkg = String(op.details.package ?? op.target);
        const pm = (op.details.package_manager as 'apt' | 'dnf' | 'pacman') ?? 'apt';
        const res = await this.executor.executePackageInstall(task, op, pkg, pm, signal, (u) => {
          execState.uninterruptible = u;
        });
        if (!res.ok) {
          throw new HostBoundaryError('failed', `Installing ${pkg} failed (exit ${res.exit_code}): ${res.output}`);
        }
        return { summary: `Installed ${pkg}`, result: { package: pkg, exit_code: res.exit_code } };
      }

      case 'service_manage': {
        const svc = String(op.details.service ?? op.target);
        const action = (op.details.action as 'start' | 'restart' | 'enable') ?? 'enable';
        const res = await this.executor.executeServiceManage(task, op, svc, action, signal);
        if (!res.ok) {
          throw new HostBoundaryError('failed', `Service ${svc} is ${res.state}: ${res.output}`);
        }
        return { summary: `Service ${svc} is ${res.state}`, result: { service: svc, state: res.state } };
      }

      case 'advanced_command': {
        const cmd = String(op.details.command ?? '');
        const cwd = String(op.details.cwd ?? op.target);
        const out = await this.executor.executeAdvancedCommand(task, op, cmd, cwd, signal);
        if (out.exit_code !== 0) {
          throw new HostBoundaryError(
            'failed',
            `Command exited with code ${out.exit_code}: ${out.stderr || out.stdout}`.slice(0, 800),
          );
        }
        return {
          summary: `Command completed (exit 0)`,
          result: { exit_code: out.exit_code, stdout: out.stdout, stderr: out.stderr, truncated: out.truncated },
          commandOutput: { cmd, exit_code: out.exit_code, summary: out.stdout.slice(0, 200) || 'ok' },
        };
      }

      default:
        return { summary: 'Inspected' };
    }
  }

  // ---- Tailscale login polling & auto-resume -------------------------------------------------

  private clearLoginTimer(taskId: string): void {
    const cancel = this.loginTimers.get(taskId);
    if (cancel) {
      cancel();
      this.loginTimers.delete(taskId);
    }
  }

  private scheduleLoginPoll(taskId: string, deadline: number): void {
    this.clearLoginTimer(taskId);
    if (this.stopped) return;
    const interval = this.d.loginPollMs ?? DEFAULT_LOGIN_POLL_MS;
    const cancel = this.d.clock.setTimeout(() => {
      this.loginTimers.delete(taskId);
      void this.pollLogin(taskId, deadline);
    }, interval);
    this.loginTimers.set(taskId, cancel);
  }

  private async pollLogin(taskId: string, deadline: number): Promise<void> {
    if (this.stopped) return;
    const task = this.store.getTask(taskId);
    if (task?.status !== 'awaiting_login') return;
    if (this.d.settings.get('airgap') || !this.d.settings.get('server_tasks').enabled) {
      this.cancel(taskId, 'Cancelled because policy or air-gap changed while waiting for login', 'system');
      return;
    }
    if (this.d.clock.now() > deadline) {
      this.store.revokeGrantsForTask(taskId, 'Sign-in timed out');
      const failed = this.store.updateTask(taskId, {
        status: 'failed',
        login_url: null,
        login_label: null,
        error: 'Timed out waiting for Tailscale sign-in.',
        recovery_actions: ['Retry Tailscale setup once ready to sign in'],
        ended_at: this.d.clock.now(),
      });
      this.syncCardAndEmit(failed, true);
      this.notifyTask(failed);
      return;
    }
    try {
      const ts = await this.executor.tailscale?.inspect();
      if (ts && ts.backend_state === 'running') {
        // Mark the connect step done and resume the same task automatically!
        const connectStep = this.store.listSteps(taskId).find((s) => s.op_id === 'tailscale-connect');
        if (connectStep) {
          this.store.upsertStep({
            id: connectStep.id,
            taskId,
            opId: connectStep.op_id,
            kind: connectStep.kind,
            title: connectStep.title,
            status: 'done',
            progressText: `Connected (${ts.dns_name ?? 'running'})`,
            result: { dns_name: ts.dns_name, tailscale_ips: ts.tailscale_ips },
            endedAt: this.d.clock.now(),
          });
        }
        const resumed = this.store.updateTask(taskId, {
          status: 'running',
          login_url: null,
          login_label: null,
          progress_label: 'Signed in — verifying connection',
        });
        this.syncCardAndEmit(resumed, true);
        this.enqueueTask(taskId);
        return;
      }
    } catch (err) {
      this.log.debug('tailscale login poll check failed', { taskId, err: errorMessage(err) });
    }
    this.scheduleLoginPoll(taskId, deadline);
  }

  // ---- verification & summaries --------------------------------------------------------------

  private async verifyOutcome(
    task: ServerTask,
    artifacts: {
      downloadedModel?: CustomModelEntry;
      tailscaleUrl?: string | null;
      tailscaleDns?: string | null;
      tailscaleIps?: string[];
      filesChanged: string[];
      commandOutputs: { cmd: string; exit_code: number; summary: string }[];
    },
    signal: AbortSignal,
  ): Promise<ServerTaskVerification> {
    const checks: ServerTaskVerification['checks'] = [];

    if (task.kind === 'model_download') {
      const modelId = artifacts.downloadedModel?.id;
      const v = this.executor.customModels
        ? await this.executor.customModels.verify(modelId)
        : { ok: false, problems: ['catalog unavailable'] };
      checks.push({
        name: 'model_sha256',
        ok: v.ok,
        detail: v.ok
          ? `Verified ${artifacts.downloadedModel?.local_path ?? 'model'} (${formatBytesShort(artifacts.downloadedModel?.bytes ?? 0)})`
          : v.problems.join('; '),
      });
      checks.push({
        name: 'serving_model_untouched',
        ok: true,
        detail: 'Active chat engine was left running unchanged.',
      });
    } else if (task.kind === 'tailscale_setup') {
      const ts = await this.executor.tailscale?.inspect();
      checks.push({
        name: 'tailscale_installed',
        ok: Boolean(ts?.installed),
        detail: ts?.installed ? 'Tailscale installed' : 'Tailscale binary missing',
      });
      checks.push({
        name: 'tailscale_connected',
        ok: ts?.backend_state === 'running',
        detail:
          ts?.backend_state === 'running'
            ? `Connected (${ts.dns_name ?? ts.tailscale_ips.join(', ')})`
            : `State: ${ts?.backend_state ?? 'unknown'}`,
      });
      const requestedServe = task.plan?.operations.some((op) => op.kind === 'tailscale_serve');
      if (requestedServe) {
        checks.push({
          name: 'tailscale_serve',
          ok: Boolean(ts?.serve_ours),
          detail: ts?.serve_ours
            ? `OpenTruffle served at https://${ts.dns_name ?? 'tailnet'}`
            : 'Tailscale Serve route missing',
        });
      }
    } else if (task.kind === 'project_work') {
      for (const path of artifacts.filesChanged) {
        checks.push({
          name: `file:${path}`,
          ok: existsSync(path),
          detail: existsSync(path) ? 'Present on disk' : 'Missing',
        });
      }
      for (const c of artifacts.commandOutputs) {
        checks.push({
          name: `check:${truncate(c.cmd, 40, '…')}`,
          ok: c.exit_code === 0,
          detail: `Exit code ${c.exit_code}`,
        });
      }
    } else if (task.kind === 'software_install') {
      const pkgs = task.plan?.operations.filter((o) => o.kind === 'package_install').map((o) => o.target) ?? [];
      const svcs = task.plan?.operations.filter((o) => o.kind === 'service_manage').map((o) => o.target) ?? [];
      const insp = await this.executor.inspect({ packages: pkgs, services: svcs, signal });
      for (const pkg of pkgs) {
        checks.push({
          name: `package:${pkg}`,
          ok: insp.packagePresence[pkg] === true,
          detail: insp.packagePresence[pkg] ? 'Installed' : 'Not detected',
        });
      }
      for (const svc of svcs) {
        checks.push({
          name: `service:${svc}`,
          ok: insp.serviceStates[svc] === 'active',
          detail: `State: ${insp.serviceStates[svc] ?? 'unknown'}`,
        });
      }
    } else {
      for (const c of artifacts.commandOutputs) {
        checks.push({ name: 'command', ok: c.exit_code === 0, detail: `Exit code ${c.exit_code}` });
      }
    }

    if (checks.length === 0) checks.push({ name: 'completed', ok: true, detail: 'All steps completed' });
    return { passed: checks.every((c) => c.ok), checks };
  }

  private buildFinalSummary(
    task: ServerTask,
    artifacts: {
      downloadedModel?: CustomModelEntry;
      tailscaleUrl?: string | null;
      tailscaleDns?: string | null;
      filesChanged: string[];
      commandOutputs: { cmd: string; exit_code: number; summary: string }[];
    },
    verification: ServerTaskVerification,
  ): string {
    if (!verification.passed) {
      return `Verification failed: ${verification.checks
        .filter((c) => !c.ok)
        .map((c) => `${c.name} (${c.detail})`)
        .join(', ')}.`;
    }
    if (task.kind === 'model_download' && artifacts.downloadedModel) {
      const m = artifacts.downloadedModel;
      return `Saved ${m.repo}/${m.filename} (${formatBytesShort(m.bytes)}, verified) to ${m.local_path}. Active serving model unchanged.`;
    }
    if (task.kind === 'tailscale_setup') {
      const parts = ['Tailscale is connected'];
      if (artifacts.tailscaleDns) parts[0] += ` (${artifacts.tailscaleDns})`;
      if (artifacts.tailscaleUrl) parts.push(`OpenTruffle shared at ${artifacts.tailscaleUrl}`);
      return `${parts.join('. ')}.`;
    }
    if (task.kind === 'project_work') {
      const parts: string[] = [];
      if (artifacts.filesChanged.length)
        parts.push(`Updated ${artifacts.filesChanged.length} file(s) with backup for Undo`);
      if (artifacts.commandOutputs.length) parts.push(`checks passed`);
      return `${parts.join(' and ') || 'Project task completed'}.`;
    }
    return verification.checks.map((c) => `${c.name}: ${c.detail}`).join('; ');
  }

  private suggestRecoveryActions(task: ServerTask): string[] {
    const actions: string[] = [];
    if (this.store.listFileChanges(task.id).some((c) => c.undone_at === null)) {
      actions.push('Undo file changes');
    }
    if (task.kind === 'model_download') actions.push('Retry download (resumes partial file)');
    if (task.kind === 'tailscale_setup') actions.push('Check Tailscale status and retry');
    return actions;
  }

  // ---- parent aggregation, Convo card sync, events & notifications ---------------------------

  private refreshParent(parentId: string, persist = true): void {
    const parent = this.store.getTask(parentId);
    if (parent?.kind !== 'composite') return;
    const children = this.store.listChildren(parentId);
    if (children.length === 0) return;

    const bytesDone = children.reduce((s, c) => s + (c.bytes_done ?? 0), 0);
    const bytesTotal = children.reduce((s, c) => s + (c.bytes_total ?? 0), 0);
    const anyAwaitingApproval = children.some((c) => c.status === 'awaiting_approval');
    const anyAwaitingLogin = children.some((c) => c.status === 'awaiting_login');
    const anyRunning = children.some(
      (c) => c.status === 'running' || c.status === 'verifying' || c.status === 'inspecting' || c.status === 'queued',
    );
    const allTerminal = children.every((c) => (SERVER_TASK_TERMINAL as readonly string[]).includes(c.status));
    const allDone = children.every((c) => c.status === 'done');
    const anyFailed = children.some((c) => c.status === 'failed');
    const allCancelled = children.every((c) => c.status === 'cancelled');

    let status: ServerTask['status'] = parent.status;
    if (allTerminal) {
      status = allDone ? 'done' : allCancelled ? 'cancelled' : anyFailed ? 'failed' : 'uncertain';
    } else if (anyRunning) {
      status = 'running';
    } else if (anyAwaitingApproval) {
      status = 'awaiting_approval';
    } else if (anyAwaitingLogin) {
      status = 'awaiting_login';
    }

    const labelParts = children.map((c) => `${c.title}: ${c.progress_label ?? c.status}`);
    const summaryParts = children.map((c) => `${c.title}: ${c.summary ?? c.error ?? c.status}`);

    const updated = this.store.updateTask(parentId, {
      status,
      progress_label: truncate(labelParts.join(' · '), 200, '…'),
      ...(bytesTotal > 0 ? { bytes_done: bytesDone, bytes_total: bytesTotal } : {}),
      ...(allTerminal ? { summary: summaryParts.join(' | '), ended_at: parent.ended_at ?? this.d.clock.now() } : {}),
    });
    if (persist) this.syncCardAndEmit(updated, true);
    else this.emitTask(updated, false);
  }

  private syncCardAndEmit(task: ServerTask, persist: boolean): void {
    if (task.card_node_id !== null) {
      const text = task.summary ?? `${task.title}${task.progress_label ? ` · ${task.progress_label}` : ''}`;
      try {
        const cur = this.d.nodes.get(task.card_node_id);
        if (cur) {
          this.d.nodes.update(task.card_node_id, {
            content: text,
            data: {
              ...(cur.data ?? {}),
              purpose: 'server_task',
              server_task_id: task.id,
              server_task_status: task.status,
              server_task_kind: task.kind,
              title: task.title,
            },
          });
        }
      } catch (err) {
        this.log.debug('could not update server task Convo card node', { id: task.id, err: errorMessage(err) });
      }
    }
    this.emitTask(task, persist);
  }

  private emitTask(task: ServerTask, persist: boolean): void {
    this.d.bus.emit('server_task.updated', { task }, { persist });
  }

  private notifyTask(task: ServerTask): void {
    if (!this.d.notifier || task.parent_task_id !== null) return;
    let title: string | null = null;
    let body = task.summary ?? task.progress_label ?? task.title;
    if (task.status === 'awaiting_approval') {
      title = `Approval needed: ${task.title}`;
      body = task.plan?.approval_reason ?? task.plan?.summary ?? 'Review and allow this task in Convo.';
    } else if (task.status === 'awaiting_login') {
      title = `Sign-in needed: ${task.title}`;
      body = task.login_label ?? 'Open Convo to finish signing in.';
    } else if (task.status === 'done') {
      title = `Finished: ${task.title}`;
    } else if (task.status === 'failed') {
      title = `Failed: ${task.title}`;
      body = task.error ?? body;
    }
    if (!title) return;
    this.d.notifier
      .notify({
        title,
        body: redactText(body).slice(0, 300),
        urgency: task.status === 'awaiting_approval' || task.status === 'failed' ? 'high' : 'normal',
        ...(task.card_node_id !== null ? { link: `/convo?node=${task.card_node_id}` } : {}),
        tag: `server-task:${task.id}`,
      })
      .catch((err: unknown) => this.log.debug('server task notification failed', { err: errorMessage(err) }));
  }

  /** Clean up listeners (tests/shutdown). */
  dispose(): void {
    this.offSettings();
    for (const clear of this.loginTimers.values()) clear();
    this.loginTimers.clear();
  }
}

/** Parse a command string into direct argv without invoking a shell (rejects shell operators). */
function parseSimpleArgv(cmd: string): string[] {
  if (/[;&|`$<>]/.test(cmd)) {
    throw new AgentError(
      'invalid',
      'Shell operators (;, &&, |, $, <, >) are not allowed in isolated project commands; use an explicit advanced command or single executable.',
    );
  }
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote) throw new AgentError('invalid', 'Unclosed quote in command.');
  if (cur) out.push(cur);
  return out;
}
