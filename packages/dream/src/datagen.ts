import {
  type ChatMessage,
  DatagenLessonOutput,
  DREAM,
  type InsightChange,
  type LessonCategory,
  type LessonSplit,
  type ReconstructedPrompt,
  SLOTS,
  THREAD_IDS,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { DreamContext } from './context.js';
import { localDate } from './idle.js';
import { createNodeTermIndex, lintLesson, type TermIndex } from './lint.js';
import { createMoments, type MomentRef, type Moments, type NodeRow } from './moments.js';
import type { DreamRecord, LessonRecord, LessonSource } from './store.js';
import { completionText, errorMessage, hash32, messageText, parseJson, renderTemplate, truncate } from './util.js';

/**
 * Data generation (§4.7.2 steps 1–6): find moments, have the core model (slot 3, reasoning off,
 * json_schema output) write one general lesson per moment, find other moments where the same
 * lesson applies, lint every lesson and split them by day hash.
 */

export interface Moment extends MomentRef {
  source: LessonSource;
  sourceRef: string | null;
  change: InsightChange | null;
  /** Why the moment was picked (shown to the datagen model). */
  why: string;
  /** What happened right after (the user's reaction), for the datagen model only. */
  after: string | null;
  prompt: ReconstructedPrompt;
}

export type DatagenProgress = (pct: number, line: string) => void;

export interface DatagenResult {
  lessons: LessonRecord[];
  moments: number;
  lintRejected: number;
  changesConsumed: number;
}

/** Cursors over the independent moment sources (dream_state keys). */
const CURSOR = {
  toolError: 'cursor.tool_error_node',
  approval: 'cursor.approval_decided_at',
  draftEdit: 'cursor.draft_edit_node',
} as const;

/** 85 % train / 15 % held out by the local day of the moment (§4.7.2 step 6). */
export function splitForDay(day: string, heldoutFraction: number = DREAM.heldoutFraction): LessonSplit {
  return hash32(`dream-split:${day}`) / 2 ** 32 < heldoutFraction ? 'heldout' : 'train';
}

const LESSONS_SCHEMA = z.toJSONSchema(DatagenLessonOutput, { io: 'input' }) as Record<string, unknown>;

interface DiscoverResult {
  moments: Moment[];
  changes: InsightChange[];
  cursors: Partial<Record<(typeof CURSOR)[keyof typeof CURSOR], number>>;
}

export async function discoverMoments(ctx: DreamContext, until: number, signal?: AbortSignal): Promise<DiscoverResult> {
  const mom = createMoments(ctx.db);
  const { db, store } = ctx;
  const picked = new Map<string, Omit<Moment, 'prompt'>>();
  const key = (ref: MomentRef, source: LessonSource, sourceRef: string | null) =>
    `${ref.nodeId}:${source}:${sourceRef}`;
  const add = (m: Omit<Moment, 'prompt'>) => {
    if (m.at >= until) return;
    const k = key(m, m.source, m.sourceRef);
    if (!picked.has(k)) picked.set(k, m);
  };

  // 1. insight changes not yet dreamed: the completion that preceded or caused each change.
  const changes = ctx.memory.insightChanges({ undreamed: true, limit: 2000 }).filter((c) => c.created_at < until);
  const done = new Set(
    db
      .prepare<{ insight_change_id: string }>(
        'SELECT DISTINCT insight_change_id FROM lessons WHERE insight_change_id IS NOT NULL',
      )
      .all()
      .map((r) => r.insight_change_id),
  );
  for (const c of changes) {
    if (done.has(c.id)) continue;
    let best: MomentRef | undefined;
    let cause: NodeRow | undefined;
    for (const id of c.cause_node_ids) {
      const n = mom.node(id);
      if (!n) continue;
      const ref = n.role === 'assistant' ? mom.ofAssistantNode(n) : mom.before(n.thread_id, n.id);
      if (ref && (!best || ref.nodeId > best.nodeId)) {
        best = ref;
        cause = n;
      }
    }
    if (!best) continue;
    const reaction = cause && cause.role !== 'assistant' ? cause.content : null;
    add({
      ...best,
      source: 'insight_change',
      sourceRef: c.id,
      change: c,
      why: describeChange(c),
      after: reaction ? truncate(reaction, 600) : null,
    });
  }

  // 2. tool errors followed by recovery.
  const teCursor = store.getState<number>(CURSOR.toolError, 0);
  const toolErrors = db
    .prepare<NodeRow>(
      `SELECT id, thread_id, run_id, role, kind, content, data, status, created_at FROM nodes
       WHERE kind = 'tool_result' AND id > ? AND created_at < ? AND run_id IS NOT NULL
         AND (status = 'error' OR json_extract(data, '$.is_error') = 1) ORDER BY id LIMIT 2000`,
    )
    .all(teCursor, until);
  let teMax = teCursor;
  for (const tr of toolErrors) {
    teMax = Math.max(teMax, tr.id);
    const data = parseJson<{ tool_call_id?: string; name?: string }>(tr.data, {});
    const call = data.tool_call_id
      ? db
          .prepare<NodeRow>(
            `SELECT id, thread_id, run_id, role, kind, content, data, status, created_at FROM nodes
             WHERE run_id = ? AND kind = 'tool_call' AND json_extract(data, '$.tool_call_id') = ? LIMIT 1`,
          )
          .get(tr.run_id, data.tool_call_id)
      : undefined;
    const ref = call ? mom.ofAssistantNode(call) : mom.before(tr.thread_id, tr.id);
    if (!ref) continue;
    const recovered = db
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM run_steps rs JOIN runs r ON r.id = rs.run_id
         WHERE rs.run_id = ? AND rs.step > ? AND rs.completion_node_id IS NOT NULL AND r.status = 'ok'`,
      )
      .get(ref.runId, ref.step);
    if (!recovered?.n) continue;
    add({
      ...ref,
      source: 'tool_error',
      sourceRef: String(tr.id),
      change: null,
      why: `The tool call ${data.name ?? 'unknown'} failed (${truncate(tr.content.replace(/\s+/g, ' '), 300)}); the assistant then recovered.`,
      after: null,
    });
  }

  // 3. approvals the user rejected.
  const apCursor = store.getState<number>(CURSOR.approval, 0);
  const rejected = db
    .prepare<{
      id: string;
      thread_id: number | null;
      node_id: number | null;
      tool: string;
      args: string;
      note: string | null;
      decided_at: number;
    }>(
      `SELECT a.id, a.thread_id, a.node_id, a.tool, a.args, ${hasColumn(ctx, 'approvals', 'note') ? 'a.note' : 'NULL AS note'}, a.decided_at
       FROM approvals a WHERE a.state = 'rejected' AND a.decided_at > ? AND a.decided_at < ? AND a.node_id IS NOT NULL
       ORDER BY a.decided_at LIMIT 1000`,
    )
    .all(apCursor, until);
  let apMax = apCursor;
  for (const a of rejected) {
    apMax = Math.max(apMax, a.decided_at);
    const n = a.node_id !== null ? mom.node(a.node_id) : undefined;
    if (!n) continue;
    const ref = mom.before(n.thread_id, n.id);
    if (!ref) continue;
    add({
      ...ref,
      source: 'approval_rejected',
      sourceRef: a.id,
      change: null,
      why: `The user rejected the action ${a.tool}(${truncate(a.args, 300)}).`,
      after: a.note ? `User's note: ${truncate(a.note, 400)}` : null,
    });
  }

  // 4. drafts the user edited before sending (voice).
  const deCursor = store.getState<number>(CURSOR.draftEdit, 0);
  const edits = db
    .prepare<NodeRow>(
      `SELECT id, thread_id, run_id, role, kind, content, data, status, created_at FROM nodes
       WHERE role = 'user' AND kind = 'message' AND id > ? AND created_at < ?
         AND json_extract(data, '$.edited_from_node_id') IS NOT NULL ORDER BY id LIMIT 1000`,
    )
    .all(deCursor, until);
  let deMax = deCursor;
  for (const e of edits) {
    deMax = Math.max(deMax, e.id);
    const from = parseJson<{ edited_from_node_id?: number }>(e.data, {}).edited_from_node_id;
    const draft = from ? mom.node(from) : undefined;
    const ref = draft ? mom.ofAssistantNode(draft) : undefined;
    if (!ref) continue;
    add({
      ...ref,
      source: 'draft_edit',
      sourceRef: String(e.id),
      change: null,
      why: 'The user edited this draft before sending it.',
      after: `The user's edited version: ${truncate(e.content, 600)}`,
    });
  }

  // Mined moments that already produced a lesson are not mined again.
  const candidates = [...picked.values()];
  const withLessons = store.momentsWithLessons(
    candidates.filter((m) => m.source !== 'insight_change').map((m) => m.nodeId),
  );
  const fresh = candidates
    .filter((m) => m.source === 'insight_change' || !withLessons.has(m.nodeId))
    .sort((a, b) => b.nodeId - a.nodeId)
    .slice(0, ctx.tuning.maxMomentsPerNight);

  const moments: Moment[] = [];
  for (const m of fresh) {
    if (signal?.aborted) throw signal.reason;
    try {
      const prompt = await ctx.agent.reconstructPrompt(m.runId, m.step);
      moments.push({ ...m, prompt });
    } catch (e) {
      ctx.log.warn('dream: moment cannot be reconstructed; skipped', { node: m.nodeId, err: errorMessage(e) });
    }
  }
  return {
    moments,
    changes,
    cursors: { [CURSOR.toolError]: teMax, [CURSOR.approval]: apMax, [CURSOR.draftEdit]: deMax },
  };
}

