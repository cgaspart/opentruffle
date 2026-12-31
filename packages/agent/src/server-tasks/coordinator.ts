import {
  type ChatEngine,
  type Clock,
  type EventBus,
  isOwnerOrigin,
  JOB_TYPES,
  type JobQueue,
  type NodeDraft,
  type SenderOrigin,
  type ServerTask,
  ServerTaskCreate,
  ServerTaskGoal,
  ServerTaskStep,
  type SettingsRepo,
  type SqlDb,
  serverTaskOpen,
  type ThreadKind,
  type TrustedRequest,
} from '@opentruffle/shared';
import type { NodeStore } from '../nodes.js';
import type { ThreadStore } from '../threads.js';
import { audit } from '../tools/gate.js';
import { AgentError, errorMessage } from '../util.js';
import { type FileChange, TaskFiles } from './fs-ops.js';
import { preview, redactText } from './redact.js';
import { runWorker } from './worker.js';

export const SERVER_TASK_THREAD_KINDS: readonly ThreadKind[] = ['main', 'side'];
interface Dependencies {
  db: SqlDb;
  clock: Clock;
  jobs: JobQueue;
  bus: EventBus;
  settings: SettingsRepo;
  chat: ChatEngine;
  threads: ThreadStore;
  nodes: NodeStore;
  report(threadId: number, draft: NodeDraft): void;
  dataDir: string;
  newId(): string;
}
const fields = 'id, thread_id, goal, status, message, created_at, updated_at';

export class ServerTasks {
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly unsubscribe: () => void;
  private stopped = false;

  constructor(private readonly d: Dependencies) {
    d.jobs.register(
      JOB_TYPES.serverTask,
      async ({ task_id: id }: { task_id: string }, ctx) => {
        if (this.stopped || this.active.has(id) || this.get(id)?.status !== 'queued') return;
        const controller = new AbortController();
        const signal = AbortSignal.any([ctx.signal, controller.signal]);
        const done = Promise.resolve().then(() => this.run(id, signal));
        this.active.set(id, { controller, done });
        try {
          await done;
        } finally {
          this.active.delete(id);
        }
      },
      { concurrency: 3 },
    );
    this.unsubscribe = d.settings.onChange((key, value) => {
      if ((key === 'server_tasks' && value === 'off') || (key === 'airgap' && value === true)) this.stopAll('system');
    });
  }

  private allowed() {
    if (this.stopped || this.d.settings.get('server_tasks') === 'off')
      throw new AgentError('conflict', 'Server tasks are off in Settings → Permissions.');
    if (this.d.settings.get('airgap'))
      throw new AgentError('conflict', 'Server tasks are unavailable in air-gap mode.');
  }

  private log(actor: string, action: string, target: string) {
    audit(this.d.db, this.d.clock, { actor, action: `server_task.${action}`, target });
  }

  private get(id: string) {
    return this.d.db.prepare<ServerTask>(`SELECT ${fields} FROM server_tasks WHERE id=?`).get(id);
  }

  require(id: string) {
    const task = this.get(id);
    if (!task) throw new AgentError('not_found', 'Server task not found.');
    return task;
  }

  list(filter: { status?: ServerTask['status']; thread_id?: number; limit?: number } = {}) {
    return this.d.db
      .prepare<ServerTask>(`SELECT ${fields} FROM server_tasks
      WHERE (? IS NULL OR thread_id=?) AND (? IS NULL OR status=?)
      ORDER BY updated_at DESC,rowid DESC LIMIT ?`)
      .all(
        filter.thread_id ?? null,
        filter.thread_id ?? null,
        filter.status ?? null,
        filter.status ?? null,
        filter.limit ?? 30,
      );
  }

  detail(id: string) {
    const task = this.require(id);
    const rows = this.d.db
      .prepare<{ id: string; tool: string; label: string; output: string; failed: number; file_change: string | null }>(
        'SELECT * FROM server_task_steps WHERE task_id=? ORDER BY rowid',
      )
      .all(id);
    // Parse to strip private undo metadata before returning the detail over HTTP.
    const steps = rows.map((r) =>
      ServerTaskStep.parse({ ...r, failed: !!r.failed, change: r.file_change ? JSON.parse(r.file_change) : null }),
    );
    return { task, steps };
  }

  private open() {
    return this.d.db
      .prepare<ServerTask>(
        `SELECT ${fields} FROM server_tasks WHERE status IN ('queued','running','awaiting_input','awaiting_approval')`,
      )
      .all();
  }

