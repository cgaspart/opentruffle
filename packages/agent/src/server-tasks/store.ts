import {
  type Clock,
  type JsonObject,
  SERVER_TASK_ACTIVE,
  SenderOrigin,
  type ServerTask,
  type ServerTaskFileChange,
  ServerTaskGrant,
  ServerTaskKind,
  type ServerTaskOperationKind,
  ServerTaskPlan,
  type ServerTaskRule,
  ServerTaskStatus,
  type ServerTaskStep,
  type ServerTaskStepStatus,
  ServerTaskVerification,
  type SqlDb,
} from '@opentruffle/shared';
import { AgentError, parseJson } from '../util.js';

export interface StoredServerTaskRow {
  id: string;
  parent_task_id: string | null;
  thread_id: number;
  run_id: string | null;
  card_node_id: number | null;
  kind: string;
  title: string;
  goal: string;
  source_message: string;
  source_node_id: number | null;
  sender_origin: string;
  request_spec: string;
  status: string;
  progress_label: string | null;
  bytes_done: number | null;
  bytes_total: number | null;
  plan: string | null;
  plan_revision: number;
  grant_id: string | null;
  login_url: string | null;
  login_label: string | null;
  verification: string | null;
  summary: string | null;
  recovery_actions: string;
  error: string | null;
  needs_enable: number;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  updated_at: number;
}

interface StepRow {
  id: string;
  task_id: string;
  op_id: string;
  kind: string;
  title: string;
  status: string;
  progress_text: string | null;
  bytes_done: number | null;
  bytes_total: number | null;
  intended_effect: string | null;
  result: string | null;
  error: string | null;
  started_at: number | null;
  ended_at: number | null;
}

interface GrantRow {
  id: string;
  task_id: string;
  parent_grant_id: string | null;
  owner_actor: string;
  plan_revision: number;
  policy_version: number;
  approved_ops: string;
  allowed_paths: string;
  allowed_packages: string;
  allowed_services: string;
  max_bytes: number | null;
  selected_options: string;
  auto_granted: number;
  expires_at: number;
  revoked_at: number | null;
  revoke_reason: string | null;
  created_at: number;
}

interface RuleRow {
  id: string;
  rule_key: string;
  kind: string;
  target: string;
  label: string;
  constraints: string;
  owner_actor: string;
  created_at: number;
  revoked_at: number | null;
}

interface FileChangeRow {
  id: string;
  task_id: string;
  path: string;
  action: string;
  before_sha256: string | null;
  after_sha256: string | null;
  backup_path: string | null;
  diff_preview: string | null;
  undone_at: number | null;
  created_at: number;
}

export interface StoredTaskRecord {
  task: ServerTask;
  requestSpec: JsonObject;
}