const columnCache = new WeakMap<object, Map<string, boolean>>();
function hasColumn(ctx: DreamContext, table: string, column: string): boolean {
  let m = columnCache.get(ctx.db);
  if (!m) {
    m = new Map();
    columnCache.set(ctx.db, m);
  }
  const k = `${table}.${column}`;
  let v = m.get(k);
  if (v === undefined) {
    v = ctx.db
      .prepare<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .some((r) => r.name === column);
    m.set(k, v);
  }
  return v;
}

function describeChange(c: InsightChange): string {
  const what =
    c.op === 'create'
      ? `A new insight about the user was written: "${truncate(c.after_text ?? '', 300)}"`
      : c.op === 'retire'
        ? `An insight was retired: "${truncate(c.before_text ?? '', 300)}"`
        : `An insight was revised from "${truncate(c.before_text ?? '', 200)}" to "${truncate(c.after_text ?? '', 300)}"`;
  return `${what} (cause: ${c.cause_kind.replace(/_/g, ' ')}).`;
}

function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as ChatMessage;
    if (m.role === 'user') return messageText(m);
  }
  return '';
}

export function renderMoment(m: Moment, tz: string): string {
  const when = new Date(m.at).toISOString().slice(0, 16).replace('T', ' ');
  const lines = [
    `[n:${m.nodeId}] (${when} UTC, local day ${localDate(m.at, tz)})`,
    `Why: ${m.why}`,
    ...(m.change ? [`Insight change id: ${m.change.id}`] : []),
    `User: ${truncate(lastUserText(m.prompt.messages).replace(/\s+/g, ' '), 800) || '(no user message)'}`,
    `Assistant: ${truncate(completionText(m.prompt.completion).replace(/\s+/g, ' '), 1200) || '(empty)'}`,
    ...(m.after ? [`Afterwards: ${m.after.replace(/\s+/g, ' ')}`] : []),
  ];
  return lines.join('\n');
}