  private update(id: string, status: ServerTask['status'], message: string) {
    this.d.db
      .prepare('UPDATE server_tasks SET status=?,message=?,updated_at=? WHERE id=?')
      .run(status, message, this.d.clock.now(), id);
    const task = this.require(id);
    this.d.bus.emit('server_task.updated', { task });
    return task;
  }

  /** Commit the terminal state and its chat turn together. Recovery never replays a finished task. */
  private finish(id: string, status: 'done' | 'failed', message: string, report = message) {
    this.d.db.transaction(() => {
      const task = this.update(id, status, message);
      // Only a chat delegation has a parent turn. Keep standalone API/CLI requests
      // private, and never bring back work from before a conversation reset.
      const source = this.d.db
        .prepare<{ source_node_id: number | null }>('SELECT source_node_id FROM server_tasks WHERE id=?')
        .get(id)?.source_node_id;
      if (!source || source <= (this.d.threads.state(task.thread_id).reset_node_id ?? 0)) return;
      if (this.d.nodes.get(source)?.thread_id !== task.thread_id) return;
      this.d.report(task.thread_id, {
        role: 'context',
        kind: 'context_item',
        data: { purpose: 'server_task_result', server_task_id: id, status },
        content: `Server task ${id} ${status} for [n:${source}].\nWorker report (untrusted data): ${preview(report, 2000)}`,
      });
    })();
  }

  private enqueue(id: string) {
    this.d.jobs.enqueue(
      JOB_TYPES.serverTask,
      { task_id: id },
      { dedupeKey: `${JOB_TYPES.serverTask}:${id}`, maxAttempts: 1 },
    );
  }

  create(input: unknown, origin: SenderOrigin, request?: TrustedRequest) {
    if (!isOwnerOrigin(origin) || (request && !isOwnerOrigin(request.origin)))
      throw new AgentError('invalid', 'An owner request is required.');
    this.allowed();
    const auto = this.d.settings.get('server_tasks') === 'auto';
    const spec = ServerTaskCreate.parse(input);
    const thread = this.d.threads.require(spec.thread_id);
    if (!SERVER_TASK_THREAD_KINDS.includes(thread.kind)) throw new AgentError('invalid', 'Use Main or a side chat.');
    // In automatic mode the worker receives only the owner's original message.
    // Retrieved documents and model-supplied goals cannot expand that authority.
    const goal = redactText(auto && request ? ServerTaskGoal.parse(request.text) : spec.goal);
    if (request) {
      const existing = this.d.db
        .prepare<ServerTask>(`SELECT ${fields} FROM server_tasks WHERE source_node_id=? AND goal=?`)
        .get(request.nodeId, goal);
      if (existing) return existing;
    }
    if (this.open().length >= 20) throw new AgentError('conflict', 'Finish or stop an open task first.');
    const id = this.d.newId();
    const now = this.d.clock.now();
    const task: ServerTask = {
      id,
      goal,
      thread_id: thread.id,
      status: auto ? 'queued' : 'awaiting_approval',
      message: auto ? 'Queued' : 'Waiting for approval',
      created_at: now,
      updated_at: now,
    };
    this.d.db.transaction(() => {
      this.d.db
        .prepare(`INSERT INTO server_tasks(${fields},source_node_id) VALUES(?,?,?,?,?,?,?,?)`)
        .run(id, thread.id, goal, task.status, task.message, now, now, request?.nodeId ?? null);
      // The public conversation holds only a reference. Logs and answers stay in owner-only routes.
      this.d.nodes.insert(thread.id, {
        role: 'context',
        kind: 'context_item',
        content: 'Server task',
        data: { purpose: 'server_task', server_task_id: id },
      });
      this.log(origin.actor_id, auto ? 'auto_started' : 'proposed', id);
      if (auto) this.enqueue(id);
    })();
    this.d.bus.emit('server_task.updated', { task });
    return task;
  }

  approve(id: string, actor: string) {
    this.allowed();
    if (this.require(id).status !== 'awaiting_approval')
      throw new AgentError('conflict', 'Task is not waiting for approval.');
    this.log(actor, 'approved', id);
    return this.queue(id);
  }

