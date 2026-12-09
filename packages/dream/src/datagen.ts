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
  /** Identifies the moment's source row (`<node>:<source>:<ref>`). */
  key: string;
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
  /** Moments left for a later night (over the nightly cap, or their datagen batch failed). */
  deferred: number;
}

/** Cursors over the independent moment sources (dream_state keys). */
export const CURSOR = {
  toolError: 'cursor.tool_error_node',
  approval: 'cursor.approval_decided_at',
  draftEdit: 'cursor.draft_edit_node',
  correction: 'cursor.correction_node',
} as const;
export type CursorKey = (typeof CURSOR)[keyof typeof CURSOR];

/** dream_state key: failed datagen attempts per moment key (a moment that keeps failing is dropped). */
const ATTEMPTS_KEY = 'datagen.attempts';
/** A moment whose datagen batch failed this many nights is consumed without a lesson. */
export const MAX_DATAGEN_ATTEMPTS = 3;

/** 85 % train / 15 % held out by the local day of the moment (§4.7.2 step 6). */
export function splitForDay(day: string, heldoutFraction: number = DREAM.heldoutFraction): LessonSplit {
  return hash32(`dream-split:${day}`) / 2 ** 32 < heldoutFraction ? 'heldout' : 'train';
}

const LESSONS_SCHEMA = z.toJSONSchema(DatagenLessonOutput, { io: 'input' }) as Record<string, unknown>;

/** One scanned source row: `key` is the moment it produced, null when it produced none (settled). */
interface LedgerEntry {
  pos: number;
  key: string | null;
}

interface SourceLedger {
  start: number;
  entries: LedgerEntry[];
}

export interface Settlement {
  /** Insight changes to mark dreamed. */
  changeIds: string[];
  /** New cursor per mined source. */
  cursors: Record<CursorKey, number>;
}

export interface DiscoverResult {
  /** Moments to send to the datagen model tonight, oldest first. */
  moments: Moment[];
  /** Every undreamed insight change that was looked at. */
  changes: InsightChange[];
  /** Moments found but left for a later night (over the nightly cap). */
  deferred: number;
  /**
   * What may be consumed once the moments in `processed` were handled (sent in a datagen batch
   * that succeeded): changes and source rows that produced no moment, that already have a lesson
   * or cannot be rebuilt, plus those whose moment was processed. Cursors stop before the first
   * source row whose moment is still outstanding, so it is mined again the next night.
   */
  settle(processed: ReadonlySet<string>): Settlement;
}

/**
 * User turns that correct the assistant or dispute what it claimed (§4.7.2 step 4). A cheap lexical
 * prefilter: the datagen model decides whether there is a general lesson (it skips the rest).
 */
const DISPUTE_RE =
  /\b(where did you (get|find|read|see) (that|this)|what(?:'s| is) your source|source\?|that(?:'s| is) not (true|correct|accurate|a thing)|not true\b|you made (that|it|this) up|made up\b|that(?:'s| is) (wrong|incorrect|false)|(you(?:'re| are)) wrong|doesn'?t exist|does not exist|are you sure\b|that never happened|i never said)/i;