type RawLesson = DatagenLessonOutput['lessons'][number];

async function askForLessons(ctx: DreamContext, batch: Moment[], signal?: AbortSignal): Promise<RawLesson[]> {
  const tz = ctx.settings.get('timezone') || 'UTC';
  const system = renderTemplate(ctx.prompts.datagen, {
    assistant_name: ctx.settings.get('assistant_name') || 'opentruffle',
  });
  const user = `Moments (${batch.length}):\n\n${batch.map((m) => renderMoment(m, tz)).join('\n\n---\n\n')}`;
  const res = await ctx.chat.complete(
    {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'dream_lessons', schema: LESSONS_SCHEMA, strict: true },
      },
      reasoning: { effort: 'off' },
      temperature: 0.3,
      max_tokens: 4096,
    },
    { slot: SLOTS.worker, ...(signal ? { signal } : {}) },
  );
  const raw = res.json ?? parseJson<unknown>(res.text, null);
  const parsed = DatagenLessonOutput.safeParse(raw);
  if (!parsed.success) {
    ctx.log.warn('dream: datagen output did not match the schema; batch skipped', {
      issues: parsed.error.issues.slice(0, 3).map((i) => i.message),
    });
    return [];
  }
  return parsed.data.lessons;
}

/** Other moments where the same lesson applies (§4.7.2 step 3): model picks first, then history search. */
async function findAppliesTo(
  ctx: DreamContext,
  mom: Moments,
  lesson: string,
  moment: Moment,
  proposed: number[],
  until: number,
): Promise<number[]> {
  const out: number[] = [];
  const seen = new Set<number>([moment.nodeId]);
  const push = (ref: MomentRef | undefined) => {
    if (!ref || seen.has(ref.nodeId) || ref.at >= until || out.length >= DREAM.maxAppliesTo) return;
    seen.add(ref.nodeId);
    out.push(ref.nodeId);
  };
  for (const id of proposed) push(mom.resolve(id));
  if (out.length < DREAM.maxAppliesTo) {
    try {
      const hits = await ctx.retriever.search(lesson, { types: ['node'], limit: 24, to: until, rerank: false });
      for (const h of hits) {
        const id = Number(h.owner.id);
        if (Number.isInteger(id) && id > 0) push(mom.resolve(id));
      }
    } catch (e) {
      ctx.log.warn('dream: history search for applies_to failed', { err: errorMessage(e) });
    }
  }
  return out;
}

