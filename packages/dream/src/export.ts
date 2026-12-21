import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type ChatMessage,
  DatasetRecord,
  type DatasetRecordInput,
  type Insight,
  type InsightChange,
  type ReconstructedPrompt,
  SLOTS,
} from '@opentruffle/shared';
import type { DreamContext } from './context.js';
import { splitForDay } from './datagen.js';
import { localDate } from './idle.js';
import { createMoments, type MomentRef, type Moments } from './moments.js';
import type { LessonRecord } from './store.js';
import { completionTokens, errorMessage, hash32, messageText, mulberry32, parseJson, shuffled } from './util.js';

/**
 * Dataset export (§4.7.2 step 7): for each (moment, lesson) pair rebuild the exact prompt from
 * `run_steps.manifest` (AgentApi.reconstructPrompt) twice — the student sees the insights as of the
 * moment, the teacher the insights after the change plus a `<lesson>` block — and record the
 * completion the model actually produced. Held-out lessons add personalization items (gold vs the
 * model's original; the user's real messages vs a generic rewrite) and recent unchanged moments
 * are exported as `user_unchanged` anchors.
 */

export interface LessonExport {
  records: DatasetRecordInput[];
  /** Completion tokens of the train lesson records (what the trainer scores, before the edge mask). */
  scoredTokens: number;
  trainLessons: number;
  heldoutLessons: number;
  /** Lessons that produced at least one record. */
  exported: LessonRecord[];
}

export interface ExtrasExport {
  anchors: DatasetRecordInput[];
  personalization: DatasetRecordInput[];
  /** Personalization metrics the trainer can compute from these items (the gate expects them). */
  personalizationMetrics: string[];
  /** Items behind each personalization metric (the gate judges a metric only from MIN_JUDGE_ITEMS). */
  personalizationItems: Record<string, number>;
}

const isEmptyCompletion = (p: ReconstructedPrompt) =>
  !p.completion.content && !p.completion.tool_calls?.length && !p.completion.reasoning_content;

/**
 * Replace inline base64 `data:` image payloads with a minimal valid data URI (`data:,`).
 * The Dream trainer is text-only and renders every `image_url` part as `[image]`, so keeping
 * multi-megabyte base64 blobs in hundreds of prompt copies wastes gigabytes of RAM and disk.
 */
function stripImagePayloads(messages: readonly ChatMessage[]): ChatMessage[] {
  let changed = false;
  const out = messages.map((m) => {
    if (m.role !== 'user' || !Array.isArray(m.content)) return m;
    let partChanged = false;
    const content = m.content.map((p) => {
      if (p.type === 'image_url' && p.image_url.url.startsWith('data:') && p.image_url.url !== 'data:,') {
        partChanged = true;
        return { ...p, image_url: { ...p.image_url, url: 'data:,' } };
      }
      return p;
    });
    if (!partChanged) return m;
    changed = true;
    return { ...m, content };
  });
  return changed ? out : (messages as ChatMessage[]);
}

/** The insight changes the pool's lessons point at, fetched by explicit IDs once per export. */
type ChangeLookup = (id: string | null) => InsightChange | undefined;

interface InsightChangeRow {
  id: string;
  insight_id: string;
  op: InsightChange['op'];
  before_text: string | null;
  after_text: string | null;
  cause_kind: InsightChange['cause_kind'];
  cause_node_ids: string;
  created_at: number;
  dreamed_in: string | null;
}

function changeLookup(ctx: DreamContext, pool: readonly LessonRecord[]): ChangeLookup {
  const ids = [...new Set(pool.map((l) => l.insight_change_id).filter((id): id is string => id !== null))];
  const byId = new Map<string, InsightChange>();
  if (ids.length) {
    // Query insight_changes directly by explicit IDs (avoids scanning up to 100k rows from a coarse `since`).
    try {
      for (let i = 0; i < ids.length; i += 400) {
        const part = ids.slice(i, i + 400);
        const placeholders = part.map(() => '?').join(',');
        const rows = ctx.db
          .prepare<InsightChangeRow>(
            `SELECT id, insight_id, op, before_text, after_text, cause_kind, cause_node_ids, created_at, dreamed_in
             FROM insight_changes WHERE id IN (${placeholders})`,
          )
          .all(...part);
        for (const r of rows) {
          byId.set(r.id, {
            id: r.id,
            insight_id: r.insight_id,
            op: r.op,
            before_text: r.before_text,
            after_text: r.after_text,
            cause_kind: r.cause_kind,
            cause_node_ids: parseJson<number[]>(r.cause_node_ids, []),
            created_at: r.created_at,
            dreamed_in: r.dreamed_in,
          });
        }
      }
    } catch {
      // Table unavailable; fall back to MemoryApi below.
    }
    // Fall back to MemoryApi for any IDs not in SQLite (e.g. in-memory test fakes).
    const missing = new Set(ids.filter((id) => !byId.has(id)));
    if (missing.size) {
      for (const c of ctx.memory.insightChanges({ since: 0, limit: 100_000 })) {
        if (missing.has(c.id)) byId.set(c.id, c);
      }
    }
  }
  return (id) => (id ? byId.get(id) : undefined);
}