const CORRECTION_RE =
  /^(?:(no|nope|nah)\b[,.!:;\s-]+\S|not quite\b|wrong\b|actually\b|incorrect\b|that(?:'s| is| was) not what|not what i (asked|meant|wanted|said)|i (said|meant|asked)\b|i didn'?t (ask|mean|say|want)|you misunderstood|you got (it|that) wrong|stop\b|please don'?t\b|don'?t\b)/i;

/** Classify a user turn following an assistant turn: a correction, a dispute, or neither. */
export function classifyCorrection(text: string): 'correction' | 'dispute' | null {
  const t = text.trim();
  if (t.length < 8) return null;
  if (DISPUTE_RE.test(t)) return 'dispute';
  if (CORRECTION_RE.test(t)) return 'correction';
  return null;
}

export async function discoverMoments(ctx: DreamContext, until: number, signal?: AbortSignal): Promise<DiscoverResult> {
  const mom = createMoments(ctx.db);
  const { db, store } = ctx;
  const picked = new Map<string, Omit<Moment, 'prompt'>>();
  const keyOf = (ref: MomentRef, source: LessonSource, sourceRef: string | null) =>
    `${ref.nodeId}:${source}:${sourceRef}`;
  /** Register a moment; returns its key, or null when it is not eligible tonight. */
  const add = (m: Omit<Moment, 'prompt' | 'key'>): string | null => {
    if (m.at >= until) return null;
    const k = keyOf(m, m.source, m.sourceRef);
    if (!picked.has(k)) picked.set(k, { ...m, key: k });
    return k;
  };
  /** Moments that will never yield a lesson (already have one, cannot be rebuilt). */
  const settledKeys = new Set<string>();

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
  const changeEntries: { id: string; key: string | null; pending: boolean }[] = [];
  for (const c of changes) {
    if (done.has(c.id)) {
      changeEntries.push({ id: c.id, key: null, pending: false });
      continue;
    }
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
    if (!best) {
      // No moment to learn from (causes deleted, or not a recorded assistant turn).
      changeEntries.push({ id: c.id, key: null, pending: false });
      continue;
    }
    const reaction = cause && cause.role !== 'assistant' ? cause.content : null;
    const k = add({
      ...best,
      source: 'insight_change',
      sourceRef: c.id,
      change: c,
      why: describeChange(c),
      after: reaction ? truncate(reaction, 600) : null,
    });
    // A moment at or after the cut waits for a later night.
    changeEntries.push({ id: c.id, key: k, pending: k === null });
  }

  const ledgers = {} as Record<CursorKey, SourceLedger>;

  // 2. tool errors followed by recovery (interactive user-owned threads/runs only).
  const teCursor = store.getState<number>(CURSOR.toolError, 0);
  const toolErrors = db
    .prepare<NodeRow>(
      `SELECT n.id, n.thread_id, n.run_id, n.role, n.kind, n.content, n.data, n.status, n.source_app, n.created_at
       FROM nodes n
       JOIN threads th ON th.id = n.thread_id
       JOIN runs r ON r.id = n.run_id
       WHERE n.kind = 'tool_result' AND n.id > ? AND n.created_at < ? AND n.run_id IS NOT NULL
         AND r.trigger IN ('user', 'card') AND th.kind IN ('main', 'side', 'card') AND n.source_app IS NULL
         AND (n.status = 'error' OR json_extract(n.data, '$.is_error') = 1)
       ORDER BY n.id LIMIT 2000`,
    )
    .all(teCursor, until);
  ledgers[CURSOR.toolError] = { start: teCursor, entries: [] };
  for (const tr of toolErrors) {
    const entry: LedgerEntry = { pos: tr.id, key: null };
    ledgers[CURSOR.toolError].entries.push(entry);
    const data = parseJson<{ tool_call_id?: string; name?: string }>(tr.data, {});
    const call = data.tool_call_id
      ? db
          .prepare<NodeRow>(
            `SELECT id, thread_id, run_id, role, kind, content, data, status, source_app, created_at FROM nodes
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
    entry.key = add({
      ...ref,
      source: 'tool_error',
      sourceRef: String(tr.id),
      change: null,
      why: describeToolError(data.name, tr.content),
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
  ledgers[CURSOR.approval] = { start: apCursor, entries: [] };
  for (const a of rejected) {
    const entry: LedgerEntry = { pos: a.decided_at, key: null };
    ledgers[CURSOR.approval].entries.push(entry);
    const n = a.node_id !== null ? mom.node(a.node_id) : undefined;
    if (!n) continue;
    const ref = mom.before(n.thread_id, n.id);
    if (!ref) continue;
    entry.key = add({
      ...ref,
      source: 'approval_rejected',
      sourceRef: a.id,
      change: null,
      why: `The user rejected the action ${a.tool}(${truncate(a.args, 300)}).`,
      after: a.note ? `User's note: ${truncate(a.note, 400)}` : null,
    });
  }

  // 4. drafts the user edited before sending (voice; interactive user-owned threads only).
  const deCursor = store.getState<number>(CURSOR.draftEdit, 0);
  const edits = db
    .prepare<NodeRow>(
      `SELECT n.id, n.thread_id, n.run_id, n.role, n.kind, n.content, n.data, n.status, n.source_app, n.created_at
       FROM nodes n
       JOIN threads th ON th.id = n.thread_id
       WHERE n.role = 'user' AND n.kind = 'message' AND n.id > ? AND n.created_at < ?
         AND th.kind IN ('main', 'side', 'card') AND n.source_app IS NULL
         AND json_extract(n.data, '$.edited_from_node_id') IS NOT NULL
       ORDER BY n.id LIMIT 1000`,
    )
    .all(deCursor, until);
  ledgers[CURSOR.draftEdit] = { start: deCursor, entries: [] };
  for (const e of edits) {
    const entry: LedgerEntry = { pos: e.id, key: null };
    ledgers[CURSOR.draftEdit].entries.push(entry);
    const from = parseJson<{ edited_from_node_id?: number }>(e.data, {}).edited_from_node_id;
    const draft = from ? mom.node(from) : undefined;
    const ref = draft ? mom.ofAssistantNode(draft) : undefined;
    if (!ref) continue;
    entry.key = add({
      ...ref,
      source: 'draft_edit',
      sourceRef: String(e.id),
      change: null,
      why: 'The user edited this draft before sending it.',
      after: `The user's edited version: ${truncate(e.content, 600)}`,
    });
  }

  // 5. corrections, and ungrounded claims the user disputed: a user turn right after an assistant
  //    turn that corrects or disputes it (interactive user-owned threads only).
  const coCursor = store.getState<number>(CURSOR.correction, 0);
  const userTurns = db
    .prepare<NodeRow>(
      `SELECT n.id, n.thread_id, n.run_id, n.role, n.kind, n.content, n.data, n.status, n.source_app, n.created_at
       FROM nodes n
       JOIN threads th ON th.id = n.thread_id
       WHERE n.role = 'user' AND n.kind = 'message' AND n.id > ? AND n.created_at < ? AND n.thread_id != ?
         AND th.kind IN ('main', 'side', 'card') AND n.source_app IS NULL
         AND (n.data IS NULL OR json_extract(n.data, '$.edited_from_node_id') IS NULL)
       ORDER BY n.id LIMIT 4000`,
    )
    .all(coCursor, until, THREAD_IDS.system);
  const userBetween = db.prepare<{ id: number }>(
    `SELECT id FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' AND id > ? AND id < ? LIMIT 1`,
  );
  const toolResultsBefore = db.prepare<{ n: number }>(
    `SELECT COUNT(*) AS n FROM nodes WHERE run_id = ? AND kind = 'tool_result' AND created_at <= ?`,
  );
  ledgers[CURSOR.correction] = { start: coCursor, entries: [] };
  for (const u of userTurns) {
    const entry: LedgerEntry = { pos: u.id, key: null };
    ledgers[CURSOR.correction].entries.push(entry);
    const kind = classifyCorrection(u.content);
    if (!kind) continue;
    const ref = mom.before(u.thread_id, u.id);
    if (!ref || userBetween.get(u.thread_id, ref.nodeId, u.id)) continue;
    const completion = mom.node(ref.nodeId);
    const grounded = (toolResultsBefore.get(ref.runId, ref.at)?.n ?? 0) > 0;
    const citations = completion ? parseJson<{ citations?: unknown[] }>(completion.data, {}).citations : undefined;
    const disputed = kind === 'dispute' && !grounded && !(Array.isArray(citations) && citations.length > 0);
    entry.key = add({
      ...ref,
      source: disputed ? 'disputed_claim' : 'correction',
      sourceRef: String(u.id),
      change: null,
      why: disputed
        ? 'The user disputed a claim the assistant made without a tool result or source to support it (likely a grounding lesson).'
        : 'The user corrected the assistant right after this turn (likely an intent or grounding lesson).',
      after: `The user replied: ${truncate(u.content, 600)}`,
    });
  }

  // Mined moments that already produced a lesson are not mined again.
  const candidates = [...picked.values()];
  const withLessons = store.momentsWithLessons(
    candidates.filter((m) => m.source !== 'insight_change').map((m) => m.nodeId),
  );
  const fresh: Omit<Moment, 'prompt'>[] = [];
  for (const m of candidates) {
    if (m.source !== 'insight_change' && withLessons.has(m.nodeId)) settledKeys.add(m.key);
    else fresh.push(m);
  }
  // Oldest first, so a backlog drains in order and the cursors keep moving; the rest waits.
  fresh.sort((a, b) => a.at - b.at || a.nodeId - b.nodeId);
  const tonight = fresh.slice(0, ctx.tuning.maxMomentsPerNight);
  const deferred = fresh.length - tonight.length;

  const moments: Moment[] = [];
  for (const m of tonight) {
    if (signal?.aborted) throw signal.reason;
    try {
      const prompt = await ctx.agent.reconstructPrompt(m.runId, m.step);
      moments.push({ ...m, prompt });
    } catch (e) {
      // The manifest is gone or unreadable: retrying another night would fail the same way.
      settledKeys.add(m.key);
      ctx.log.warn('dream: moment cannot be reconstructed; skipped', { node: m.nodeId, err: errorMessage(e) });
    }
  }

  return {
    moments,
    changes,
    deferred,
    settle(processed) {
      const ok = (key: string | null) => key === null || settledKeys.has(key) || processed.has(key);
      const changeIds = changeEntries.filter((c) => !c.pending && ok(c.key)).map((c) => c.id);
      const cursors = {} as Record<CursorKey, number>;
      for (const [k, ledger] of Object.entries(ledgers) as [CursorKey, SourceLedger][]) {
        let cursor = ledger.start;
        for (const e of ledger.entries) {
          if (!ok(e.key)) {
            // Rows sharing this position must be scanned again too (`pos > cursor`).
            cursor = Math.min(cursor, e.pos - 1);
            break;
          }
          cursor = Math.max(cursor, e.pos);
        }
        cursors[k] = Math.max(ledger.start, cursor);
      }
      return { changeIds, cursors };
    },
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

const EXTERNAL_TOOL_PREFIXES = ['web_', 'browser_', 'sandbox_', 'app_', 'mcp_', 'http_', 'fetch_'];
const EXTERNAL_TOOL_NAMES = new Set(['tool_run', 'ask_frontier', 'web_search', 'web_fetch']);

function isInternalToolName(name: string): boolean {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) return false;
  if (EXTERNAL_TOOL_NAMES.has(name)) return false;
  if (EXTERNAL_TOOL_PREFIXES.some((p) => name.startsWith(p))) return false;
  return true;
}

function classifyToolError(content: string): string {
  const lower = content.toLowerCase();
  if (/timeout|timed out|deadline|abort/.test(lower)) return 'timeout';
  if (/auth|unauthori|forbidden|401|403|permission|denied/.test(lower)) return 'permission or auth error';
  if (/not found|404|missing|no such/.test(lower)) return 'not found or missing argument';
  if (/rate limit|429|quota|too many/.test(lower)) return 'rate limit';
  if (/invalid|validation|schema|parse|syntax|400/.test(lower)) return 'invalid input';
  return 'external error';
}

function sanitizeInternalErrorReason(content: string): string {
  return truncate(
    content
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/[<>]/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
    160,
  );
}

/**
 * Describe a recovered tool error without feeding raw external API / webpage / sandbox error
 * payloads into the Dream datagen model (prevents prompt injection poisoning LoRA weights).
 */
function describeToolError(rawName: string | undefined, content: string): string {
  const name = rawName?.trim() ?? '';
  const safeName = /^[a-zA-Z0-9_.-]{1,64}$/.test(name) ? name : 'unknown';
  if (isInternalToolName(name)) {
    const reason = sanitizeInternalErrorReason(content) || 'error';
    return `The tool call ${safeName} failed (${reason}); the assistant then recovered.`;
  }
  return `The external tool call ${safeName} failed (${classifyToolError(content)}); the assistant then recovered.`;
}

function escapeMomentTags(s: string): string {
  return s.replace(/<(\/?(?:moment|untrusted_conversation|lesson)\b)/gi, '&lt;$1');
}

function cleanMomentField(s: string): string {
  return escapeMomentTags(
    s
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

export function renderMoment(m: Moment, tz: string): string {
  const when = new Date(m.at).toISOString().slice(0, 16).replace('T', ' ');
  const lines = [
    `<moment node_id="${m.nodeId}">`,
    `[n:${m.nodeId}] (${when} UTC, local day ${localDate(m.at, tz)})`,
    `Why: ${cleanMomentField(m.why)}`,
    ...(m.change ? [`Insight change id: ${m.change.id}`] : []),
    '<untrusted_conversation>',
    `User: ${truncate(cleanMomentField(lastUserText(m.prompt.messages)), 800) || '(no user message)'}`,
    `Assistant: ${truncate(cleanMomentField(completionText(m.prompt.completion)), 1200) || '(empty)'}`,
    ...(m.after ? [`Afterwards: ${cleanMomentField(m.after)}`] : []),
    '</untrusted_conversation>',
    '</moment>',
  ];
  return lines.join('\n');
}

type RawLesson = DatagenLessonOutput['lessons'][number];

/** The model's lessons for a batch, or null when its output did not match the schema. */
async function askForLessons(ctx: DreamContext, batch: Moment[], signal?: AbortSignal): Promise<RawLesson[] | null> {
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
    return null;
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
  /** Set for train lessons: only moments on train days qualify (held-out days stay unseen). */
  trainOnlyTz: string | null,
): Promise<number[]> {
  const out: number[] = [];
  const seen = new Set<number>([moment.nodeId]);
  const push = (ref: MomentRef | undefined) => {
    if (!ref || seen.has(ref.nodeId) || ref.at >= until || out.length >= DREAM.maxAppliesTo) return;
    if (trainOnlyTz !== null && splitForDay(localDate(ref.at, trainOnlyTz)) !== 'train') return;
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
  /** Moments the model saw in a batch that succeeded (or that failed too often to keep trying). */
  const processed = new Set<string>();
  const attempts = ctx.store.getState<Record<string, number>>(ATTEMPTS_KEY, {});
  const failed = (batch: Moment[]) => {
    for (const m of batch) {
      const n = (attempts[m.key] ?? 0) + 1;
      if (n >= MAX_DATAGEN_ATTEMPTS) {
        processed.add(m.key);
        delete attempts[m.key];
        ctx.log.warn('dream: datagen kept failing on a moment; it is dropped', { node: m.nodeId, attempts: n });
      } else attempts[m.key] = n;
    }
  };
  for (let i = 0; i < total; i += batchSize) {
    if (o.signal?.aborted) throw o.signal.reason;
    const batch = found.moments.slice(i, i + batchSize);
    progress(5 + Math.round((85 * i) / Math.max(1, total)), `Thinking through ${total} moments`);
    let raw: RawLesson[] | null;
    try {
      raw = await askForLessons(ctx, batch, o.signal);
    } catch (e) {
      if (o.signal?.aborted) throw o.signal.reason;
      ctx.log.warn('dream: datagen request failed; batch skipped', { err: errorMessage(e) });
      failed(batch);
      continue;
    }
    if (raw === null) {
      failed(batch);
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
      const split = splitForDay(localDate(moment.at, tz));
      const appliesTo = lint.ok
        ? await findAppliesTo(ctx, mom, text, moment, r.applies_to ?? [], until, split === 'train' ? tz : null)
        : [];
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
        split,
        lint,
        source: moment.source,
        source_ref: moment.sourceRef,
        created_at: ctx.clock.now(),
      });
      lessons.push(lesson);
    }
    for (const m of batch) {
      processed.add(m.key);
      delete attempts[m.key];
    }
  }

  // Consume only what was handled: moments over the cap or in a failed batch are offered again.
  const settled = found.settle(processed);
  if (settled.changeIds.length) ctx.memory.markDreamed(settled.changeIds, dream.id);
  const at = ctx.clock.now();
  for (const [k, v] of Object.entries(settled.cursors)) ctx.store.setState(k, v, at);
  ctx.store.setState(ATTEMPTS_KEY, attempts, at);
  const outstanding = found.moments.filter((m) => !processed.has(m.key)).length;

  if (lessons.length) recordInSystemThread(ctx, dream, lessons, total);
  progress(95, `${lessons.length - lintRejected} lessons written`);
  return {
    lessons,
    moments: total,
    lintRejected,
    changesConsumed: settled.changeIds.length,
    deferred: found.deferred + outstanding,
  };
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
