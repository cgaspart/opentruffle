import { type JobCtx, MemoryTrust, SweepRewrite } from '@opentruffle/shared';
import { z } from 'zod';
import { audit, type MemoryContext } from './context.js';
import type { Insights } from './insights.js';
import { completeJson } from './llm.js';
import { renderPrompt } from './prompts.js';
import type { Repo } from './repo.js';
import { normText } from './repo.js';
import type { Retrieval } from './retrieve.js';
import { canModify } from './trust.js';
import { contentWords, jaccard, truncate } from './util.js';
import type { Writer } from './writer.js';

/**
 * Sweeper (§4.6, L10): for each correction (`old` → `new`), a 4-way search finds active
 * memories, profile entries and insights that still state `old`; each candidate gets an LLM
 * verdict (SweepRewrite) and is rewritten ADD-only (`corrected`), retracted, or left alone,
 * honouring the trust gate. Every change is logged and emits `memory.changed`.
 */

export const SweepJobPayload = z.object({
  old: z.string().min(1),
  new: z.string().min(1),
  source_node_ids: z.array(z.number().int().positive()).default([]),
  trust: MemoryTrust.default('agent'),
});
export type SweepJobPayload = z.input<typeof SweepJobPayload>;

export type SweepTarget = { type: 'memory' | 'profile' | 'insight'; id: string; text: string; trust: MemoryTrust };

export interface SweepChange {
  target_type: SweepTarget['type'];
  target_id: string;
  action: 'rewrite' | 'retire' | 'no_change' | 'blocked';
  new_id?: string;
  new_text?: string;
  reason?: string;
}

export interface Sweeper {
  job(payload: unknown, jctx: JobCtx): Promise<SweepChange[]>;
  sweep(c: SweepJobPayload, o?: { signal?: AbortSignal }): Promise<SweepChange[]>;
  candidates(old: string): Promise<SweepTarget[]>;
}

const MAX_CANDIDATES = 12;

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Case-insensitive literal replacement (the fallback when the LLM verdict is unavailable). Only
 * whole-word occurrences are replaced: correcting "Ann" to "Anne" must not turn "Annual" into
 * "Anneual".
 */
export function literalRewrite(text: string, oldText: string, newText: string): string | null {
  const needle = oldText.trim();
  if (!needle) return null;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lead = WORD_CHAR.test(needle[0] as string) ? '(?<![\\p{L}\\p{N}])' : '';
  const trail = WORD_CHAR.test(needle.at(-1) as string) ? '(?![\\p{L}\\p{N}])' : '';
  const re = new RegExp(`${lead}${escaped}${trail}`, 'giu');
  if (!re.test(text)) return null;
  const rep = newText.trim();
  return text.replace(re, () => rep);
}