interface StepManifestMeta {
  insightsAsof: number | null;
  insightIds: string[] | null;
}

function readStepManifestMeta(ctx: DreamContext, runId: string, step: number): StepManifestMeta {
  const row = ctx.db
    .prepare<{ manifest: string }>('SELECT manifest FROM run_steps WHERE run_id = ? AND step = ?')
    .get(runId, step);
  if (!row?.manifest) return { insightsAsof: null, insightIds: null };
  const m = parseJson<{ insights_asof?: unknown; insight_ids?: unknown }>(row.manifest, {});
  const insightsAsof = typeof m.insights_asof === 'number' && Number.isFinite(m.insights_asof) ? m.insights_asof : null;
  const insightIds =
    Array.isArray(m.insight_ids) && m.insight_ids.every((x) => typeof x === 'string')
      ? (m.insight_ids as string[])
      : null;
  return { insightsAsof, insightIds };
}

/**
 * Apply only the lesson's own `insight_change` onto the student's exact historical insight set.
 * Unrelated insights created later never leak into `teacher_prompt`.
 */
function applyInsightChange(base: readonly Insight[], change: InsightChange | undefined): Insight[] {
  if (!change) return [...base];
  if (change.op === 'retire') {
    return base.filter((i) => i.id !== change.insight_id);
  }
  const text = change.after_text ?? '';
  if (!text) return [...base];
  const idx = base.findIndex((i) => i.id === change.insight_id);
  if (idx >= 0) {
    const next = [...base];
    const existing = base[idx] as Insight;
    next[idx] = { ...existing, text, updated_at: change.created_at };
    return next;
  }
  return [
    ...base,
    {
      id: change.insight_id,
      text,
      scope: 'global',
      scope_ref: null,
      created_at: change.created_at,
      updated_at: change.created_at,
      retired_at: null,
    },
  ];
}

async function pair(
  ctx: DreamContext,
  ref: MomentRef,
  lesson: LessonRecord,
  insightsCache: Map<number, Insight[]>,
  changes: ChangeLookup,
): Promise<{ student: ReconstructedPrompt; teacher: ReconstructedPrompt } | null> {
  const asOf = (ts: number) => {
    let v = insightsCache.get(ts);
    if (!v) {
      v = ctx.memory.insightsAsOf(ts);
      insightsCache.set(ts, v);
    }
    return v;
  };
  try {
    // Reconstruct student_prompt using run_steps.manifest.insights_asof (no override to completion time).
    const student = await ctx.agent.reconstructPrompt(ref.runId, ref.step);
    if (isEmptyCompletion(student)) return null;
    const meta = readStepManifestMeta(ctx, ref.runId, ref.step);
    const baseAll = asOf(meta.insightsAsof ?? ref.at);
    const studentInsights = meta.insightIds
      ? (() => {
          const byId = new Map(baseAll.map((i) => [i.id, i]));
          return meta.insightIds.map((id) => byId.get(id)).filter((i): i is Insight => i !== undefined);
        })()
      : baseAll;
    const teacherInsights = applyInsightChange(studentInsights, changes(lesson.insight_change_id));
    const teacher = await ctx.agent.reconstructPrompt(ref.runId, ref.step, {
      insights: teacherInsights,
      lesson: lesson.text,
    });
    return { student, teacher };
  } catch (e) {
    ctx.log.warn('dream: export could not rebuild a moment; skipped', {
      lesson: lesson.id,
      node: ref.nodeId,
      err: errorMessage(e),
    });
    return null;
  }
}

