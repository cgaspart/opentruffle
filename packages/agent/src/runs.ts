import type {
  Clock,
  EventBus,
  Run,
  RunMetrics,
  RunStatus,
  RunStepManifest,
  RunTrigger,
  SlotId,
  SqlDb,
  ToolSpec,
} from '@opentruffle/shared';
import { canonicalJson, keep, parseJson, parseJsonObject, sha256 } from './util.js';

interface RunRow {
  id: string;
  thread_id: number;
  trigger: RunTrigger;
  status: RunStatus;
  slot: number | null;
  adapter_id: string | null;
  started_at: number | null;
  ended_at: number | null;
  error: string | null;
  metrics: string | null;
}

/**
 * `run_steps.manifest` as the agent writes it: the shared RunStepManifest plus extension fields the
 * agent needs to rebuild a prompt byte for byte (ignored by readers that parse with the shared
 * schema).
 */
export interface AgentStepManifest extends RunStepManifest {
  /** Insights rendered into the system message (ids, in render order). */
  insight_ids?: string[];
  /** Reasoning effort of the request (→ chat_template_kwargs). */
  reasoning?: 'off' | 'low' | 'medium' | 'high';
  /** Slot the request was pinned to. */
  slot?: SlotId;
  /** Thread the prompt was assembled for. */
  thread_id?: number;
}

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running', 'interaction_required'];

const rowToRun = (r: RunRow): Run => ({
  id: r.id,
  thread_id: r.thread_id,
  trigger: r.trigger,
  status: r.status,
  slot: r.slot === null ? null : (r.slot as SlotId),
  adapter_id: r.adapter_id,
  started_at: r.started_at,
  ended_at: r.ended_at,
  error: r.error,
  metrics: parseJsonObject(r.metrics) as RunMetrics | null,
});

/** `runs`, `run_steps`, `prompt_versions` and `toolsets`. */
export class RunStore {
  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly bus: EventBus,
  ) {}

  create(o: { id: string; threadId: number; trigger: RunTrigger; adapterId?: string | null }): Run {
    this.db
      .prepare("INSERT INTO runs(id, thread_id, trigger, status, adapter_id) VALUES (?, ?, ?, 'queued', ?)")
      .run(o.id, o.threadId, o.trigger, o.adapterId ?? null);
    const run = this.get(o.id)!;
    this.emitStatus(run);
    return run;
  }

  get(id: string): Run | undefined {
    const r = this.db.prepare<RunRow>('SELECT * FROM runs WHERE id = ?').get(id);
    return r ? rowToRun(r) : undefined;
  }

  /** Runs of a thread in one of `statuses`, oldest first. */
  byThread(threadId: number, statuses: readonly RunStatus[]): Run[] {
    return this.db
      .prepare<RunRow>(
        `SELECT * FROM runs WHERE thread_id = ? AND status IN (${statuses.map(() => '?').join(',')})
         ORDER BY rowid`,
      )
      .all(threadId, ...statuses)
      .map(rowToRun);
  }

  byStatus(statuses: readonly RunStatus[]): Run[] {
    return this.db
      .prepare<RunRow>(`SELECT * FROM runs WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY rowid`)
      .all(...statuses)
      .map(rowToRun);
  }

  update(
    id: string,
    patch: Partial<
      Pick<Run, 'status' | 'slot' | 'started_at' | 'ended_at' | 'error' | 'metrics' | 'adapter_id' | 'trigger'>
    >,
  ): Run {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${k} = ?`);
      vals.push(k === 'metrics' ? (v === null ? null : JSON.stringify(v)) : v);
    }
    if (sets.length) this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    const run = this.get(id);
    if (!run) throw new Error(`run ${id} not found`);
    if (patch.status !== undefined) this.emitStatus(run);
    return run;
  }

  emitStatus(run: Run): void {
    this.bus.emit(
      'run.status',
      {
        run_id: run.id,
        thread_id: run.thread_id,
        trigger: run.trigger,
        status: run.status,
        error: run.error,
        slot: run.slot,
      },
      keep(run.thread_id),
    );
  }

  // --- steps ----------------------------------------------------------------------------

  insertStep(runId: string, step: number, manifest: AgentStepManifest): void {
    this.db
      .prepare(
        `INSERT INTO run_steps(run_id, step, manifest, completion_node_id) VALUES (?, ?, ?, NULL)
         ON CONFLICT(run_id, step) DO UPDATE SET manifest = excluded.manifest`,
      )
      .run(runId, step, JSON.stringify(manifest));
  }

  setStepCompletion(runId: string, step: number, nodeId: number): void {
    this.db
      .prepare('UPDATE run_steps SET completion_node_id = ? WHERE run_id = ? AND step = ?')
      .run(nodeId, runId, step);
  }

  step(runId: string, step: number): { manifest: AgentStepManifest; completion_node_id: number | null } | undefined {
    const r = this.db
      .prepare<{ manifest: string; completion_node_id: number | null }>(
        'SELECT manifest, completion_node_id FROM run_steps WHERE run_id = ? AND step = ?',
      )
      .get(runId, step);
    if (!r) return undefined;
    return {
      manifest: parseJson<AgentStepManifest>(r.manifest, {} as AgentStepManifest),
      completion_node_id: r.completion_node_id,
    };
  }

  /** Number of steps recorded for a run (the next step index). */
  stepCount(runId: string): number {
    const r = this.db.prepare<{ m: number | null }>('SELECT MAX(step) AS m FROM run_steps WHERE run_id = ?').get(runId);
    return r?.m === null || r?.m === undefined ? 0 : r.m + 1;
  }

  // --- retries ---------------------------------------------------------------------------

  linkRetry(runId: string, retryOf: string): void {
    this.db
      .prepare('INSERT INTO run_retries(run_id, retry_of, created_at) VALUES (?, ?, ?)')
      .run(runId, retryOf, this.clock.now());
  }

  retryOf(runId: string): string | undefined {
    return this.db.prepare<{ retry_of: string }>('SELECT retry_of FROM run_retries WHERE run_id = ?').get(runId)
      ?.retry_of;
  }

  retriedBy(runId: string): string | undefined {
    return this.db.prepare<{ run_id: string }>('SELECT run_id FROM run_retries WHERE retry_of = ?').get(runId)?.run_id;
  }

  // --- content-addressed prompt pieces ----------------------------------------------------

  /** Store a prompt fragment in `prompt_versions`; returns its sha256. */
  savePrompt(body: string): string {
    const hash = sha256(body);
    this.db
      .prepare('INSERT OR IGNORE INTO prompt_versions(hash, body, created_at) VALUES (?, ?, ?)')
      .run(hash, body, this.clock.now());
    return hash;
  }

  prompt(hash: string): string | undefined {
    return this.db.prepare<{ body: string }>('SELECT body FROM prompt_versions WHERE hash = ?').get(hash)?.body;
  }

  /** Store the exact `tools` array sent to the engine; returns its hash (RunStepManifest.toolset_hash). */
  saveToolset(tools: ToolSpec[]): string {
    const body = canonicalJson(tools);
    const hash = sha256(body);
    this.db
      .prepare('INSERT OR IGNORE INTO toolsets(hash, body, created_at) VALUES (?, ?, ?)')
      .run(hash, body, this.clock.now());
    return hash;
  }

  toolset(hash: string): ToolSpec[] | undefined {
    const r = this.db.prepare<{ body: string }>('SELECT body FROM toolsets WHERE hash = ?').get(hash);
    return r ? parseJson<ToolSpec[]>(r.body, []) : undefined;
  }
}
