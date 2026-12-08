import type {
  Adapter,
  AdapterMetrics,
  AdapterStatus,
  Dream,
  DreamDuration,
  DreamRunStatus,
  GateDecision,
  Lesson,
  LessonCategory,
  LessonLint,
  LessonSplit,
  Palette,
  SqlDb,
} from '@opentruffle/shared';
import { parseJson } from './util.js';

// ---------------------------------------------------------------------------
// Rows of `dreams`, `lessons`, `adapters` (0001) plus the 0600 columns
// ---------------------------------------------------------------------------

interface DreamRow {
  id: string;
  night: string;
  status: DreamRunStatus;
  adapter_id: string | null;
  summary: string | null;
  lessons_count: number;
  scored_tokens: number | null;
  duration_setting: DreamDuration | null;
  palette: string | null;
  evals: string | null;
  log_path: string | null;
  started_at: number | null;
  ended_at: number | null;
  error: string | null;
  consolidation: number;
  created_at: number | null;
}

interface LessonRow {
  id: string;
  dream_id: string | null;
  moment_node_id: number;
  moment_run_id: string | null;
  moment_step: number | null;
  insight_change_id: string | null;
  category: LessonCategory;
  text: string;
  applies_to: string;
  split: LessonSplit;
  lint: string | null;
  rejected: number;
  created_at: number;
  source: LessonSource;
  source_ref: string | null;
  moment_at: number | null;
  trained_in: string | null;
  rejected_at: number | null;
}

interface AdapterRow {
  id: string;
  dream_id: string | null;
  parent_id: string | null;
  base_model: string;
  rank: number;
  path: string;
  status: AdapterStatus;
  metrics: string | null;
  created_at: number;
  promoted_at: number | null;
  palette: string | null;
}

export type LessonSource =
  | 'insight_change'
  | 'tool_error'
  | 'approval_rejected'
  | 'draft_edit'
  | 'correction'
  | 'disputed_claim';

/** A lesson with the orchestrator-only columns. */
export interface LessonRecord extends Lesson {
  source: LessonSource;
  source_ref: string | null;
  moment_at: number;
  trained_in: string | null;
}

export interface DreamRecord extends Dream {
  error: string | null;
  consolidation: boolean;
}

/** Statuses of a night that is still running (or paused for review). */
export const IN_FLIGHT: readonly DreamRunStatus[] = ['generating', 'training', 'evaluating'];
export const TERMINAL: readonly DreamRunStatus[] = ['promoted', 'rejected', 'skipped', 'aborted', 'failed'];

const toDream = (r: DreamRow): DreamRecord => ({
  id: r.id,
  night: r.night,
  status: r.status,
  adapter_id: r.adapter_id,
  summary: r.summary,
  lessons_count: r.lessons_count,
  scored_tokens: r.scored_tokens,
  duration_setting: r.duration_setting,
  palette: parseJson<Palette | null>(r.palette, null),
  evals: parseJson<GateDecision | null>(r.evals, null),
  log_path: r.log_path,
  started_at: r.started_at,
  ended_at: r.ended_at,
  error: r.error,
  consolidation: r.consolidation === 1,
});

const toLesson = (r: LessonRow): LessonRecord => ({
  id: r.id,
  dream_id: r.dream_id,
  moment_node_id: r.moment_node_id,
  moment_run_id: r.moment_run_id,
  moment_step: r.moment_step,
  insight_change_id: r.insight_change_id,
  category: r.category,
  text: r.text,
  applies_to: parseJson<number[]>(r.applies_to, []),
  split: r.split,
  lint: parseJson<LessonLint | null>(r.lint, null),
  rejected: r.rejected === 1,
  created_at: r.created_at,
  source: r.source,
  source_ref: r.source_ref,
  moment_at: r.moment_at ?? r.created_at,
  trained_in: r.trained_in,
});

const toAdapter = (r: AdapterRow): Adapter => {
  const palette = parseJson<Palette | null>(r.palette, null);
  return {
    id: r.id,
    dream_id: r.dream_id,
    parent_id: r.parent_id,
    base_model: r.base_model,
    rank: r.rank,
    path: r.path,
    status: r.status,
    metrics: parseJson<AdapterMetrics | null>(r.metrics, null),
    created_at: r.created_at,
    promoted_at: r.promoted_at,
    ...(palette ? { palette } : {}),
  };
};