/** Lesson records for every (moment, lesson) pair of the pool. */
export async function exportLessons(
  ctx: DreamContext,
  pool: readonly LessonRecord[],
  o: { signal?: AbortSignal; progress?: (pct: number) => void } = {},
): Promise<LessonExport> {
  const mom = createMoments(ctx.db);
  const cache = new Map<number, Insight[]>();
  const changes = changeLookup(ctx, pool);
  const tz = ctx.settings.get('timezone') || 'UTC';
  const records: DatasetRecordInput[] = [];
  const exported: LessonRecord[] = [];
  let scored = 0;
  let train = 0;
  let heldout = 0;
  for (const [i, l] of pool.entries()) {
    if (o.signal?.aborted) throw o.signal.reason;
    o.progress?.(Math.round((100 * i) / Math.max(1, pool.length)));
    const main =
      l.moment_run_id !== null && l.moment_step !== null
        ? ({
            nodeId: l.moment_node_id,
            runId: l.moment_run_id,
            step: l.moment_step,
            threadId: 0,
            at: l.moment_at,
          } satisfies MomentRef)
        : mom.byCompletion(l.moment_node_id);
    if (!main) continue;
    // Held-out lessons are never distilled on: one record (counted by the trainer) is enough.
    const refs: MomentRef[] = [main];
    if (l.split === 'train') {
      // Only moments on train days: held-out days back the personalization evals.
      for (const id of l.applies_to) {
        const r = mom.byCompletion(id);
        if (r && splitForDay(localDate(r.at, tz)) === 'train') refs.push(r);
      }
    }
    let any = false;
    for (const ref of refs) {
      const p = await pair(ctx, ref, l, cache, changes);
      if (!p) continue;
      any = true;
      records.push({
        type: 'lesson',
        id: `lesson:${l.id}:${ref.nodeId}`,
        lesson_id: l.id,
        category: l.category,
        split: l.split,
        moment_node_id: ref.nodeId,
        student_prompt: stripImagePayloads(p.student.messages),
        teacher_prompt: stripImagePayloads(p.teacher.messages),
        completion: p.student.completion,
        tools: p.student.tools,
        chat_template_kwargs: p.student.chatTemplateKwargs,
      });
      if (l.split === 'train') scored += completionTokens(p.student.completion);
    }
    if (any) {
      exported.push(l);
      if (l.split === 'train') train++;
      else heldout++;
    }
  }
  return { records, scoredTokens: scored, trainLessons: train, heldoutLessons: heldout, exported };
}

/** Attached context blocks `ContextBuilder.userContent` appends after the user's own text part. */
const ATTACHED_CONTEXT_RE = /^<(recall|bulletin_digest|context)(?:\s[^>]*)?>[\s\S]*<\/\1>$/;

/**
 * The user's own message text for a `role: 'user'` turn, ignoring attached `<recall>`,
 * `<bulletin_digest>` and `<context>` parts that `ContextBuilder.userContent` appends.
 * Returns null for non-user turns or multipart turns carrying non-context parts (e.g. images).
 */
function userTurnText(m: ChatMessage): string | null {
  if (m.role !== 'user') return null;
  if (typeof m.content === 'string') return m.content.trim();
  const [first, ...rest] = m.content;
  if (first?.type !== 'text') return null;
  if (!rest.every((p) => p.type === 'text' && ATTACHED_CONTEXT_RE.test(p.text.trim()))) return null;
  return first.text.trim();
}

/**
 * Messages before the last user turn (the context in which the user wrote it).
 * Verifies the sliced-off turn matches `expectedTarget` and does not appear verbatim in the prefix.
 */
function beforeLastUser(messages: ChatMessage[], expectedTarget: string): ChatMessage[] | null {
  const want = expectedTarget.trim();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as ChatMessage;
    if (m.role === 'user') {
      if (userTurnText(m) !== want) return null;
      const prefix = messages.slice(0, i);
      if (prefix.some((p) => p.role === 'user' && (userTurnText(p) === want || messageText(p).trim() === want))) {
        return null;
      }
      return prefix;
    }
  }
  return null;
}