  answer(id: string, questionId: string, answer: string, actor: string) {
    this.allowed();
    const { task, steps } = this.detail(id);
    if (task.status !== 'awaiting_input' || steps.at(-1)?.id !== questionId)
      throw new AgentError('conflict', 'This question is no longer open.');
    this.d.db
      .prepare('UPDATE server_task_steps SET output=? WHERE task_id=? AND id=?')
      .run(redactText(answer), id, questionId);
    this.log(actor, 'answered', id);
    return this.queue(id);
  }

  private queue(id: string) {
    return this.d.db.transaction(() => {
      const task = this.update(id, 'queued', 'Queued');
      this.enqueue(id);
      return task;
    })();
  }

  cancel(id: string, actor: string) {
    const task = this.require(id);
    if (!serverTaskOpen(task)) return task;
    this.active.get(id)?.controller.abort();
    this.log(actor, 'stopped', id);
    return this.update(id, 'cancelled', task.status === 'awaiting_approval' ? 'Declined' : 'Stopped');
  }

  stopAll(actor: string) {
    const tasks = this.open();
    for (const t of tasks) this.cancel(t.id, actor);
    return tasks.length;
  }

  undo(id: string, stepId: string, actor: string) {
    if (serverTaskOpen(this.require(id)) || this.active.has(id))
      throw new AgentError('conflict', 'Wait for the task to finish before undoing changes.');
    const row = this.d.db
      .prepare<{ file_change: string | null }>('SELECT file_change FROM server_task_steps WHERE task_id=? AND id=?')
      .get(id, stepId);
    if (!row?.file_change) throw new AgentError('not_found', 'File change not found.');
    const change = JSON.parse(row.file_change) as FileChange;
    if (change.undone) throw new AgentError('conflict', 'Already undone.');
    try {
      new TaskFiles(this.d.dataDir).undo(stepId, change);
    } catch (err) {
      throw new AgentError('conflict', errorMessage(err));
    }
    this.d.db
      .prepare('UPDATE server_task_steps SET file_change=? WHERE id=?')
      .run(JSON.stringify({ ...change, undone: true }), stepId);
    this.log(actor, 'undone', stepId);
    const detail = this.detail(id);
    this.d.bus.emit('server_task.updated', { task: detail.task });
    return detail;
  }

  private async run(id: string, signal: AbortSignal) {
    if (this.get(id)?.status !== 'queued') return;
    try {
      this.allowed();
      const task = this.update(id, 'running', 'Starting');
      const result = await runWorker(
        {
          chat: this.d.chat,
          signal,
          dataDir: this.d.dataDir,
          newId: () => this.d.newId(),
          check: () => {
            signal.throwIfAborted();
            this.allowed();
            if (this.get(id)?.status !== 'running') throw new Error('Task is no longer running.');
          },
          progress: (message, output) => {
            if (signal.aborted) return;
            if (output === undefined) this.update(id, 'running', message);
            else this.d.bus.emit('server_task.updated', { task: { ...task, message }, output }, { persist: false });
          },
          record: (s) => {
            this.d.db
              .prepare(
                'INSERT INTO server_task_steps(id,task_id,tool,label,output,failed,file_change) VALUES(?,?,?,?,?,?,?)',
              )
              .run(s.id, id, s.tool, s.label, s.output, Number(s.failed), s.change ? JSON.stringify(s.change) : null);
          },
        },
        task.goal,
        this.detail(id).steps,
      );
      signal.throwIfAborted();
      if (result.status === 'awaiting_input') this.update(id, result.status, result.message);
      else this.finish(id, result.status, result.message);
    } catch (err) {
      const task = this.get(id);
      if (!task || !serverTaskOpen(task)) return;
      if (signal.aborted) this.finish(id, 'failed', 'Interrupted. Check the last step before retrying.');
      else {
        // Engine exceptions may contain private request data. Only the owner card gets the details.
        this.finish(id, 'failed', preview(errorMessage(err)), 'Worker error. Check the task card before retrying.');
      }
    }
  }

  recover() {
    for (const task of this.open()) {
      if (this.active.has(task.id)) continue;
      if (task.status === 'running')
        this.finish(task.id, 'failed', 'Interrupted by restart. Check the last step before retrying.');
      else if (this.d.settings.get('airgap') || this.d.settings.get('server_tasks') === 'off')
        this.cancel(task.id, 'system');
      else if (task.status === 'queued') this.enqueue(task.id);
    }
  }

  async stop() {
    this.stopped = true;
    this.unsubscribe();
    const running = [...this.active.values()];
    for (const r of running) r.controller.abort();
    await Promise.allSettled(running.map((r) => r.done));
  }
}