/** Public API shape of a lesson (drops the orchestrator-only columns). */
export function publicLesson(l: LessonRecord): Lesson {
  return {
    id: l.id,
    dream_id: l.dream_id,
    moment_node_id: l.moment_node_id,
    moment_run_id: l.moment_run_id,
    moment_step: l.moment_step,
    insight_change_id: l.insight_change_id,
    category: l.category,
    text: l.text,
    applies_to: l.applies_to,
    split: l.split,
    lint: l.lint,
    rejected: l.rejected,
    created_at: l.created_at,
  };
}

export function publicDream(d: DreamRecord): Dream {
  const { error: _e, consolidation: _c, ...rest } = d;
  return rest;
}

export interface NewLesson {
  id: string;
  dream_id: string | null;
  moment_node_id: number;
  moment_run_id: string | null;
  moment_step: number | null;
  moment_at: number;
  insight_change_id: string | null;
  category: LessonCategory;
  text: string;
  applies_to: number[];
  split: LessonSplit;
  lint: LessonLint | null;
  source: LessonSource;
  source_ref: string | null;
  created_at: number;
}

export interface NewAdapter {
  id: string;
  dream_id: string | null;
  parent_id: string | null;
  base_model: string;
  rank: number;
  path: string;
  status: AdapterStatus;
  metrics?: AdapterMetrics | null;
  palette?: Palette | null;
  created_at: number;
}

export type DreamPatch = Partial<{
  status: DreamRunStatus;
  adapter_id: string | null;
  summary: string | null;
  lessons_count: number;
  scored_tokens: number | null;
  duration_setting: DreamDuration | null;
  palette: Palette | null;
  evals: GateDecision | null;
  log_path: string | null;
  started_at: number | null;
  ended_at: number | null;
  error: string | null;
  consolidation: boolean;
}>;

const JSON_DREAM_COLS = new Set(['palette', 'evals']);

export interface Store {
  // dreams
  dream(id: string): DreamRecord | undefined;
  dreamByNight(night: string): DreamRecord | undefined;
  dreams(limit?: number): DreamRecord[];
  insertDream(d: {
    id: string;
    night: string;
    status: DreamRunStatus;
    duration: DreamDuration;
    at: number;
  }): DreamRecord;
  updateDream(id: string, patch: DreamPatch): DreamRecord;
  /** Rows in a non-terminal state other than `scheduled` (generating, awaiting_review, training, evaluating). */
  openDreams(): DreamRecord[];
  /** Nights that reached training (promoted or rejected), newest first. */
  trainedDreams(limit: number): DreamRecord[];
  // lessons
  lesson(id: string): LessonRecord | undefined;
  insertLesson(l: NewLesson): LessonRecord;
  /** Lessons a night generated or trained on. */
  lessonsOfDream(dreamId: string): LessonRecord[];
  /** Lessons a training night exported (consolidation nights include lessons earlier nights consumed). */
  trainedLessons(dreamId: string): LessonRecord[];
  /**
   * Pending lessons: lint ok, not yet consumed by a training night. `includeRejected` also returns
   * lessons the user rejected (the review list shows them with a restore toggle).
   */
  pendingLessons(o?: { includeRejected?: boolean; excludeDreamId?: string; limit?: number }): LessonRecord[];
  countPending(): number;
  setRejected(id: string, rejected: boolean, at: number): LessonRecord | undefined;
  /**
   * Record that a night trains on these lessons. Only lessons still pending are consumed
   * (`trained_in`); lessons an earlier night consumed (consolidation) keep their night.
   */
  assignTrained(ids: string[], dreamId: string): void;
  /**
   * Undo assignTrained for a night that did not finish training: the lessons it consumed become
   * pending again, lessons consumed by earlier nights are left alone. Returns the lessons freed.
   */
  releaseTrained(dreamId: string): number;
  /**
   * Every lint-ok, not user-rejected lesson, newest first (monthly consolidation pool). Lessons of
   * nights still awaiting the user's review are left out.
   */
  consolidationLessons(limit: number): LessonRecord[];
  /** Node ids that already have a lesson (any status) among `nodeIds`. */
  momentsWithLessons(nodeIds: number[]): Set<number>;
  // adapters
  adapter(id: string): Adapter | undefined;
  adapters(): Adapter[];
  adapterByStatus(status: 'active' | 'previous'): Adapter | undefined;
  insertAdapter(a: NewAdapter): Adapter;
  updateAdapter(
    id: string,
    patch: Partial<{
      status: AdapterStatus;
      metrics: AdapterMetrics | null;
      palette: Palette | null;
      promoted_at: number | null;
    }>,
  ): Adapter;
  // state
  getState<T>(key: string, fallback: T): T;
  setState(key: string, value: unknown, at: number): void;
}