async function genericRewrite(ctx: DreamContext, text: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await ctx.chat.complete(
      {
        messages: [
          { role: 'system', content: ctx.prompts.rewrite },
          { role: 'user', content: text },
        ],
        reasoning: { effort: 'off' },
        temperature: 0.2,
        max_tokens: Math.min(2048, Math.ceil(text.length / 2) + 64),
      },
      { slot: SLOTS.worker, ...(signal ? { signal } : {}) },
    );
    const out = res.text.trim();
    if (!out || out === text.trim()) return null;
    return out;
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    ctx.log.warn('dream: generic rewrite failed', { err: errorMessage(e) });
    return null;
  }
}

function goldFor(mom: Moments, l: LessonRecord, changes: ChangeLookup): { target: string } | null {
  if (l.source === 'draft_edit' && l.source_ref) {
    const edited = mom.node(Number(l.source_ref));
    return edited?.content.trim() ? { target: edited.content } : null;
  }
  if ((l.source === 'correction' || l.source === 'disputed_claim') && l.source_ref) {
    // The corrected answer: the assistant's next completion after the user's correction.
    const correction = mom.node(Number(l.source_ref));
    if (!correction || correction.id <= l.moment_node_id) return null;
    const next = mom.after(correction.thread_id, correction.id);
    const node = next ? mom.node(next.nodeId) : undefined;
    return node?.content.trim() ? { target: node.content } : null;
  }
  if (l.source === 'insight_change' && l.insight_change_id) {
    // The approved final version: the assistant's next completion after the user's feedback.
    const change = changes(l.insight_change_id);
    if (!change || !['feedback', 'correction', 'draft_edit'].includes(change.cause_kind)) return null;
    const causes = change.cause_node_ids.map((id) => mom.node(id)).filter((n) => n && n.role === 'user');
    const lastCause = causes.sort((a, b) => (b?.id ?? 0) - (a?.id ?? 0))[0];
    if (!lastCause || lastCause.id <= l.moment_node_id) return null;
    const next = mom.after(lastCause.thread_id, lastCause.id);
    const node = next ? mom.node(next.nodeId) : undefined;
    return node?.content.trim() ? { target: node.content } : null;
  }
  return null;
}