export class ServerTaskStore {
  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
  ) {}

  private toTask(r: StoredServerTaskRow): ServerTask {
    const canUndo =
      (this.db
        .prepare<{ n: number }>(
          'SELECT COUNT(*) AS n FROM server_task_file_changes WHERE task_id = ? AND undone_at IS NULL',
        )
        .get(r.id)?.n ?? 0) > 0;
    const rawOrigin = parseJson<unknown>(r.sender_origin, { kind: 'internal', actor_id: 'unknown' });
    const parsedOrigin = SenderOrigin.safeParse(rawOrigin);
    const rawPlan = r.plan ? parseJson<unknown>(r.plan, null) : null;
    const parsedPlan = rawPlan ? ServerTaskPlan.safeParse(rawPlan) : null;
    const rawVer = r.verification ? parseJson<unknown>(r.verification, null) : null;
    const parsedVer = rawVer ? ServerTaskVerification.safeParse(rawVer) : null;
    return {
      id: r.id,
      parent_task_id: r.parent_task_id,
      thread_id: r.thread_id,
      run_id: r.run_id,
      card_node_id: r.card_node_id,
      kind: ServerTaskKind.catch('project_work').parse(r.kind),
      title: r.title,
      goal: r.goal,
      source_message: r.source_message,
      source_node_id: r.source_node_id,
      sender_origin: parsedOrigin.success ? parsedOrigin.data : { kind: 'internal', actor_id: 'unknown' },
      status: ServerTaskStatus.catch('failed').parse(r.status),
      progress_label: r.progress_label,
      bytes_done: r.bytes_done,
      bytes_total: r.bytes_total,
      plan: parsedPlan?.success ? parsedPlan.data : null,
      plan_revision: r.plan_revision,
      grant_id: r.grant_id,
      login_url: r.login_url,
      login_label: r.login_label,
      verification: parsedVer?.success ? parsedVer.data : null,
      summary: r.summary,
      recovery_actions: parseJson<string[]>(r.recovery_actions, []),
      error: r.error,
      needs_enable: r.needs_enable === 1,
      can_undo: canUndo,
      created_at: r.created_at,
      started_at: r.started_at,
      ended_at: r.ended_at,
      updated_at: r.updated_at,
    };
  }

  private toStep(r: StepRow): ServerTaskStep {
    return {
      id: r.id,
      task_id: r.task_id,
      op_id: r.op_id,
      kind: r.kind as ServerTaskOperationKind,
      title: r.title,
      status: r.status as ServerTaskStepStatus,
      progress_text: r.progress_text,
      bytes_done: r.bytes_done,
      bytes_total: r.bytes_total,
      intended_effect: r.intended_effect ? parseJson<JsonObject | null>(r.intended_effect, null) : null,
      result: r.result ? parseJson<JsonObject | null>(r.result, null) : null,
      error: r.error,
      started_at: r.started_at,
      ended_at: r.ended_at,
    };
  }

  private toGrant(r: GrantRow): ServerTaskGrant {
    return ServerTaskGrant.parse({
      id: r.id,
      task_id: r.task_id,
      parent_grant_id: r.parent_grant_id,
      owner_actor: r.owner_actor,
      plan_revision: r.plan_revision,
      policy_version: r.policy_version,
      approved_ops: parseJson(r.approved_ops, []),
      allowed_paths: parseJson(r.allowed_paths, []),
      allowed_packages: parseJson(r.allowed_packages, []),
      allowed_services: parseJson(r.allowed_services, []),
      max_bytes: r.max_bytes,
      selected_options: parseJson(r.selected_options, []),
      auto_granted: r.auto_granted === 1,
      expires_at: r.expires_at,
      revoked_at: r.revoked_at,
      revoke_reason: r.revoke_reason,
      created_at: r.created_at,
    });
  }

  private toRule(r: RuleRow): ServerTaskRule {
    return {
      id: r.id,
      rule_key: r.rule_key,
      kind: r.kind as ServerTaskOperationKind,
      target: r.target,
      label: r.label,
      constraints: parseJson<JsonObject>(r.constraints, {}),
      owner_actor: r.owner_actor,
      created_at: r.created_at,
      revoked_at: r.revoked_at,
    };
  }

  private toFileChange(r: FileChangeRow): ServerTaskFileChange {
    return {
      id: r.id,
      task_id: r.task_id,
      path: r.path,
      action: r.action as ServerTaskFileChange['action'],
      before_sha256: r.before_sha256,
      after_sha256: r.after_sha256,
      backup_path: r.backup_path,
      diff_preview: r.diff_preview,
      undone_at: r.undone_at,
      created_at: r.created_at,
    };
  }

  // ---- tasks ---------------------------------------------------------------------------------

  insertTask(t: {
    id: string;
    parentTaskId: string | null;
    threadId: number;
    runId: string | null;
    cardNodeId: number | null;
    kind: ServerTask['kind'];
    title: string;
    goal: string;
    sourceMessage: string;
    sourceNodeId: number | null;
    senderOrigin: ServerTask['sender_origin'];
    requestSpec: JsonObject;
    status: ServerTask['status'];
  }): ServerTask {
    const now = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO server_tasks(
          id, parent_task_id, thread_id, run_id, card_node_id, kind, title, goal,
          source_message, source_node_id, sender_origin, request_spec, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.id,
        t.parentTaskId,
        t.threadId,
        t.runId,
        t.cardNodeId,
        t.kind,
        t.title,
        t.goal,
        t.sourceMessage,
        t.sourceNodeId,
        JSON.stringify(t.senderOrigin),
        JSON.stringify(t.requestSpec),
        t.status,
        now,
        now,
      );
    return this.requireTask(t.id);
  }

  getRecord(id: string): StoredTaskRecord | undefined {
    const r = this.db.prepare<StoredServerTaskRow>('SELECT * FROM server_tasks WHERE id = ?').get(id);
    if (!r) return undefined;
    return {
      task: this.toTask(r),
      requestSpec: parseJson<JsonObject>(r.request_spec, {}),
    };
  }

  getTask(id: string): ServerTask | undefined {
    return this.getRecord(id)?.task;
  }

  requireTask(id: string): ServerTask {
    const t = this.getTask(id);
    if (!t) throw new AgentError('not_found', `server task ${id} not found`);
    return t;
  }

  updateTask(
    id: string,
    patch: Partial<{
      card_node_id: number | null;
      title: string;
      status: ServerTask['status'];
      progress_label: string | null;
      bytes_done: number | null;
      bytes_total: number | null;
      plan: ServerTask['plan'];
      plan_revision: number;
      grant_id: string | null;
      login_url: string | null;
      login_label: string | null;
      verification: ServerTask['verification'];
      summary: string | null;
      recovery_actions: string[];
      error: string | null;
      needs_enable: boolean;
      started_at: number | null;
      ended_at: number | null;
    }>,
  ): ServerTask {
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      cols.push(`${k} = ?`);
      if (k === 'plan' || k === 'verification' || k === 'recovery_actions') {
        vals.push(v === null ? null : JSON.stringify(v));
      } else if (k === 'needs_enable') {
        vals.push(v ? 1 : 0);
      } else {
        vals.push(v);
      }
    }
    if (cols.length > 0) {
      cols.push('updated_at = ?');
      vals.push(this.clock.now(), id);
      this.db.prepare(`UPDATE server_tasks SET ${cols.join(', ')} WHERE id = ?`).run(...vals);
    }
    return this.requireTask(id);
  }

  listTasks(
    o: { status?: ServerTask['status']; threadId?: number; parentTaskId?: string | null; limit?: number } = {},
  ): ServerTask[] {
    const where: string[] = [];
    const vals: unknown[] = [];
    if (o.status !== undefined) {
      where.push('status = ?');
      vals.push(o.status);
    }
    if (o.threadId !== undefined) {
      where.push('thread_id = ?');
      vals.push(o.threadId);
    }
    if (o.parentTaskId !== undefined) {
      if (o.parentTaskId === null) where.push('parent_task_id IS NULL');
      else {
        where.push('parent_task_id = ?');
        vals.push(o.parentTaskId);
      }
    }
    const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
    const sql = `SELECT * FROM server_tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`;
    return this.db
      .prepare<StoredServerTaskRow>(sql)
      .all(...vals, limit)
      .map((r) => this.toTask(r));
  }

  listChildren(parentTaskId: string): ServerTask[] {
    return this.db
      .prepare<StoredServerTaskRow>(
        'SELECT * FROM server_tasks WHERE parent_task_id = ? ORDER BY created_at ASC, id ASC',
      )
      .all(parentTaskId)
      .map((r) => this.toTask(r));
  }

  listActiveTasks(): ServerTask[] {
    return this.db
      .prepare<StoredServerTaskRow>(
        `SELECT * FROM server_tasks WHERE status IN (${SERVER_TASK_ACTIVE.map(() => '?').join(',')}) ORDER BY created_at ASC`,
      )
      .all(...SERVER_TASK_ACTIVE)
      .map((r) => this.toTask(r));
  }

  // ---- steps ---------------------------------------------------------------------------------

  upsertStep(s: {
    id: string;
    taskId: string;
    opId: string;
    kind: ServerTaskOperationKind;
    title: string;
    status: ServerTaskStepStatus;
    progressText?: string | null;
    bytesDone?: number | null;
    bytesTotal?: number | null;
    intendedEffect?: JsonObject | null;
    result?: JsonObject | null;
    error?: string | null;
    startedAt?: number | null;
    endedAt?: number | null;
  }): ServerTaskStep {
    const now = this.clock.now();
    const existing = this.db
      .prepare<{ id: string }>('SELECT id FROM server_task_steps WHERE task_id = ? AND op_id = ?')
      .get(s.taskId, s.opId);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO server_task_steps(
            id, task_id, op_id, kind, title, status, progress_text, bytes_done, bytes_total,
            intended_effect, result, error, started_at, ended_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          s.id,
          s.taskId,
          s.opId,
          s.kind,
          s.title,
          s.status,
          s.progressText ?? null,
          s.bytesDone ?? null,
          s.bytesTotal ?? null,
          s.intendedEffect ? JSON.stringify(s.intendedEffect) : null,
          s.result ? JSON.stringify(s.result) : null,
          s.error ?? null,
          s.startedAt ?? null,
          s.endedAt ?? null,
          now,
          now,
        );
      return this.getStep(s.id)!;
    }
    this.db
      .prepare(
        `UPDATE server_task_steps
         SET title = ?, status = ?, progress_text = ?, bytes_done = ?, bytes_total = ?,
             intended_effect = COALESCE(?, intended_effect),
             result = COALESCE(?, result),
             error = ?,
             started_at = COALESCE(?, started_at),
             ended_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        s.title,
        s.status,
        s.progressText ?? null,
        s.bytesDone ?? null,
        s.bytesTotal ?? null,
        s.intendedEffect ? JSON.stringify(s.intendedEffect) : null,
        s.result ? JSON.stringify(s.result) : null,
        s.error ?? null,
        s.startedAt ?? null,
        s.endedAt ?? null,
        now,
        existing.id,
      );
    return this.getStep(existing.id)!;
  }

  getStep(id: string): ServerTaskStep | undefined {
    const r = this.db.prepare<StepRow>('SELECT * FROM server_task_steps WHERE id = ?').get(id);
    return r ? this.toStep(r) : undefined;
  }

  listSteps(taskId: string): ServerTaskStep[] {
    return this.db
      .prepare<StepRow>('SELECT * FROM server_task_steps WHERE task_id = ? ORDER BY created_at ASC, id ASC')
      .all(taskId)
      .map((r) => this.toStep(r));
  }

  // ---- grants --------------------------------------------------------------------------------

  insertGrant(g: ServerTaskGrant): ServerTaskGrant {
    this.db
      .prepare(
        `INSERT INTO server_task_grants(
          id, task_id, parent_grant_id, owner_actor, plan_revision, policy_version,
          approved_ops, allowed_paths, allowed_packages, allowed_services,
          max_bytes, selected_options, auto_granted, expires_at, revoked_at, revoke_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        g.id,
        g.task_id,
        g.parent_grant_id,
        g.owner_actor,
        g.plan_revision,
        g.policy_version,
        JSON.stringify(g.approved_ops),
        JSON.stringify(g.allowed_paths),
        JSON.stringify(g.allowed_packages),
        JSON.stringify(g.allowed_services),
        g.max_bytes,
        JSON.stringify(g.selected_options),
        g.auto_granted ? 1 : 0,
        g.expires_at,
        g.revoked_at,
        g.revoke_reason,
        g.created_at,
      );
    return this.getGrant(g.id)!;
  }

  getGrant(id: string): ServerTaskGrant | undefined {
    const r = this.db.prepare<GrantRow>('SELECT * FROM server_task_grants WHERE id = ?').get(id);
    return r ? this.toGrant(r) : undefined;
  }

  revokeGrantsForTask(taskId: string, reason: string): number {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        'UPDATE server_task_grants SET revoked_at = ?, revoke_reason = ? WHERE task_id = ? AND revoked_at IS NULL',
      )
      .run(now, reason, taskId);
    return res.changes;
  }

  revokeAllActiveGrants(reason: string): number {
    const now = this.clock.now();
    return this.db
      .prepare('UPDATE server_task_grants SET revoked_at = ?, revoke_reason = ? WHERE revoked_at IS NULL')
      .run(now, reason).changes;
  }

  // ---- remembered rules ----------------------------------------------------------------------

  listActiveRules(): ServerTaskRule[] {
    return this.db
      .prepare<RuleRow>('SELECT * FROM server_task_rules WHERE revoked_at IS NULL ORDER BY created_at DESC')
      .all()
      .map((r) => this.toRule(r));
  }

  findActiveRule(ruleKey: string): ServerTaskRule | undefined {
    const r = this.db
      .prepare<RuleRow>('SELECT * FROM server_task_rules WHERE rule_key = ? AND revoked_at IS NULL')
      .get(ruleKey);
    return r ? this.toRule(r) : undefined;
  }

  upsertRule(r: {
    id: string;
    ruleKey: string;
    kind: ServerTaskOperationKind;
    target: string;
    label: string;
    constraints?: JsonObject;
    ownerActor: string;
  }): ServerTaskRule {
    const now = this.clock.now();
    const existing = this.db.prepare<RuleRow>('SELECT * FROM server_task_rules WHERE rule_key = ?').get(r.ruleKey);
    if (existing) {
      this.db
        .prepare(
          'UPDATE server_task_rules SET kind = ?, target = ?, label = ?, constraints = ?, owner_actor = ?, revoked_at = NULL WHERE id = ?',
        )
        .run(r.kind, r.target, r.label, JSON.stringify(r.constraints ?? {}), r.ownerActor, existing.id);
      return this.toRule(this.db.prepare<RuleRow>('SELECT * FROM server_task_rules WHERE id = ?').get(existing.id)!);
    }
    this.db
      .prepare(
        `INSERT INTO server_task_rules(id, rule_key, kind, target, label, constraints, owner_actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.ruleKey, r.kind, r.target, r.label, JSON.stringify(r.constraints ?? {}), r.ownerActor, now);
    return this.toRule(this.db.prepare<RuleRow>('SELECT * FROM server_task_rules WHERE id = ?').get(r.id)!);
  }

  revokeRule(id: string): boolean {
    const res = this.db
      .prepare('UPDATE server_task_rules SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(this.clock.now(), id);
    return res.changes > 0;
  }

  // ---- file changes --------------------------------------------------------------------------

  insertFileChange(fc: ServerTaskFileChange): ServerTaskFileChange {
    this.db
      .prepare(
        `INSERT INTO server_task_file_changes(
          id, task_id, path, action, before_sha256, after_sha256, backup_path, diff_preview, undone_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fc.id,
        fc.task_id,
        fc.path,
        fc.action,
        fc.before_sha256,
        fc.after_sha256,
        fc.backup_path,
        fc.diff_preview,
        fc.undone_at,
        fc.created_at,
      );
    return fc;
  }

  listFileChanges(taskId: string): ServerTaskFileChange[] {
    return this.db
      .prepare<FileChangeRow>(
        'SELECT * FROM server_task_file_changes WHERE task_id = ? ORDER BY created_at DESC, id DESC',
      )
      .all(taskId)
      .map((r) => this.toFileChange(r));
  }

  markFileChangeUndone(id: string): void {
    this.db.prepare('UPDATE server_task_file_changes SET undone_at = ? WHERE id = ?').run(this.clock.now(), id);
  }
}
