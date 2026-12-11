import { createHash } from 'node:crypto';
import {
  CardDraft,
  type CardDraftParsed,
  type Entity,
  JOB_TYPES,
  type JobCtx,
  type Memory,
  RETRIEVAL,
  ScheduleCreate,
  THREAD_IDS,
} from '@opentruffle/shared';
import { z } from 'zod';
import { audit, type MemoryContext, stateGet, stateSet } from './context.js';
import { type Entities, isStrongAlias, namesCompatible, normalizeAlias } from './entities.js';
import type { Insights } from './insights.js';
import { completeJson } from './llm.js';
import { renderPrompt } from './prompts.js';
import type { Repo } from './repo.js';
import { zonedMidnight, zonedParts } from './temporal.js';
import { INTERNAL_TOOLS } from './trust.js';
import { batches, contentWords, cosine, isoDay, parseJson, placeholders, truncate, uniq } from './util.js';

/**
 * Weekly review (§4.6, L11; Sunday 02:00 before Dream): pages through profile, memories,
 * entities and insights in batches of 50 with the newest related entries as context; retires
 * superseded or stale entries with reasons, decays stale low-confidence episodes, merges
 * duplicate entities, refreshes entity summaries and mines repeated manual workflows into
 * automation proposal cards (H9).
 */

const DAY = 86_400_000;
export const REVIEW_BATCH = 50;
/** Episodes untouched this long are "stale" and decay. */
export const STALE_EPISODE_DAYS = 90;
/** Confidence multiplier per review for stale episodes, and the retirement floor. */
export const EPISODE_DECAY = 0.85;
export const EPISODE_RETIRE_BELOW = 0.3;
/**
 * LLM batches per section and run. Each section has its own budget so a large memory bank
 * cannot starve the profile, insights and entities; memory paging resumes from a cursor in
 * memory_state on later weeks.
 */
export const SECTION_BUDGET = { memories: 30, profile: 4, insights: 3, entities: 3 } as const;
type Section = keyof typeof SECTION_BUDGET;
const MEMORY_CURSOR_KEY = 'weekly_review:memory_cursor';
const CONTEXT_SIZE = 20;
const MAX_SUMMARIES = 60;
const WORKFLOW_LOOKBACK_DAYS = 21;
const WORKFLOW_MIN_DAYS = 3;

export const ReviewDecisions = z.object({
  retire: z
    .array(z.object({ type: z.enum(['memory', 'profile', 'insight']), id: z.string(), reason: z.string() }))
    .default([]),
  merge_entities: z.array(z.object({ keep: z.string(), merge: z.string(), reason: z.string().optional() })).default([]),
});
export type ReviewDecisions = z.infer<typeof ReviewDecisions>;

export const EntitySummaries = z.object({
  summaries: z.array(z.object({ id: z.string(), summary: z.string() })).default([]),
});

export const WorkflowProposals = z.object({
  proposals: z
    .array(
      z.object({
        pattern_id: z.string(),
        title: z.string().min(1),
        body: z.string(),
        /** What the automation should do, as an agent prompt. */
        prompt: z.string().min(1),
        schedule: ScheduleCreate.shape.spec.optional(),
      }),
    )
    .default([]),
});

export interface WeeklyReviewReport {
  started_at: number;
  finished_at: number;
  retired: { memory: number; profile: number; insight: number };
  decayed: number;
  merged_entities: number;
  summaries: number;
  proposals: number;
  llm_batches: number;
  skipped_user_trust: number;
}

export interface WeeklyReview {
  run(o?: { signal?: AbortSignal }): Promise<WeeklyReviewReport>;
  job(payload: unknown, jctx: JobCtx): Promise<WeeklyReviewReport>;
  /** Next Sunday 02:00 in the user's timezone strictly after `from`. */
  nextRunAt(from?: number): number;
  /** Enqueue the next weekly run (deduped) — used when memory schedules itself. */
  scheduleNext(from?: number): string;
}