export function createSweeper(d: {
  ctx: MemoryContext;
  repo: Repo;
  insights: Insights;
  retrieval: Retrieval;
  writer: Writer;
}): Sweeper {
  const { ctx, repo, insights, retrieval, writer } = d;
  const { db } = ctx;

  async function candidates(old: string): Promise<SweepTarget[]> {
    const out = new Map<string, SweepTarget>();
    const add = (t: SweepTarget) => {
      if (!out.has(`${t.type}:${t.id}`)) out.set(`${t.type}:${t.id}`, t);
    };
    const like = `%${old.trim().replace(/[\\%_]/g, (x) => `\\${x}`)}%`;
    const now = ctx.clock.now();
    // Literal mentions first: they certainly need a look.
    for (const r of db
      .prepare<{ id: string }>(
        `SELECT id FROM memories WHERE retired_at IS NULL AND (valid_to IS NULL OR valid_to > ?)
           AND text LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(now, like, MAX_CANDIDATES)) {
      const m = repo.getMemory(r.id)!;
      add({ type: 'memory', id: m.id, text: m.text, trust: m.trust ?? 'agent' });
    }
    for (const r of db
      .prepare<{ id: string }>(
        `SELECT id FROM profile_entries WHERE retired_at IS NULL AND (valid_to IS NULL OR valid_to > ?)
           AND (value LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\') LIMIT ?`,
      )
      .all(now, like, like, MAX_CANDIDATES)) {
      const p = repo.getProfile(r.id)!;
      add({ type: 'profile', id: p.id, text: `${p.key}: ${p.value}`, trust: p.trust ?? 'user' });
    }
    // Then the 4-way search (lexical, semantic, graph, temporal) for paraphrases.
    try {
      const hits = await retrieval.search(old, { types: ['memory', 'profile'], limit: MAX_CANDIDATES, rerank: true });
      const oldWords = new Set(contentWords(old));
      for (const [rank, h] of hits.entries()) {
        // Paraphrases must share a content word with `old`, unless they are among the very top hits.
        if (oldWords.size && rank >= 5 && !contentWords(h.text).some((w) => oldWords.has(w))) continue;
        if (h.owner.type === 'memory') {
          const m = repo.getMemory(h.owner.id);
          if (m && m.retired_at === null && (m.valid_to == null || m.valid_to > now)) {
            add({ type: 'memory', id: m.id, text: m.text, trust: m.trust ?? 'agent' });
          }
        } else if (h.owner.type === 'profile') {
          const p = repo.getProfile(h.owner.id);
          if (p && p.retired_at === null && (p.valid_to == null || p.valid_to > now)) {
            add({ type: 'profile', id: p.id, text: `${p.key}: ${p.value}`, trust: p.trust ?? 'user' });
          }
        }
      }
    } catch (err) {
      ctx.log.warn('sweeper search failed; literal matches only', { err: String(err) });
    }
    // Insights are not chunk-indexed: literal and content-word overlap.
    const oldWords = contentWords(old);
    const n = normText(old);
    for (const i of insights.list()) {
      const lit = normText(i.text).includes(n);
      const overlap = oldWords.length ? jaccard(oldWords, contentWords(i.text)) : 0;
      if (lit || overlap >= 0.5) add({ type: 'insight', id: i.id, text: i.text, trust: 'user' });
    }
    return [...out.values()].slice(0, MAX_CANDIDATES * 2);
  }

  async function verdict(
    c: SweepJobPayload & { trust: MemoryTrust },
    t: SweepTarget,
    signal?: AbortSignal,
  ): Promise<SweepRewrite> {
    try {
      const v = await completeJson(ctx, SweepRewrite, {
        name: 'sweep_rewrite',
        system: renderPrompt(ctx.prompts.sweeper, { today: new Date(ctx.clock.now()).toISOString().slice(0, 10) }),
        user: [
          `Correction: "${c.old}" is wrong; the truth is "${c.new}".`,
          '',
          `Candidate: target_type=${t.type} target_id=${t.id}`,
          `Text: ${truncate(t.text, 1500)}`,
        ].join('\n'),
        ...(signal ? { signal } : {}),
        maxTokens: 512,
      });
      if (v.target_id !== t.id || v.target_type !== t.type) return { ...v, target_id: t.id, target_type: t.type };
      return v;
    } catch (err) {
      // Stopped (shutdown, job timeout): the LLM did not fail, so do not rewrite without its verdict.
      if (signal?.aborted) return { target_type: t.type, target_id: t.id, action: 'no_change', reason: 'aborted' };
      ctx.log.warn('sweeper verdict failed; using literal rewrite', { err: String(err), target: t.id });
      const lit = literalRewrite(t.type === 'profile' ? t.text.slice(t.text.indexOf(':') + 1) : t.text, c.old, c.new);
      return lit
        ? {
            target_type: t.type,
            target_id: t.id,
            action: 'rewrite',
            new_text: lit.trim(),
            reason: 'literal correction',
          }
        : { target_type: t.type, target_id: t.id, action: 'no_change', reason: 'no literal match' };
    }
  }

  async function sweep(raw: SweepJobPayload, o: { signal?: AbortSignal } = {}): Promise<SweepChange[]> {
    const c = SweepJobPayload.parse(raw);
    const changes: SweepChange[] = [];
    const cause = { kind: 'correction' as const, nodeIds: c.source_node_ids };
    for (const t of await candidates(c.old)) {
      if (o.signal?.aborted) break;
      if (
        !canModify(
          c.trust,
          t.type === 'insight'
            ? { type: 'insight' }
            : t.type === 'profile'
              ? { type: 'profile', trust: t.trust }
              : { type: 'memory', trust: t.trust, kind: repo.getMemory(t.id)?.kind ?? 'fact' },
        )
      ) {
        audit(ctx, 'sweep.trust_blocked', `${t.type}:${t.id}`, { old: c.old, new: c.new, trust: c.trust });
        changes.push({ target_type: t.type, target_id: t.id, action: 'blocked', reason: `${c.trust} source` });
        continue;
      }
      const v = await verdict(c, t, o.signal);
      const newText = v.new_text?.trim();
      if (
        v.action === 'no_change' ||
        (v.action === 'rewrite' && (!newText || normText(newText) === normText(t.text)))
      ) {
        changes.push({
          target_type: t.type,
          target_id: t.id,
          action: 'no_change',
          ...(v.reason ? { reason: v.reason } : {}),
        });
        continue;
      }
      try {
        if (t.type === 'memory') {
          if (v.action === 'retire') {
            writer.retire(t.id, 'corrected', { trust: c.trust, retract: true, cause: 'sweep' });
            changes.push({
              target_type: 'memory',
              target_id: t.id,
              action: 'retire',
              ...(v.reason ? { reason: v.reason } : {}),
            });
          } else {
            const r = await writer.update(
              t.id,
              {
                text: newText!,
                created_by: c.trust === 'user' ? 'user' : 'agent',
                trust:
                  c.trust === 'external' ? 'external' : t.trust === 'user' || c.trust === 'user' ? 'user' : 'agent',
                source_node_ids: c.source_node_ids,
              },
              { reason: 'corrected', cause: 'sweep' },
            );
            if (r.op === 'reinforce' || r.op === 'noop') {
              // Nothing was rewritten: do not log a correction that did not happen.
              changes.push({
                target_type: 'memory',
                target_id: t.id,
                action: 'no_change',
                reason: r.reason ?? 'already states the correction',
              });
              continue;
            }
            changes.push({
              target_type: 'memory',
              target_id: t.id,
              action: r.op === 'candidate' || r.op === 'blocked' ? 'blocked' : 'rewrite',
              ...(r.memory ? { new_id: r.memory.id } : {}),
              new_text: newText!,
              ...(v.reason ? { reason: v.reason } : {}),
            });
          }
        } else if (t.type === 'profile') {
          if (v.action === 'retire') {
            repo.retireProfile(t.id, 'corrected', { retract: true });
            changes.push({ target_type: 'profile', target_id: t.id, action: 'retire' });
          } else {
            const cur = repo.getProfile(t.id);
            if (!cur || cur.retired_at !== null) {
              changes.push({ target_type: 'profile', target_id: t.id, action: 'no_change', reason: 'not active' });
              continue;
            }
            const value = newText!.toLowerCase().startsWith(`${cur.key.toLowerCase()}:`)
              ? newText!.slice(cur.key.length + 1).trim()
              : newText!;
            if (!value || normText(value) === normText(cur.value)) {
              changes.push({
                target_type: 'profile',
                target_id: t.id,
                action: 'no_change',
                reason: !value ? 'empty profile value' : 'already states the correction',
              });
              continue;
            }
            const entry = repo.supersedeProfile(
              t.id,
              { value },
              {
                trust: c.trust === 'agent' && cur.trust === 'user' ? 'user' : c.trust,
                sourceNodeIds: c.source_node_ids,
                reason: 'corrected',
              },
            );
            changes.push({
              target_type: 'profile',
              target_id: t.id,
              action: 'rewrite',
              new_id: entry.id,
              new_text: value,
            });
          }
        } else if (v.action === 'retire') {
          insights.retire(t.id, cause);
          changes.push({ target_type: 'insight', target_id: t.id, action: 'retire' });
        } else {
          insights.update(t.id, { text: newText! }, cause);
          changes.push({
            target_type: 'insight',
            target_id: t.id,
            action: 'rewrite',
            new_id: t.id,
            new_text: newText!,
          });
        }
      } catch (err) {
        ctx.log.warn('sweeper change failed', { err: String(err), target: `${t.type}:${t.id}` });
      }
    }
    if (changes.some((x) => x.action !== 'no_change')) {
      audit(ctx, 'memory.sweep', null, { old: c.old, new: c.new, changes });
    }
    ctx.log.info('sweep finished', {
      old: truncate(c.old, 80),
      changed: changes.filter((x) => x.action !== 'no_change').length,
    });
    return changes;
  }

  return {
    sweep,
    candidates,
    async job(payload, jctx) {
      return sweep(payload as SweepJobPayload, { signal: jctx.signal });
    },
  };
}