/** Anchors (user_unchanged) and personalization items for the night. */
export async function exportExtras(
  ctx: DreamContext,
  pool: readonly LessonRecord[],
  o: { night: string; until: number; lessonRecords: number; signal?: AbortSignal },
): Promise<ExtrasExport> {
  const mom = createMoments(ctx.db);
  const changes = changeLookup(ctx, pool);
  const tz = ctx.settings.get('timezone') || 'UTC';
  const t = ctx.tuning;
  const personalization: DatasetRecordInput[] = [];
  const metrics = new Set<string>();

  // gold vs original, from held-out lessons.
  let gold = 0;
  for (const l of pool) {
    if (gold >= t.maxPersonalization) break;
    if (l.split !== 'heldout' || l.moment_run_id === null || l.moment_step === null) continue;
    const g = goldFor(mom, l, changes);
    if (!g) continue;
    try {
      const p = await ctx.agent.reconstructPrompt(l.moment_run_id, l.moment_step);
      const original = p.completion.content ?? '';
      if (!original.trim() || original.trim() === g.target.trim()) continue;
      personalization.push({
        type: 'personalization',
        id: `gold:${l.id}`,
        lesson_id: l.id,
        kind: 'gold',
        target_role: 'assistant',
        prompt: stripImagePayloads(p.messages),
        target: g.target,
        contrast: original,
        tools: p.tools,
        chat_template_kwargs: p.chatTemplateKwargs,
      });
      gold++;
    } catch (e) {
      ctx.log.warn('dream: gold item skipped', { lesson: l.id, err: errorMessage(e) });
    }
  }
  if (gold > 0) {
    metrics.add('gold_ppl');
    metrics.add('preference_margin');
  }

  // authored: the user's real messages on held-out days vs a generic rewrite.
  const from = o.until - t.anchorLookbackDays * 86_400_000;
  const userMsgs = ctx.db
    .prepare<{ id: number; thread_id: number; content: string; created_at: number }>(
      `SELECT n.id, n.thread_id, n.content, n.created_at FROM nodes n JOIN threads th ON th.id = n.thread_id
       WHERE n.role = 'user' AND n.kind = 'message' AND n.source_app IS NULL
         AND n.created_at >= ? AND n.created_at < ?
         AND th.kind IN ('main','side','card') AND length(n.content) BETWEEN 20 AND 1500
       ORDER BY n.id DESC LIMIT 2000`,
    )
    .all(from, o.until)
    .filter((n) => splitForDay(localDate(n.created_at, tz)) === 'heldout');
  const userBetween = ctx.db.prepare<{ id: number }>(
    `SELECT id FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' AND id > ? AND id < ? LIMIT 1`,
  );
  let authored = 0;
  for (const u of userMsgs) {
    if (authored >= t.maxPersonalization) break;
    if (o.signal?.aborted) throw o.signal.reason;
    const answer = mom.after(u.thread_id, u.id);
    if (!answer) continue;
    // Skip u1 when a consecutive user turn u2 precedes `answer`, otherwise u1 leaks verbatim into prompt.
    if (userBetween.get(u.thread_id, u.id, answer.nodeId)) continue;
    let prompt: ChatMessage[] | null = null;
    let rp: ReconstructedPrompt | null = null;
    try {
      rp = await ctx.agent.reconstructPrompt(answer.runId, answer.step);
      prompt = beforeLastUser(rp.messages, u.content);
    } catch {
      prompt = null;
    }
    if (!prompt || !rp || prompt.length === 0) continue;
    const contrast = await genericRewrite(ctx, u.content, o.signal);
    if (!contrast) continue;
    personalization.push({
      type: 'personalization',
      id: `authored:${u.id}`,
      lesson_id: null,
      kind: 'authored',
      target_role: 'user',
      prompt: stripImagePayloads(prompt),
      target: u.content,
      contrast,
      tools: rp.tools,
      chat_template_kwargs: rp.chatTemplateKwargs,
    });
    authored++;
  }
  if (authored > 0) metrics.add('authorship_margin');

  // user_unchanged anchors: recent moments no lesson touches.
  const touched = new Set<number>();
  for (const l of pool) {
    touched.add(l.moment_node_id);
    for (const id of l.applies_to) touched.add(id);
  }
  const want = Math.min(t.maxUserAnchors, Math.max(t.minUserAnchors, Math.ceil(o.lessonRecords / 4)));
  // Held-out days stay unseen by training (they back the authored items).
  const candidates = mom
    .recent(from, o.until, want * 4)
    .filter((m) => !touched.has(m.nodeId) && splitForDay(localDate(m.at, tz)) === 'train');
  const anchors: DatasetRecordInput[] = [];
  for (const m of shuffled(candidates, mulberry32(hash32(`anchors:${o.night}`)))) {
    if (anchors.length >= want) break;
    if (o.signal?.aborted) throw o.signal.reason;
    try {
      const p = await ctx.agent.reconstructPrompt(m.runId, m.step);
      if (isEmptyCompletion(p)) continue;
      anchors.push({
        type: 'anchor',
        id: `user:${m.runId}:${m.step}`,
        source: 'user_unchanged',
        prompt: stripImagePayloads(p.messages),
        completion: p.completion,
        tools: p.tools,
        chat_template_kwargs: p.chatTemplateKwargs,
      });
    } catch {
      // not reconstructable: skip
    }
  }
  const personalizationItems: Record<string, number> = {};
  if (gold > 0) {
    personalizationItems.gold_ppl = gold;
    personalizationItems.preference_margin = gold;
  }
  if (authored > 0) personalizationItems.authorship_margin = authored;
  return { anchors, personalization, personalizationMetrics: [...metrics], personalizationItems };
}

/**
 * Write `dataset.jsonl` atomically with 0600 permissions; every line is validated against the shared contract.
 * Writes one record per syscall so large multi-hundred-MB datasets never hit V8's max string length.
 */
export function writeDataset(path: string, records: readonly DatasetRecordInput[]): number {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmp, 'w', 0o600);
  let closed = false;
  try {
    for (const r of records) {
      writeSync(fd, `${JSON.stringify(DatasetRecord.parse(r))}\n`);
    }
    closeSync(fd);
    closed = true;
    renameSync(tmp, path);
    return records.length;
  } catch (e) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore unlink error during cleanup
    }
    throw e;
  }
}

/** Plain text of the last user turn (exported for tests and the datagen prompt). */
export const lastUserMessage = (messages: ChatMessage[]): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as ChatMessage;
    if (m.role === 'user') return messageText(m);
  }
  return '';
};