export function nextSunday0200(from: number, tz: string): number {
  const p = zonedParts(from, tz);
  for (let i = 0; i <= 7; i++) {
    const day = zonedParts(zonedMidnight(p.y, p.m, p.d + i, tz) + 12 * 3600_000, tz);
    if (day.wd !== 0) continue;
    const at = zonedMidnight(day.y, day.m, day.d, tz) + 2 * 3600_000;
    if (at > from) return at;
  }
  const next = zonedParts(zonedMidnight(p.y, p.m, p.d + 7, tz), tz);
  return nextSunday0200(zonedMidnight(next.y, next.m, next.d, tz), tz);
}

export function createWeeklyReview(d: {
  ctx: MemoryContext;
  repo: Repo;
  insights: Insights;
  entities: Entities;
  /** Re-enqueue the next run after each one. */
  selfSchedule?: boolean;
}): WeeklyReview {
  const { ctx, repo, insights, entities } = d;
  const { db } = ctx;

  const memLine = (m: Memory) =>
    `[m:${m.id}] (${m.kind}, trust ${m.trust}, confidence ${(m.confidence ?? 0.85).toFixed(2)}, since ${isoDay(
      m.valid_from ?? m.created_at,
    )}, updated ${isoDay(m.updated_at)}) ${truncate(m.text, 400)}`;

  /** Deterministic hygiene: closed or superseded rows still marked active, stale episode decay. */
  function hygiene(r: WeeklyReviewReport): void {
    const now = ctx.clock.now();
    const supersededActive = db
      .prepare<{ id: string }>('SELECT id FROM memories WHERE retired_at IS NULL AND superseded_by IS NOT NULL')
      .all();
    for (const { id } of supersededActive) {
      repo.retireMemory(id, 'superseded', { cause: 'review' });
      r.retired.memory++;
    }
    const expired = db
      .prepare<{ id: string }>(
        'SELECT id FROM memories WHERE retired_at IS NULL AND valid_to IS NOT NULL AND valid_to <= ?',
      )
      .all(now);
    for (const { id } of expired) {
      repo.retireMemory(id, 'review: validity ended', { cause: 'review' });
      r.retired.memory++;
    }
    const expiredProfile = db
      .prepare<{ id: string }>(
        'SELECT id FROM profile_entries WHERE retired_at IS NULL AND ((valid_to IS NOT NULL AND valid_to <= ?) OR superseded_by IS NOT NULL)',
      )
      .all(now);
    for (const { id } of expiredProfile) {
      repo.retireProfile(id, 'review: validity ended');
      r.retired.profile++;
    }
    const stale = db
      .prepare<{ id: string; confidence: number }>(
        `SELECT id, confidence FROM memories WHERE retired_at IS NULL AND kind = 'episode' AND updated_at < ?`,
      )
      .all(now - STALE_EPISODE_DAYS * DAY);
    for (const s of stale) {
      const next = s.confidence * EPISODE_DECAY;
      if (next < EPISODE_RETIRE_BELOW) {
        repo.retireMemory(s.id, 'review: stale episode (confidence decayed)', { cause: 'review' });
        r.retired.memory++;
      } else {
        // Decay without touching updated_at, so staleness keeps accruing.
        db.prepare('UPDATE memories SET confidence = ? WHERE id = ?').run(next, s.id);
        r.decayed++;
      }
    }
  }

  /**
   * Same-kind entities that share a canonical name (one's full name is the other's name or a
   * strong alias — several words or an address), or whose name embeddings are > 0.88, merge
   * into the oldest. A shared short alias ("sarah") alone is not evidence: two Sarahs stay two.
   */
  function dedupeEntities(r: WeeklyReviewReport): void {
    const pairs = db
      .prepare<{ a: string; b: string; alias: string; name_a: string; name_b: string }>(
        `SELECT x.entity_id AS a, y.entity_id AS b, x.alias_norm AS alias, ea.name AS name_a, eb.name AS name_b
         FROM entity_aliases x
         JOIN entity_aliases y ON x.alias_norm = y.alias_norm AND x.entity_id < y.entity_id
         JOIN entities ea ON ea.id = x.entity_id JOIN entities eb ON eb.id = y.entity_id
         WHERE ea.kind = eb.kind`,
      )
      .all()
      .filter((p) => {
        const na = normalizeAlias(p.name_a);
        const nb = normalizeAlias(p.name_b);
        return na === nb || ((p.alias === na || p.alias === nb) && isStrongAlias(p.alias));
      });
    const merged = new Set<string>();
    const mergeInto = (a: string, b: string, cause: string) => {
      if (merged.has(a) || merged.has(b)) return;
      const ea = entities.get(a);
      const eb = entities.get(b);
      if (!ea || !eb || ea.kind !== eb.kind) return;
      const [keep, drop] = ea.created_at <= eb.created_at ? [ea, eb] : [eb, ea];
      entities.merge(keep.id, drop.id, cause);
      merged.add(drop.id);
      r.merged_entities++;
    };
    for (const p of pairs) mergeInto(p.a, p.b, 'review: shared alias');
    const withVec = db
      .prepare<{ id: string; kind: string }>(
        'SELECT e.id, e.kind FROM entities e JOIN entity_embeddings v ON v.entity_id = e.id ORDER BY e.created_at',
      )
      .all();
    for (const e of withVec) {
      if (merged.has(e.id)) continue;
      const vec = entities.embedding(e.id);
      if (!vec) continue;
      for (const s of entities.similar(e.kind as Entity['kind'], vec, 4)) {
        if (s.id === e.id || merged.has(s.id) || s.sim <= RETRIEVAL.entityMergeCosine) continue;
        mergeInto(e.id, s.id, 'review: similar name');
      }
    }
  }

  const activeSql = 'retired_at IS NULL AND (valid_to IS NULL OR valid_to > ?)';
  const trustedActiveSql = `${activeSql} AND trust != 'external' AND NOT EXISTS (SELECT 1 FROM json_each(tags) WHERE json_each.value = 'needs_review')`;

  function initialCompatible(a: string, b: string): boolean {
    const A = normalizeAlias(a).split(/\s+/).filter(Boolean);
    const B = normalizeAlias(b).split(/\s+/).filter(Boolean);
    if (A.length < 2 || A.length !== B.length) return false;
    let exactFull = 0;
    for (let i = 0; i < A.length; i++) {
      const x = A[i]!.replace(/\.$/, '');
      const y = B[i]!.replace(/\.$/, '');
      if (x === y) {
        if (x.length >= 2) exactFull++;
      } else if (!((x.length === 1 && y.startsWith(x)) || (y.length === 1 && x.startsWith(y)))) {
        return false;
      }
    }
    return exactFull >= 1;
  }

  /** Gate LLM-proposed entity merges on name/alias/embedding compatibility so unrelated entities never merge. */
  function canMergeEntities(a: Entity, b: Entity): boolean {
    if (a.kind !== b.kind || a.id === b.id) return false;
    if (namesCompatible(a.name, b.name) || initialCompatible(a.name, b.name)) return true;
    const strongA = new Set([a.name, ...a.aliases].map(normalizeAlias).filter((x) => isStrongAlias(x)));
    const strongB = new Set([b.name, ...b.aliases].map(normalizeAlias).filter((x) => isStrongAlias(x)));
    for (const x of strongA) {
      if (strongB.has(x) || namesCompatible(x, b.name) || initialCompatible(x, b.name)) return true;
    }
    for (const y of strongB) {
      if (namesCompatible(a.name, y) || initialCompatible(a.name, y)) return true;
    }
    const va = entities.embedding(a.id);
    const vb = entities.embedding(b.id);
    return !!(va && vb && cosine(va, vb) >= 0.78);
  }

  /** Newest active memories linked to these entities (excluding `exclude`). */
  function linkedMemories(
    entityIds: string[],
    exclude: Set<string>,
    limit = CONTEXT_SIZE,
    trustedOnly = true,
  ): Memory[] {
    if (entityIds.length === 0) return [];
    const now = ctx.clock.now();
    const trustSql = trustedOnly
      ? " AND m.trust != 'external' AND NOT EXISTS (SELECT 1 FROM json_each(m.tags) WHERE json_each.value = 'needs_review')"
      : '';
    const ids = batches(uniq(entityIds), 500).flatMap((part) =>
      db
        .prepare<{ id: string }>(
          `SELECT DISTINCT l.target_id AS id FROM entity_links l JOIN memories m ON m.id = l.target_id
           WHERE l.target_type = 'memory' AND l.entity_id IN (${placeholders(part.length)})
             AND m.retired_at IS NULL AND (m.valid_to IS NULL OR m.valid_to > ?)${trustSql}
           ORDER BY m.created_at DESC LIMIT 60`,
        )
        .all(...part, now)
        .map((x) => x.id),
    );
    return repo.memoriesByIds(uniq(ids).filter((id) => !exclude.has(id))).slice(0, limit);
  }

  /** Newest active memories sharing content words with `texts` (best overlap first). */
  function relatedByWords(texts: string[], exclude: Set<string>, limit = CONTEXT_SIZE, trustedOnly = true): Memory[] {
    const want = new Set(texts.flatMap((t) => contentWords(t)).filter((w) => w.length > 2));
    const sql = trustedOnly ? trustedActiveSql : activeSql;
    const recent = db
      .prepare<{ id: string; text: string }>(
        `SELECT id, text FROM memories WHERE ${sql} ORDER BY created_at DESC, id DESC LIMIT 400`,
      )
      .all(ctx.clock.now())
      .filter((m) => !exclude.has(m.id));
    const scored = recent
      .map((m, i) => ({ id: m.id, i, n: contentWords(m.text).filter((w) => want.has(w)).length }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || a.i - b.i)
      .slice(0, limit);
    return repo.memoriesByIds(scored.map((x) => x.id));
  }

  /** Pad a context list with the newest active memories. */
  function padNewest(related: Memory[], exclude: Set<string>, limit = CONTEXT_SIZE, trustedOnly = true): Memory[] {
    if (related.length >= limit / 2) return related;
    const have = new Set(related.map((m) => m.id));
    const sql = trustedOnly ? trustedActiveSql : activeSql;
    const newest = db
      .prepare<{ id: string }>(`SELECT id FROM memories WHERE ${sql} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(ctx.clock.now(), limit + exclude.size)
      .map((x) => x.id)
      .filter((id) => !exclude.has(id) && !have.has(id));
    return [...related, ...repo.memoriesByIds(newest.slice(0, limit - related.length))];
  }

  /**
   * The next memory pages: active memories after the stored cursor in (updated_at, id) order,
   * wrapping to the oldest-touched once the end is reached, so every memory is reviewed over
   * successive weeks however large the bank is. Snapshotted up front so retirements during the
   * review do not shift the pages.
   */
  function memoryPages(): { id: string; updated_at: number }[][] {
    const max = REVIEW_BATCH * SECTION_BUDGET.memories;
    const now = ctx.clock.now();
    const cur = stateGet<{ updated_at: number; id: string }>(ctx, MEMORY_CURSOR_KEY);
    type Row = { id: string; updated_at: number };
    let rows: Row[] = cur
      ? db
          .prepare<Row>(
            `SELECT id, updated_at FROM memories WHERE ${activeSql}
               AND (updated_at > ? OR (updated_at = ? AND id > ?)) ORDER BY updated_at, id LIMIT ?`,
          )
          .all(now, cur.updated_at, cur.updated_at, cur.id, max)
      : [];
    if (rows.length < max) {
      const seen = new Set(rows.map((x) => x.id));
      const head = db
        .prepare<Row>(`SELECT id, updated_at FROM memories WHERE ${activeSql} ORDER BY updated_at, id LIMIT ?`)
        .all(now, max)
        .filter((x) => !seen.has(x.id))
        .slice(0, max - rows.length);
      rows = [...rows, ...head];
    }
    return batches(rows, REVIEW_BATCH);
  }

  async function llmReview(r: WeeklyReviewReport, signal?: AbortSignal): Promise<void> {
    const system = renderPrompt(ctx.prompts['weekly-review'], { today: isoDay(ctx.clock.now()) });
    const used: Record<Section, number> = { memories: 0, profile: 0, insights: 0, entities: 0 };
    /** Returns false when the section's budget is spent (or the run is aborted). */
    const run = async (section: Section, items: string[], context: string[], allowed: Set<string>) => {
      if (signal?.aborted || used[section] >= SECTION_BUDGET[section]) return false;
      if (items.length === 0) return true;
      used[section]++;
      r.llm_batches++;
      let out: ReviewDecisions;
      try {
        out = await completeJson(ctx, ReviewDecisions, {
          name: 'weekly_review',
          system,
          user: `## Batch: ${section}\n${items.join('\n')}\n\n## Newest related entries (context, do not review)\n${
            context.join('\n') || '(none)'
          }`,
          ...(signal ? { signal } : {}),
          maxTokens: 2048,
        });
      } catch (err) {
        ctx.log.warn('weekly review batch failed', { section, err: String(err) });
        return true;
      }
      for (const x of out.retire) {
        if (!allowed.has(`${x.type}:${x.id}`)) continue;
        const reason = truncate(`review: ${x.reason}`, 300);
        if (x.type === 'memory') {
          const m = repo.getMemory(x.id);
          if (!m || m.retired_at !== null) continue;
          if (m.trust === 'user') {
            r.skipped_user_trust++;
            audit(ctx, 'review.skip_user_trust', `memory:${m.id}`, { reason: x.reason });
            continue;
          }
          repo.retireMemory(m.id, reason, { cause: 'review' });
          r.retired.memory++;
        } else if (x.type === 'profile') {
          const p = repo.getProfile(x.id);
          if (!p || p.retired_at !== null) continue;
          if (p.trust === 'user') {
            r.skipped_user_trust++;
            audit(ctx, 'review.skip_user_trust', `profile:${p.id}`, { reason: x.reason });
            continue;
          }
          repo.retireProfile(p.id, reason);
          r.retired.profile++;
        } else {
          const i = insights.get(x.id);
          if (!i || i.retired_at !== null) continue;
          const userEdited = db
            .prepare<{ n: number }>(
              "SELECT 1 AS n FROM insight_changes WHERE insight_id = ? AND cause_kind = 'user_edit' LIMIT 1",
            )
            .get(i.id);
          if (userEdited) {
            r.skipped_user_trust++;
            audit(ctx, 'review.skip_user_trust', `insight:${i.id}`, { reason: x.reason });
            continue;
          }
          insights.retire(i.id, { kind: 'review' });
          r.retired.insight++;
        }
      }
      for (const mm of out.merge_entities) {
        if (!allowed.has(`entity:${mm.keep}`) || !allowed.has(`entity:${mm.merge}`)) continue;
        const a = entities.get(mm.keep);
        const b = entities.get(mm.merge);
        if (!a || !b || a.kind !== b.kind || a.id === b.id) continue;
        if (!canMergeEntities(a, b)) {
          audit(ctx, 'review.merge_blocked', a.id, { merge: b.id, reason: mm.reason ?? null });
          continue;
        }
        entities.merge(a.id, b.id, 'review: duplicate');
        r.merged_entities++;
      }
      return true;
    };

    // Memories, oldest-touched first from where last week's review stopped, each batch with the
    // newest related memories (linked by entity, else the newest overall) as context.
    let reviewedTo: { updated_at: number; id: string } | null = null;
    for (const page of memoryPages()) {
      const batch = repo.memoriesByIds(page.map((x) => x.id)).filter((m) => m.retired_at === null);
      const ids = new Set(page.map((x) => x.id));
      const related = padNewest(
        linkedMemories(
          batch.flatMap((m) => m.entity_ids),
          ids,
        ),
        ids,
      );
      const ok = await run(
        'memories',
        batch.map(memLine),
        related.map(memLine),
        new Set(batch.map((m) => `memory:${m.id}`)),
      );
      if (!ok) break;
      const last = page[page.length - 1]!;
      reviewedTo = { updated_at: last.updated_at, id: last.id };
    }
    if (reviewedTo) stateSet(ctx, MEMORY_CURSOR_KEY, reviewedTo);

    // Profile (agent/external entries can be retired; user entries are only flagged), with the
    // memories that mention the same things as context.
    for (const part of batches(repo.activeProfile(), REVIEW_BATCH)) {
      const texts = part.map((p) => `${p.key.replace(/_/g, ' ')} ${p.value}`);
      const related = padNewest(relatedByWords(texts, new Set()), new Set());
      const ok = await run(
        'profile',
        part.map(
          (p) =>
            `[profile:${p.id}] ${p.key}: ${truncate(p.value, 300)} (trust ${p.trust}, since ${isoDay(p.valid_from ?? p.created_at)})`,
        ),
        related.map(memLine),
        new Set(part.map((p) => `profile:${p.id}`)),
      );
      if (!ok) break;
    }
    // Insights, with the newest related preferences/decisions and memories as context.
    for (const part of batches(insights.list(), REVIEW_BATCH)) {
      const related = padNewest(
        relatedByWords(
          part.map((i) => i.text),
          new Set(),
        ),
        new Set(),
      );
      const ok = await run(
        'insights',
        part.map(
          (i) =>
            `[insight:${i.id}] (${i.scope}${i.scope_ref ? `: ${i.scope_ref}` : ''}, revised ${isoDay(i.updated_at)}) ${truncate(i.text, 300)}`,
        ),
        related.map(memLine),
        new Set(part.map((i) => `insight:${i.id}`)),
      );
      if (!ok) break;
    }
    // Entities (duplicate detection beyond aliases and embeddings), with their newest memories.
    for (const part of batches(entities.list({ limit: REVIEW_BATCH * SECTION_BUDGET.entities }), REVIEW_BATCH)) {
      const related = linkedMemories(
        part.map((e) => e.id),
        new Set(),
      );
      const ok = await run(
        'entities',
        part.map(
          (e) => `[entity:${e.id}] ${e.name} (${e.kind})${e.aliases.length ? ` aka ${e.aliases.join(', ')}` : ''}`,
        ),
        related.map(memLine),
        new Set(part.map((e) => `entity:${e.id}`)),
      );
      if (!ok) break;
    }
  }

  /** Entities whose trusted linked memories changed after their summary was written. */
  async function refreshSummaries(r: WeeklyReviewReport, signal?: AbortSignal): Promise<void> {
    const now = ctx.clock.now();
    const stale = db
      .prepare<{ id: string }>(
        `SELECT e.id FROM entities e WHERE EXISTS (
           SELECT 1 FROM entity_links l JOIN memories m ON m.id = l.target_id
           WHERE l.entity_id = e.id AND l.target_type = 'memory'
             AND (l.valid_to IS NULL OR l.valid_to > ?)
             AND m.retired_at IS NULL AND (m.valid_to IS NULL OR m.valid_to > ?)
             AND m.trust != 'external'
             AND NOT EXISTS (SELECT 1 FROM json_each(m.tags) WHERE json_each.value = 'needs_review')
             AND (e.summary IS NULL OR m.updated_at > e.updated_at))
         ORDER BY e.updated_at ASC LIMIT ?`,
      )
      .all(now, now, MAX_SUMMARIES)
      .map((x) => x.id);
    const system = renderPrompt(ctx.prompts['entity-summary'], { today: isoDay(now) });
    for (const part of batches(stale, 10)) {
      if (signal?.aborted) break;
      const blocks = part.flatMap((id) => {
        const e = entities.get(id);
        if (!e) return [];
        const memIds = uniq(
          entities
            .linksOf(id)
            .filter((l) => l.target_type === 'memory' && (l.valid_to === null || l.valid_to > now))
            .map((l) => l.target_id),
        );
        const mems = repo
          .memoriesByIds(memIds)
          .filter(
            (m) =>
              m.retired_at === null &&
              (m.valid_to == null || m.valid_to > now) &&
              m.trust !== 'external' &&
              !m.tags.includes('needs_review'),
          )
          .slice(0, 15);
        if (mems.length === 0) return [];
        return [
          `### [${e.id}] ${e.name} (${e.kind})${e.aliases.length ? ` aka ${e.aliases.join(', ')}` : ''}\n${
            e.summary ? `Current summary: ${e.summary}\n` : ''
          }${mems.map((m) => `- ${truncate(m.text, 300)}`).join('\n')}`,
        ];
      });
      if (blocks.length === 0) continue;
      try {
        const out = await completeJson(ctx, EntitySummaries, {
          name: 'entity_summaries',
          system,
          user: blocks.join('\n\n'),
          ...(signal ? { signal } : {}),
          maxTokens: 2048,
        });
        for (const s of out.summaries) {
          if (!part.includes(s.id) || !s.summary.trim()) continue;
          entities.setSummary(s.id, truncate(s.summary.trim(), 800));
          r.summaries++;
        }
      } catch (err) {
        ctx.log.warn('entity summary batch failed', { err: String(err) });
      }
    }
  }

  interface Pattern {
    id: string;
    tools: string[];
    days: Set<string>;
    runs: string[];
    examples: string[];
  }

  /** Repeated manual workflows (H9): the same tool sequence in user runs on ≥ 3 distinct days. */
  function minePatterns(): Pattern[] {
    const since = ctx.clock.now() - WORKFLOW_LOOKBACK_DAYS * DAY;
    let rows: { run_id: string; thread_id: number; data: string | null; created_at: number }[];
    try {
      rows = db
        .prepare<{ run_id: string; thread_id: number; data: string | null; created_at: number }>(
          `SELECT n.run_id, n.thread_id, n.data, n.created_at FROM nodes n JOIN runs r ON r.id = n.run_id
           WHERE n.kind = 'tool_call' AND n.created_at >= ? AND r.trigger = 'user'
             AND n.thread_id <> ${THREAD_IDS.private} ORDER BY n.run_id, n.id`,
        )
        .all(since);
    } catch {
      return [];
    }
    const byRun = new Map<string, { tools: string[]; at: number; thread: number }>();
    for (const r of rows) {
      const data = parseJson<{ name?: unknown; args?: { tool?: unknown } }>(r.data, {});
      let name = typeof data.name === 'string' ? data.name : null;
      if (name === 'app_call' && typeof data.args?.tool === 'string') name = data.args.tool;
      if (!name || INTERNAL_TOOLS.test(name)) continue;
      const cur = byRun.get(r.run_id) ?? { tools: [], at: r.created_at, thread: r.thread_id };
      if (cur.tools[cur.tools.length - 1] !== name) cur.tools.push(name);
      byRun.set(r.run_id, cur);
    }
    const patterns = new Map<string, Pattern>();
    const firstUser = db.prepare<{ content: string }>(
      `SELECT content FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' AND created_at <= ?
       ORDER BY id DESC LIMIT 1`,
    );
    for (const [runId, run] of byRun) {
      if (run.tools.length === 0) continue;
      const sig = run.tools.join(' → ');
      const id = createHash('sha256').update(sig).digest('hex').slice(0, 16);
      const p = patterns.get(sig) ?? { id, tools: run.tools, days: new Set<string>(), runs: [], examples: [] };
      p.days.add(isoDay(run.at));
      p.runs.push(runId);
      const ex = firstUser.get(run.thread, run.at)?.content;
      if (ex && p.examples.length < 4 && !p.examples.includes(ex)) p.examples.push(truncate(ex, 300));
      patterns.set(sig, p);
    }
    return [...patterns.values()]
      .filter((p) => p.days.size >= WORKFLOW_MIN_DAYS && (p.tools.length >= 2 || p.runs.length >= 5))
      .filter((p) => !stateGet(ctx, `workflow:proposed:${p.id}`))
      .sort((a, b) => b.days.size - a.days.size)
      .slice(0, 3);
  }

  async function proposeWorkflows(r: WeeklyReviewReport, signal?: AbortSignal): Promise<void> {
    const cards = d.ctx.cards?.();
    if (!cards) return;
    const patterns = minePatterns();
    if (patterns.length === 0) return;
    let out: z.infer<typeof WorkflowProposals>;
    try {
      out = await completeJson(ctx, WorkflowProposals, {
        name: 'workflow_proposals',
        system: renderPrompt(ctx.prompts['workflow-proposal'], { today: isoDay(ctx.clock.now()) }),
        user: patterns
          .map(
            (p) =>
              `### pattern_id=${p.id}\nTools: ${p.tools.join(' → ')}\nSeen on ${p.days.size} days (${[...p.days]
                .sort()
                .join(
                  ', ',
                )}) in ${p.runs.length} runs.\nExample requests:\n${p.examples.map((e) => `- ${e}`).join('\n')}`,
          )
          .join('\n\n'),
        ...(signal ? { signal } : {}),
        maxTokens: 2048,
      });
    } catch (err) {
      ctx.log.warn('workflow proposal failed', { err: String(err) });
      return;
    }
    const now = ctx.clock.now();
    for (const prop of out.proposals) {
      const p = patterns.find((x) => x.id === prop.pattern_id);
      if (!p) continue;
      const schedule = prop.schedule
        ? ScheduleCreate.safeParse({
            name: prop.title,
            spec: prop.schedule,
            action: { type: 'prompt', prompt: prop.prompt },
          })
        : null;
      const draft = CardDraft.safeParse({
        kind: 'action',
        title: truncate(prop.title, 120),
        body: truncate(prop.body, 600),
        data: { prompt: prop.prompt },
        actions: [
          ...(schedule?.success
            ? [
                {
                  type: 'tool',
                  id: 'automate',
                  label: 'Automate it',
                  style: 'primary',
                  tool: 'schedule_create',
                  args: schedule.data as unknown as Record<string, unknown>,
                  confirm: true,
                },
              ]
            : []),
          { type: 'navigate', id: 'discuss', label: 'Talk it through', href: '/convo' },
        ],
        priority: 40,
        dedupe_key: `memory.workflow:${p.id}`,
        expires_at: now + 7 * DAY,
        source_context_ids: [],
      });
      if (!draft.success) {
        ctx.log.warn('workflow proposal card invalid', { err: draft.error.message });
        continue;
      }
      try {
        cards.upsert(draft.data as CardDraftParsed);
        stateSet(ctx, `workflow:proposed:${p.id}`, { at: now, tools: p.tools });
        r.proposals++;
      } catch (err) {
        ctx.log.warn('workflow proposal card upsert failed', { err: String(err) });
      }
    }
  }

  const api: WeeklyReview = {
    async run(o = {}) {
      const r: WeeklyReviewReport = {
        started_at: ctx.clock.now(),
        finished_at: 0,
        retired: { memory: 0, profile: 0, insight: 0 },
        decayed: 0,
        merged_entities: 0,
        summaries: 0,
        proposals: 0,
        llm_batches: 0,
        skipped_user_trust: 0,
      };
      hygiene(r);
      dedupeEntities(r);
      await llmReview(r, o.signal);
      await refreshSummaries(r, o.signal);
      await proposeWorkflows(r, o.signal);
      r.finished_at = ctx.clock.now();
      stateSet(ctx, 'weekly_review:last', r);
      ctx.log.info('weekly review finished', { ...r });
      return r;
    },
    async job(_payload, jctx) {
      try {
        return await api.run({ signal: jctx.signal });
      } finally {
        if (d.selfSchedule) api.scheduleNext();
      }
    },
    nextRunAt(from = ctx.clock.now()) {
      return nextSunday0200(from, ctx.settings.get('timezone'));
    },
    scheduleNext(from = ctx.clock.now()) {
      return ctx.jobs.enqueue(
        JOB_TYPES.memoryWeeklyReview,
        {},
        { runAt: api.nextRunAt(from), dedupeKey: JOB_TYPES.memoryWeeklyReview, priority: 20 },
      );
    },
  };
  return api;
}