const VALID_CATEGORIES = new Set<LessonCategory>([
  'intent',
  'preference',
  'voice',
  'tool_use',
  'recovery',
  'grounding',
]);

export async function generateLessons(
  ctx: DreamContext,
  dream: DreamRecord,
  o: { signal?: AbortSignal; progress?: DatagenProgress; until?: number } = {},
): Promise<DatagenResult> {
  const until = o.until ?? ctx.clock.now();
  const progress = o.progress ?? (() => {});
  const tz = ctx.settings.get('timezone') || 'UTC';
  progress(2, 'Looking back over the day');
  const found = await discoverMoments(ctx, until, o.signal);
  const mom = createMoments(ctx.db);
  const terms: TermIndex = createNodeTermIndex(ctx.db);
  const lessons: LessonRecord[] = [];
  let lintRejected = 0;
  const batchSize = Math.max(1, ctx.tuning.datagenBatch);
  const total = found.moments.length;
  for (let i = 0; i < total; i += batchSize) {
    if (o.signal?.aborted) throw o.signal.reason;
    const batch = found.moments.slice(i, i + batchSize);
    progress(5 + Math.round((85 * i) / Math.max(1, total)), `Thinking through ${total} moments`);
    let raw: RawLesson[];
    try {
      raw = await askForLessons(ctx, batch, o.signal);
    } catch (e) {
      if (o.signal?.aborted) throw o.signal.reason;
      ctx.log.warn('dream: datagen request failed; batch skipped', { err: errorMessage(e) });
      continue;
    }
    const used = new Set<number>();
    for (const r of raw) {
      const moment = batch.find((m) => m.nodeId === r.moment_node_id && !used.has(m.nodeId));
      if (!moment || !VALID_CATEGORIES.has(r.category)) continue;
      const text = r.text.trim();
      if (!text) continue;
      used.add(moment.nodeId);
      const lint = lintLesson(
        { text, completion: completionText(moment.prompt.completion), momentAt: moment.at },
        terms,
      );
      if (!lint.ok) lintRejected++;
      const appliesTo = lint.ok ? await findAppliesTo(ctx, mom, text, moment, r.applies_to ?? [], until) : [];
      const lesson = ctx.store.insertLesson({
        id: ctx.newId(),
        dream_id: dream.id,
        moment_node_id: moment.nodeId,
        moment_run_id: moment.runId,
        moment_step: moment.step,
        moment_at: moment.at,
        insight_change_id: moment.change?.id ?? null,
        category: r.category,
        text: text.slice(0, 600),
        applies_to: appliesTo,
        split: splitForDay(localDate(moment.at, tz)),
        lint,
        source: moment.source,
        source_ref: moment.sourceRef,
        created_at: ctx.clock.now(),
      });
      lessons.push(lesson);
    }
  }

  // The changes and mined sources were consumed: they are not offered again next night.
  const changeIds = found.changes.map((c) => c.id);
  if (changeIds.length) ctx.memory.markDreamed(changeIds, dream.id);
  for (const [k, v] of Object.entries(found.cursors)) if (v !== undefined) ctx.store.setState(k, v, ctx.clock.now());

  if (lessons.length) recordInSystemThread(ctx, dream, lessons, total);
  progress(95, `${lessons.length - lintRejected} lessons written`);
  return { lessons, moments: total, lintRejected, changesConsumed: changeIds.length };
}

/** Leave a trace of the datagen pass in the System thread (−2): one action plus a lesson_ref per lesson. */
function recordInSystemThread(ctx: DreamContext, dream: DreamRecord, lessons: LessonRecord[], moments: number): void {
  try {
    const ok = lessons.filter((l) => l.lint?.ok !== false).length;
    ctx.agent.appendNode(THREAD_IDS.system, {
      role: 'event',
      kind: 'action',
      content: `Dream ${dream.night}: ${ok} lessons from ${moments} moments (${lessons.length - ok} rejected by lint).`,
      data: { label: 'Dream data generation', status: 'ok', tool: 'dream.datagen' },
    });
    for (const l of lessons) {
      if (l.lint?.ok === false) continue;
      ctx.agent.appendNode(THREAD_IDS.system, {
        role: 'event',
        kind: 'lesson_ref',
        content: `${l.category}: ${l.text}`,
        data: { lesson_id: l.id, dream_id: dream.id },
      });
    }
  } catch (e) {
    ctx.log.warn('dream: could not record the datagen pass in the System thread', { err: errorMessage(e) });
  }
}