export function createStore(db: SqlDb): Store {
  const dreamStmt = db.prepare<DreamRow>('SELECT * FROM dreams WHERE id = ?');
  const lessonStmt = db.prepare<LessonRow>('SELECT * FROM lessons WHERE id = ?');
  const adapterStmt = db.prepare<AdapterRow>('SELECT * FROM adapters WHERE id = ?');

  const store: Store = {
    dream(id) {
      const r = dreamStmt.get(id);
      return r ? toDream(r) : undefined;
    },
    dreamByNight(night) {
      const r = db.prepare<DreamRow>('SELECT * FROM dreams WHERE night = ?').get(night);
      return r ? toDream(r) : undefined;
    },
    dreams(limit = 120) {
      return db.prepare<DreamRow>('SELECT * FROM dreams ORDER BY night DESC LIMIT ?').all(limit).map(toDream);
    },
    insertDream(d) {
      db.prepare(
        `INSERT INTO dreams(id, night, status, duration_setting, lessons_count, started_at, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      ).run(d.id, d.night, d.status, d.duration, d.at, d.at);
      return store.dream(d.id) as DreamRecord;
    },
    updateDream(id, patch) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue;
        sets.push(`${k} = ?`);
        if (k === 'consolidation') vals.push(v ? 1 : 0);
        else if (JSON_DREAM_COLS.has(k)) vals.push(v === null ? null : JSON.stringify(v));
        else vals.push(v);
      }
      if (sets.length) db.prepare(`UPDATE dreams SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
      const d = store.dream(id);
      if (!d) throw new Error(`dream ${id} not found`);
      return d;
    },
    openDreams() {
      return db
        .prepare<DreamRow>(
          `SELECT * FROM dreams WHERE status IN ('generating','awaiting_review','training','evaluating') ORDER BY night`,
        )
        .all()
        .map(toDream);
    },
    trainedDreams(limit) {
      return db
        .prepare<DreamRow>(`SELECT * FROM dreams WHERE status IN ('promoted','rejected') ORDER BY night DESC LIMIT ?`)
        .all(limit)
        .map(toDream);
    },

    lesson(id) {
      const r = lessonStmt.get(id);
      return r ? toLesson(r) : undefined;
    },
    insertLesson(l) {
      db.prepare(
        `INSERT INTO lessons(id, dream_id, moment_node_id, moment_run_id, moment_step, insight_change_id, category,
           text, applies_to, split, lint, rejected, created_at, source, source_ref, moment_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      ).run(
        l.id,
        l.dream_id,
        l.moment_node_id,
        l.moment_run_id,
        l.moment_step,
        l.insight_change_id,
        l.category,
        l.text,
        JSON.stringify(l.applies_to),
        l.split,
        l.lint ? JSON.stringify(l.lint) : null,
        l.created_at,
        l.source,
        l.source_ref,
        l.moment_at,
      );
      return store.lesson(l.id) as LessonRecord;
    },
    lessonsOfDream(dreamId) {
      return db
        .prepare<LessonRow>(
          `SELECT * FROM lessons WHERE dream_id = ? OR trained_in = ?
             OR id IN (SELECT lesson_id FROM dream_lessons WHERE dream_id = ?)
           ORDER BY created_at, id`,
        )
        .all(dreamId, dreamId, dreamId)
        .map(toLesson);
    },
    trainedLessons(dreamId) {
      return db
        .prepare<LessonRow>(
          `SELECT * FROM lessons WHERE trained_in = ?
             OR id IN (SELECT lesson_id FROM dream_lessons WHERE dream_id = ?)
           ORDER BY created_at, id`,
        )
        .all(dreamId, dreamId)
        .map(toLesson);
    },
    pendingLessons(o = {}) {
      const where = [
        'trained_in IS NULL',
        `(lint IS NULL OR json_extract(lint, '$.ok') = 1)`,
        ...(o.includeRejected ? [] : ['rejected = 0']),
        ...(o.excludeDreamId ? ['(dream_id IS NULL OR dream_id != ?)'] : []),
      ];
      const params: unknown[] = o.excludeDreamId ? [o.excludeDreamId] : [];
      return db
        .prepare<LessonRow>(
          `SELECT * FROM lessons WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(...params, o.limit ?? 100_000)
        .map(toLesson);
    },
    countPending() {
      return (
        db
          .prepare<{ n: number }>(
            `SELECT COUNT(*) AS n FROM lessons WHERE trained_in IS NULL AND rejected = 0
               AND (lint IS NULL OR json_extract(lint, '$.ok') = 1)`,
          )
          .get()?.n ?? 0
      );
    },
    setRejected(id, rejected, at) {
      db.prepare('UPDATE lessons SET rejected = ?, rejected_at = ? WHERE id = ?').run(
        rejected ? 1 : 0,
        rejected ? at : null,
        id,
      );
      return store.lesson(id);
    },
    assignTrained(ids, dreamId) {
      const consume = db.prepare('UPDATE lessons SET trained_in = ? WHERE id = ? AND trained_in IS NULL');
      const member = db.prepare('INSERT OR IGNORE INTO dream_lessons(dream_id, lesson_id) VALUES (?, ?)');
      db.transaction(() => {
        for (const id of ids) {
          consume.run(dreamId, id);
          member.run(dreamId, id);
        }
      })();
    },
    releaseTrained(dreamId) {
      return db.transaction(() => {
        db.prepare('DELETE FROM dream_lessons WHERE dream_id = ?').run(dreamId);
        return db.prepare('UPDATE lessons SET trained_in = NULL WHERE trained_in = ?').run(dreamId).changes;
      })();
    },
    consolidationLessons(limit) {
      return db
        .prepare<LessonRow>(
          `SELECT * FROM lessons WHERE rejected = 0 AND (lint IS NULL OR json_extract(lint, '$.ok') = 1)
             AND (dream_id IS NULL OR dream_id NOT IN (SELECT id FROM dreams WHERE status = 'awaiting_review'))
           ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(limit)
        .map(toLesson);
    },
    momentsWithLessons(nodeIds) {
      const out = new Set<number>();
      if (!nodeIds.length) return out;
      const stmt = db.prepare<{ moment_node_id: number }>(
        'SELECT DISTINCT moment_node_id FROM lessons WHERE moment_node_id IN (SELECT value FROM json_each(?))',
      );
      for (const r of stmt.all(JSON.stringify(nodeIds))) out.add(r.moment_node_id);
      return out;
    },

    adapter(id) {
      const r = adapterStmt.get(id);
      return r ? toAdapter(r) : undefined;
    },
    adapters() {
      return db.prepare<AdapterRow>('SELECT * FROM adapters ORDER BY created_at DESC, id DESC').all().map(toAdapter);
    },
    adapterByStatus(status) {
      const r = db
        .prepare<AdapterRow>(
          'SELECT * FROM adapters WHERE status = ? ORDER BY promoted_at DESC, created_at DESC LIMIT 1',
        )
        .get(status);
      return r ? toAdapter(r) : undefined;
    },
    insertAdapter(a) {
      db.prepare(
        `INSERT INTO adapters(id, dream_id, parent_id, base_model, rank, path, status, metrics, created_at, palette)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        a.id,
        a.dream_id,
        a.parent_id,
        a.base_model,
        a.rank,
        a.path,
        a.status,
        a.metrics ? JSON.stringify(a.metrics) : null,
        a.created_at,
        a.palette ? JSON.stringify(a.palette) : null,
      );
      return store.adapter(a.id) as Adapter;
    },
    updateAdapter(id, patch) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue;
        sets.push(`${k} = ?`);
        vals.push((k === 'metrics' || k === 'palette') && v !== null ? JSON.stringify(v) : v);
      }
      if (sets.length) db.prepare(`UPDATE adapters SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
      const a = store.adapter(id);
      if (!a) throw new Error(`adapter ${id} not found`);
      return a;
    },

    getState(key, fallback) {
      const r = db.prepare<{ value: string }>('SELECT value FROM dream_state WHERE key = ?').get(key);
      return r ? parseJson(r.value, fallback) : fallback;
    },
    setState(key, value, at) {
      db.prepare(
        `INSERT INTO dream_state(key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(key, JSON.stringify(value), at);
    },
  };
  return store;
}
