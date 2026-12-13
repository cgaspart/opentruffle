import {
  type EntityKind,
  JOB_TYPES,
  type JobCtx,
  type MemoryTrust,
  RETRIEVAL,
  ReflectorOutput,
} from '@opentruffle/shared';
import { z } from 'zod';
import { audit, type MemoryContext, stateGet, stateSet } from './context.js';
import type { Entities } from './entities.js';
import type { Indexer } from './indexer.js';
import type { Insights } from './insights.js';
import { completeJson, LlmOutputError } from './llm.js';
import { renderPrompt } from './prompts.js';
import type { Repo } from './repo.js';
import type { Retrieval } from './retrieve.js';
import { combineTrust, nodeTrust, signalTrust, supportedBy, type TrustNode } from './trust.js';
import { estimateTokens, isoDay, isoMinute, parseJson, placeholders, truncate, uniq } from './util.js';
import type { Writer } from './writer.js';

/**
 * Reflector (§4.6 "Structured Write"): a worker-slot job with reasoning off and a JSON-schema
 * response. Input: the nodes since the last reflection (timestamps and provenance), the top 20
 * related active memories, current insights and profile, canonical entity matches, tool errors
 * and rejected approvals. Output (ReflectorOutput) is applied through the structured writer.
 */

export const ReflectJobPayload = z.object({
  thread_id: z.number().int().optional(),
  /** Alias of thread_id (§4.1 `{thread, since_node}`). */
  thread: z.number().int().optional(),
  since_node: z.number().int().optional(),
  /** Context items triaged as `memory` (§4.8): reflected as external-trust sources. */
  context_item_ids: z.array(z.string()).optional(),
});
export type ReflectJobPayload = z.infer<typeof ReflectJobPayload>;

/** Most nodes per reflection batch, and the window's token budget. */
const MAX_WINDOW_NODES = 120;
const MAX_WINDOW_TOKENS = 12_000;
const MAX_NODE_CHARS = 2_000;
const MAX_TOOL_RESULT_CHARS = 600;
/**
 * Failed attempts at the same cursor before the window there is skipped. After a failure the
 * nodes of the failed window are re-reflected in windows a quarter of its size, so a
 * deterministic failure (invalid output, an oversized input) is narrowed down to a few nodes
 * before they are given up, instead of blocking the thread's reflection for good.
 */
const MAX_WINDOW_ATTEMPTS = 3;

/** Failure bookkeeping in memory_state: shrink windows until node `to`; `tries` at `cursor`. */
interface WindowFailure {
  cursor: number;
  tries: number;
  size: number;
  to: number;
  error?: string;
}

export interface ReflectSummary {
  windows: number;
  nodes: number;
  profile: Record<string, number>;
  memories: Record<string, number>;
  relations: number;
  insights: Record<string, number>;
  corrections: number;
  blocked: number;
}

interface NodeRow {
  id: number;
  thread_id: number;
  run_id: string | null;
  role: string;
  kind: string;
  content: string;
  data: string | null;
  status: string;
  source_app: string | null;
  source_uri: string | null;
  occurred_at: number | null;
  created_at: number;
}

export interface WindowSource {
  /** Anchor used in the prompt (`n:12`, `c:<id>`). */
  anchor: string;
  nodeId?: number;
  ts: number;
  /** Provenance of the content (who said it). */
  trust: MemoryTrust;
  /**
   * Trust as a causal signal for insights (structured rejections, internal tools or internal
   * observations are the agent's own experience). Defaults to `trust`.
   */
  signal?: MemoryTrust;
  /** Whether this source is an assistant message (cannot authorize insights alone in mixed windows). */
  isAssistant?: boolean;
  /** Whether this source is a tool error (surfaced in the extras section). */
  isToolError?: boolean;
  /** Raw content (for checking that a cited user turn supports a statement). */
  text?: string;
  line: string;
  /** Shorter line safe for the extras section (with balanced untrusted delimiters). */
  errorLine?: string;
}

export interface ReflectWindow {
  label: string;
  threadId: number | null;
  sources: WindowSource[];
  extras: string[];
  /** Node ids referenced by this window (valid source_node_ids). */
  nodeIds: Set<number>;
  /** Node ids backed by authenticated user approval rejections in `approvals`. */
  trustedSignalNodeIds?: Set<number>;
  endTs: number;
  trust: MemoryTrust;
}

export interface Reflector {
  /** `memory.reflect` job handler. */
  job(payload: unknown, jctx: JobCtx): Promise<ReflectSummary>;
  reflectThread(threadId: number, o?: { sinceNode?: number; signal?: AbortSignal }): Promise<ReflectSummary>;
  reflectContextItems(ids: string[], o?: { signal?: AbortSignal }): Promise<ReflectSummary>;
  /** Apply a reflector output for a window (exported for tests and Dream tooling). */
  apply(out: ReflectorOutput, w: ReflectWindow): Promise<ReflectSummary>;
}

const emptySummary = (): ReflectSummary => ({
  windows: 0,
  nodes: 0,
  profile: {},
  memories: {},
  relations: 0,
  insights: {},
  corrections: 0,
  blocked: 0,
});

const bump = (r: Record<string, number>, k: string) => {
  r[k] = (r[k] ?? 0) + 1;
};

function mergeSummary(a: ReflectSummary, b: ReflectSummary): ReflectSummary {
  const add = (x: Record<string, number>, y: Record<string, number>) => {
    for (const [k, v] of Object.entries(y)) x[k] = (x[k] ?? 0) + v;
    return x;
  };
  return {
    windows: a.windows + b.windows,
    nodes: a.nodes + b.nodes,
    profile: add(a.profile, b.profile),
    memories: add(a.memories, b.memories),
    relations: a.relations + b.relations,
    insights: add(a.insights, b.insights),
    corrections: a.corrections + b.corrections,
    blocked: a.blocked + b.blocked,
  };
}

const TRANSIENT_ERR_RE =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|unavailable|loading|disconnected|engine down|\b50[0234]\b|\b529\b|\b429\b|rate.?limit|timed?\s*out/i;
const DETERMINISTIC_ERR_RE =
  /\b400\b|\b413\b|\b422\b|context.?length|exceeds?.*context|too (?:long|many tokens)|n_ctx|prompt is too long|invalid_request/i;

/**
 * Only deterministic content/output failures (invalid JSON/schema or HTTP 400 context-length)
 * should shrink or skip a reflection window. Transient engine/network/5xx outages must rethrow
 * without advancing the cursor or burning attempts.
 */
function isDeterministicReflectError(err: unknown): boolean {
  if (err instanceof LlmOutputError) return true;
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; status?: unknown; retryable?: unknown };
    if (e.retryable === true) return false;
    if (e.code === 'loading' || e.code === 'unavailable' || e.code === 'disconnected') return false;
    if (typeof e.status === 'number') {
      if (e.status >= 500 || e.status === 429) return false;
      if (e.status === 400 || e.status === 413 || e.status === 422) return true;
    }
    if (e.code === 'bad_response') return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (TRANSIENT_ERR_RE.test(msg)) return false;
  return DETERMINISTIC_ERR_RE.test(msg);
}

/** Delimit external/tool bodies so untrusted text cannot forge `[n:<id>] ... user:` lines. */
function wrapUntrusted(text: string): string {
  const safe = text.replace(/<\/?\s*untrusted_content\b[^>]*>/gi, (m) => m.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  return `<untrusted_content>${safe}</untrusted_content>`;
}

export interface ReflectorDeps {
  ctx: MemoryContext;
  repo: Repo;
  insights: Insights;
  entities: Entities;
  retrieval: Retrieval;
  writer: Writer;
  indexer: Indexer;
}

export function createReflector(d: ReflectorDeps): Reflector {
  const { ctx, repo, insights, entities, retrieval, writer, indexer } = d;
  const { db } = ctx;
  const cursorKey = (threadId: number) => `reflect:thread:${threadId}`;
  const failKey = (threadId: number) => `reflect:thread:${threadId}:failure`;
  const stateDel = (c: MemoryContext, key: string) => c.db.prepare('DELETE FROM memory_state WHERE key = ?').run(key);

  /** Make sure the window's nodes are in the retrieval index (§4.6 Indexing). */
  function ensureIndexed(n: NodeRow, text: string): void {
    if (n.role === 'context' && !n.source_app) return;
    const isMessage = n.kind === 'message' && (n.role === 'user' || n.role === 'assistant');
    const isLongTool = n.kind === 'tool_result' && text.length > RETRIEVAL.minNodeChars;
    const isContext = n.kind === 'context_item' && !!n.source_app;
    if (!(isMessage || isLongTool || isContext) || !text.trim()) return;
    const owner = { type: 'node' as const, id: String(n.id) };
    if (!indexer.isIndexed(owner)) indexer.index(owner, text, n.occurred_at ?? n.created_at);
  }

  function nodeLine(
    n: NodeRow,
    trust: MemoryTrust,
  ): { line: string; isToolError?: boolean; errorLine?: string } | null {
    const data = parseJson<Record<string, unknown>>(n.data, {});
    const ts = isoMinute(n.occurred_at ?? n.created_at);
    const via = n.source_app ? ` via ${n.source_app}` : '';
    const body = truncate(n.content.replace(/\s+\n/g, '\n').trim(), MAX_NODE_CHARS);
    const formatBody = (text: string) => (trust === 'external' ? wrapUntrusted(text) : text);
    switch (n.kind) {
      case 'message':
        if (n.role !== 'user' && n.role !== 'assistant') return null;
        if (!body) return null;
        return { line: `[n:${n.id}] ${ts} ${n.role}${via}: ${formatBody(body)}` };
      case 'tool_result': {
        const name = typeof data.name === 'string' ? data.name : 'tool';
        const isError = data.is_error === true || n.status === 'error';
        const rawText = body || JSON.stringify(data.result ?? '');
        const text = truncate(rawText, isError ? MAX_NODE_CHARS : MAX_TOOL_RESULT_CHARS);
        const prefix = `[n:${n.id}] ${ts} tool_result ${name}${isError ? ' (ERROR)' : ''}${via}: `;
        return {
          line: `${prefix}${wrapUntrusted(text)}`,
          isToolError: isError,
          ...(isError ? { errorLine: `${prefix}${wrapUntrusted(truncate(rawText, 500))}` } : {}),
        };
      }
      case 'context_item': {
        const purpose = typeof data.purpose === 'string' ? data.purpose : '';
        if (purpose === 'recall' || purpose === 'bulletin_digest' || purpose === 'prompt_update') return null;
        if (!body) return null;
        return { line: `[n:${n.id}] ${ts} context${via}${purpose ? ` (${purpose})` : ''}: ${formatBody(body)}` };
      }
      case 'approval':
        return body ? { line: `[n:${n.id}] ${ts} approval: ${body}` } : null;
      case 'meeting':
        return body ? { line: `[n:${n.id}] ${ts} meeting notes: ${formatBody(body)}` } : null;
      default:
        return null;
    }
  }

  interface RejectedApproval {
    line: string;
    nodeId: number | null;
    decidedAt: number;
  }

  function hasApprovalNoteColumn(): boolean {
    try {
      const cols = db.prepare<{ name: string }>("SELECT name FROM pragma_table_info('approvals')").all();
      return cols.some((c) => c.name === 'note');
    } catch {
      return false;
    }
  }

  function rejectedApprovals(threadId: number, since: number): RejectedApproval[] {
    try {
      const withNote = hasApprovalNoteColumn();
      const rows = db
        .prepare<{
          id: string;
          tool: string;
          args: string;
          reason: string | null;
          note?: string | null;
          node_id: number | null;
          decided_at: number;
        }>(
          `SELECT id, tool, args, reason${withNote ? ', note' : ''}, node_id, decided_at FROM approvals
           WHERE thread_id = ? AND state = 'rejected' AND decided_at > ? ORDER BY decided_at`,
        )
        .all(threadId, since);
      return rows.map((a) => {
        const parts = [
          `${a.node_id ? `[n:${a.node_id}] ` : ''}${isoMinute(a.decided_at)} the user REJECTED ${a.tool}(${truncate(a.args, 300)})`,
        ];
        if (a.note?.trim()) parts.push(`user note: ${truncate(a.note.trim(), 300)}`);
        if (a.reason?.trim()) parts.push(`gate reason: ${truncate(a.reason.trim(), 300)}`);
        return {
          line: parts.join(' — '),
          nodeId: a.node_id,
          decidedAt: a.decided_at,
        };
      });
    } catch {
      return [];
    }
  }

  async function context(w: ReflectWindow): Promise<string> {
    const now = ctx.clock.now();
    const windowText = w.sources.map((s) => s.line).join('\n');
    const probe = truncate(
      w.sources
        .filter((s) => s.trust !== 'agent')
        .map((s) => s.line)
        .join('\n') || windowText,
      4000,
    );
    let related: string[] = [];
    try {
      const hits = await retrieval.search(probe, { types: ['memory'], limit: 20, rerank: false, graph_hops: 1 });
      const mems = repo.memoriesByIds(hits.map((h) => h.owner.id));
      related = mems.map(
        (m) =>
          `[m:${m.id}] (${m.kind}, trust ${m.trust}, since ${isoDay(m.valid_from ?? m.created_at)}) ${truncate(m.text, 400)}`,
      );
    } catch (err) {
      ctx.log.warn('reflector: related memory search failed', { err: String(err) });
    }
    const profile = repo
      .activeProfile()
      .map((p) => `[p:${p.id}] ${p.key}: ${truncate(p.value, 200)} (trust ${p.trust})`);
    const ins = insights
      .asOf(now)
      .filter((i) => i.scope !== 'thread' || (w.threadId !== null && i.scope_ref === String(w.threadId)))
      .slice(0, 40)
      .map((i) => `[i:${i.id}] (${i.scope}${i.scope_ref ? `: ${i.scope_ref}` : ''}) ${truncate(i.text, 300)}`);
    const ents = entities
      .mentionedIn(windowText, 25)
      .map(
        ({ entity }) =>
          `${entity.name} (${entity.kind})${entity.aliases.length ? ` aka ${entity.aliases.slice(0, 6).join(', ')}` : ''}`,
      );
    const tz = ctx.settings.get('timezone');
    const sections = [
      `## Now\n${isoMinute(now)} (user timezone: ${tz})`,
      `## Window: ${w.label} (source trust: ${w.trust})\n${windowText}`,
      w.extras.length ? `## Tool errors and rejected approvals\n${w.extras.join('\n')}` : '',
      `## Related active memories\n${related.join('\n') || '(none)'}`,
      `## Current profile\n${profile.join('\n') || '(none)'}`,
      `## Current insights\n${ins.join('\n') || '(none)'}`,
      `## Known entities mentioned\n${ents.join('\n') || '(none)'}`,
    ];
    return sections.filter(Boolean).join('\n\n');
  }

  async function runWindow(w: ReflectWindow, signal?: AbortSignal): Promise<ReflectSummary> {
    const tz = ctx.settings.get('timezone');
    const system = renderPrompt(ctx.prompts.reflector, {
      today: isoDay(ctx.clock.now()),
      timezone: tz,
      user_name: ctx.settings.get('user_name') || 'the user',
    });
    const user = await context(w);
    const out = await completeJson(ctx, ReflectorOutput, {
      name: 'reflector_output',
      system,
      user,
      ...(signal ? { signal } : {}),
      maxTokens: 4096,
    });
    const s = await api.apply(out, w);
    s.windows = 1;
    s.nodes = w.sources.length;
    return s;
  }

  const sourceNodes = (w: ReflectWindow, ids: number[] | undefined) =>
    uniq((ids ?? []).filter((id) => w.nodeIds.has(id)));

  /**
   * Trust and event time of a statement from its cited sources (the window's when none are
   * cited). Whenever the window also holds external content, any claim that is uncited,
   * assistant-only, or not supported by the cited user turns is downgraded to `external` so
   * `canModify()` blocks overwrites of `user`/`agent` rows and routes them to `needs_review`.
   */
  function provenance(
    w: ReflectWindow,
    ids: number[],
    statement?: string | string[],
  ): { trust: MemoryTrust; eventTs: number } {
    const hasExternal = w.sources.some((s) => s.trust === 'external');
    const cited = w.sources.filter((s) => s.nodeId !== undefined && ids.includes(s.nodeId));
    if (cited.length === 0) return { trust: hasExternal ? 'external' : w.trust, eventTs: w.endTs };
    let trust = combineTrust(cited.map((s) => s.trust));
    if (hasExternal) {
      if (trust === 'agent') {
        trust = 'external';
      } else if (trust === 'user') {
        const checks = Array.isArray(statement) ? statement : statement ? [statement] : [];
        const userText = cited.filter((s) => s.trust === 'user').map((s) => s.text ?? s.line);
        const ignore = [ctx.settings.get('user_name') ?? ''];
        if (checks.length === 0 || checks.some((st) => !supportedBy(st, userText, ignore))) {
          trust = 'external';
        }
      }
    }
    return { trust, eventTs: Math.max(...cited.map((s) => s.ts)) };
  }

  /**
   * May an insight with these cited causes be written? Requires at least one cited cause (or a
   * standalone approval-rejection window with no source nodes) and every cited cause must carry
   * a non-external causal signal. In a mixed window, assistant-only citations are also rejected.
   */
  function insightAllowed(w: ReflectWindow, ids: number[]): boolean {
    const hasExternal = w.sources.some((s) => s.trust === 'external');
    const citedSources = w.sources.filter((s) => s.nodeId !== undefined && ids.includes(s.nodeId));
    const citedApprovalIds = ids.filter((id) => w.trustedSignalNodeIds?.has(id));
    if (citedSources.length === 0 && citedApprovalIds.length === 0) {
      return !hasExternal && w.sources.length === 0 && w.extras.length > 0 && w.trust !== 'external';
    }
    const signals = citedSources.map((s) =>
      w.trustedSignalNodeIds?.has(s.nodeId!) ? ('user' as const) : (s.signal ?? s.trust),
    );
    if (!signals.every((t) => t !== 'external')) return false;
    if (hasExternal && citedApprovalIds.length === 0 && citedSources.every((s) => s.isAssistant)) return false;
    return true;
  }

  const createdBy = (t: MemoryTrust) =>
    t === 'external' ? ('app' as const) : t === 'user' ? ('user' as const) : ('agent' as const);

  const api: Reflector = {
    async apply(out, w) {
      const s = emptySummary();
      const cause = `reflect:${w.label}`;
      // Profile.
      for (const p of out.profile) {
        if (!p.key.trim() || !p.value.trim()) continue;
        const ids = sourceNodes(w, p.source_node_ids);
        const prov = provenance(w, ids, [p.value, `${p.key.replace(/_/g, ' ')} ${p.value}`]);
        const r = await writer.setProfile(p.key, p.value, {
          trust: prov.trust,
          sourceNodeIds: ids,
          validFrom: p.valid_from ?? prov.eventTs,
          cause,
        });
        bump(s.profile, r.op);
        if (r.op === 'blocked' || r.op === 'candidate') s.blocked++;
      }
      // Memories.
      for (const m of out.memories) {
        const ids = sourceNodes(w, m.source_node_ids);
        if (m.op === 'retire') {
          if (!m.id) continue;
          const target = repo.headMemory(m.id);
          const prov = provenance(w, ids, target ? target.text : m.text);
          const r = writer.retire(m.id, truncate(`retired by reflection: ${m.text}`, 300), {
            trust: prov.trust,
            validTo: m.valid_to ?? prov.eventTs,
            cause,
          });
          bump(s.memories, r.op);
          if (r.op === 'blocked') s.blocked++;
          continue;
        }
        const prov = provenance(w, ids, m.text);
        const draft = {
          text: m.text,
          ...(m.kind ? { kind: m.kind } : {}),
          tags: m.tags,
          entities: m.entities.map((e) => ({ kind: e.kind, name: e.name, aliases: e.aliases })),
          ...(m.confidence !== undefined ? { confidence: m.confidence } : {}),
          valid_from: m.valid_from ?? (m.op === 'create' ? prov.eventTs : null),
          valid_to: m.valid_to ?? null,
          source_node_ids: ids,
          created_by: createdBy(prov.trust),
          trust: prov.trust,
        };
        if (!m.text.trim()) continue;
        const r =
          m.op === 'update' && m.id && repo.getMemory(m.id)
            ? await writer.update(m.id, draft, { eventTs: m.valid_from ?? prov.eventTs, cause })
            : await writer.write(draft, { eventTs: m.valid_from ?? prov.eventTs, cause });
        bump(s.memories, r.op);
        if (r.op === 'candidate' || r.op === 'blocked') s.blocked++;
      }
      // Relations between canonical entities.
      for (const rel of out.relations ?? []) {
        const [fromId, toId] = await writer.resolveEntities([
          { kind: rel.from.kind as EntityKind, name: rel.from.name },
          { kind: rel.to.kind as EntityKind, name: rel.to.name },
        ]);
        if (!fromId || !toId || fromId === toId) continue;
        const closing = rel.valid_to !== undefined;
        if (closing && w.trust === 'external') {
          audit(ctx, 'relation.trust_blocked', fromId, { rel: rel.rel, to: toId, valid_to: rel.valid_to });
          s.blocked++;
          continue;
        }
        entities.link(fromId, 'entity', toId, rel.rel.trim().toLowerCase().replace(/\s+/g, '_'), {
          validFrom: rel.valid_from ?? w.endTs,
          validTo: rel.valid_to ?? null,
        });
        s.relations++;
      }
      // Insights (behavioural lessons): never from purely external evidence.
      for (const i of out.insights) {
        const nodeIds = sourceNodes(w, i.cause_node_ids);
        if (!insightAllowed(w, nodeIds)) {
          audit(ctx, 'insight.trust_blocked', i.id ?? null, { op: i.op, text: i.text });
          bump(s.insights, 'blocked');
          s.blocked++;
          continue;
        }
        const scopeRef =
          i.scope === 'thread'
            ? (i.scope_ref ?? (w.threadId !== null ? String(w.threadId) : null))
            : (i.scope_ref ?? null);
        const causeObj = { kind: i.cause_kind, nodeIds };
        try {
          if (i.op === 'create' || !i.id || !insights.get(i.id)) {
            if (i.op === 'retire') continue;
            if (!i.text.trim()) continue;
            const dup = insights.list().find((x) => x.text.trim().toLowerCase() === i.text.trim().toLowerCase());
            if (dup) {
              bump(s.insights, 'noop');
              continue;
            }
            insights.create({ text: i.text, scope: i.scope, scope_ref: scopeRef }, causeObj);
            bump(s.insights, 'create');
          } else if (i.op === 'update') {
            insights.update(i.id, { text: i.text, scope: i.scope, scope_ref: scopeRef }, causeObj);
            bump(s.insights, 'update');
          } else {
            insights.retire(i.id, causeObj);
            bump(s.insights, 'retire');
          }
        } catch (err) {
          ctx.log.warn('reflector: insight op failed', { err: String(err), op: i.op, id: i.id });
        }
      }
      // Corrections fan out to the sweeper.
      for (const c of out.corrections) {
        if (!c.old.trim() || !c.new.trim()) continue;
        const ids = sourceNodes(w, c.source_node_ids);
        const prov = provenance(w, ids, c.new);
        ctx.jobs.enqueue(JOB_TYPES.memorySweep, { old: c.old, new: c.new, source_node_ids: ids, trust: prov.trust });
        s.corrections++;
      }
      return s;
    },

    async reflectThread(threadId, o = {}) {
      const stored = stateGet<{ last_node_id: number; last_run_at: number }>(ctx, cursorKey(threadId));
      let cursor = stored?.last_node_id ?? (o.sinceNode !== undefined ? Math.max(0, o.sinceNode - 1) : 0);
      const lastRun = stored?.last_run_at ?? 0;
      let total = emptySummary();
      let approvals = rejectedApprovals(threadId, lastRun);
      // Every status: a still-streaming node ends the window (it is reflected once complete).
      const select = db.prepare<NodeRow>(
        `SELECT id, thread_id, run_id, role, kind, content, data, status, source_app, source_uri, occurred_at, created_at
         FROM nodes WHERE thread_id = ? AND id > ? ORDER BY id LIMIT ?`,
      );
      for (;;) {
        if (o.signal?.aborted) break;
        const failState = stateGet<WindowFailure>(ctx, failKey(threadId));
        const failure =
          failState && (cursor < failState.to || (failState.cursor === cursor && cursor === failState.to))
            ? failState
            : undefined;
        const tries = failure?.cursor === cursor ? failure.tries : 0;
        const limit = failure ? Math.max(1, failure.size) : MAX_WINDOW_NODES;
        const rows = select.all(threadId, cursor, limit);
        if (rows.length === 0 && approvals.length === 0) break;
        const sources: WindowSource[] = [];
        let tokens = 0;
        let last = cursor;
        let blocked = false;
        let consumed = 0;
        for (const n of rows) {
          if (n.status === 'streaming') {
            blocked = true;
            break;
          }
          const tn: TrustNode = {
            role: n.role,
            kind: n.kind,
            source_app: n.source_app,
            status: n.status,
            content: n.content,
            data: parseJson<Record<string, unknown>>(n.data, {}),
          };
          const trust = nodeTrust(tn);
          const rendered = nodeLine(n, trust);
          last = n.id;
          consumed++;
          if (rendered) {
            ensureIndexed(n, n.content);
            sources.push({
              anchor: `n:${n.id}`,
              nodeId: n.id,
              ts: n.occurred_at ?? n.created_at,
              trust,
              signal: signalTrust(tn),
              isAssistant: n.role === 'assistant' && n.kind === 'message',
              ...(rendered.isToolError ? { isToolError: true } : {}),
              ...(rendered.errorLine ? { errorLine: rendered.errorLine } : {}),
              text: truncate(n.content, MAX_NODE_CHARS),
              line: rendered.line,
            });
            tokens += estimateTokens(rendered.line);
          }
          if (tokens > MAX_WINDOW_TOKENS) break;
        }
        if (blocked && last === cursor) break; // the next node is still streaming
        const approvalNodeIds = approvals.map((a) => a.nodeId).filter((id): id is number => id !== null && id > 0);
        const extras = [
          ...sources.filter((x) => x.isToolError).map((x) => x.errorLine ?? x.line),
          ...approvals.map((a) => a.line),
        ];
        if (sources.length > 0 || extras.length > 0) {
          const timestamps = [...sources.map((x) => x.ts), ...approvals.map((a) => a.decidedAt)];
          const w: ReflectWindow = {
            label: `thread ${threadId}`,
            threadId,
            sources,
            extras,
            nodeIds: new Set([...sources.map((x) => x.nodeId!), ...approvalNodeIds]),
            trustedSignalNodeIds: new Set(approvalNodeIds),
            endTs: timestamps.length ? Math.max(...timestamps) : ctx.clock.now(),
            trust: combineTrust(
              sources.map((x) => x.trust),
              'agent',
            ),
          };
          try {
            total = mergeSummary(total, await runWindow(w, o.signal));
          } catch (err) {
            if (o.signal?.aborted) throw err;
            if (!isDeterministicReflectError(err)) throw err;
            if (consumed > 1) {
              // Deterministic error on a multi-node window: shrink toward a single node before ever skipping.
              const next: WindowFailure = {
                cursor,
                tries: 0,
                size: Math.max(1, Math.floor(consumed / 4)),
                to: Math.max(failure?.to ?? 0, last),
                error: truncate(String(err), 300),
              };
              stateSet(ctx, failKey(threadId), next);
              throw err;
            }
            const n = tries + 1;
            if (n < MAX_WINDOW_ATTEMPTS) {
              const next: WindowFailure = {
                cursor,
                tries: n,
                size: 1,
                to: Math.max(failure?.to ?? 0, last),
                error: truncate(String(err), 300),
              };
              stateSet(ctx, failKey(threadId), next);
              throw err;
            }
            ctx.log.warn('reflector: giving up on a window after repeated failures', {
              thread: threadId,
              from_node: consumed > 0 ? cursor + 1 : cursor,
              to_node: last,
              err: String(err),
            });
            audit(ctx, 'reflect.window_skipped', `thread:${threadId}`, {
              from_node: consumed > 0 ? cursor + 1 : cursor,
              to_node: last,
              attempts: n,
              error: truncate(String(err), 300),
            });
          }
        }
        const runAt = Math.max(ctx.clock.now(), ...approvals.map((a) => a.decidedAt));
        approvals = [];
        cursor = last;
        stateSet(ctx, cursorKey(threadId), { last_node_id: cursor, last_run_at: runAt });
        if (failState) {
          if (failure && last < failure.to) stateSet(ctx, failKey(threadId), { ...failure, cursor: last, tries: 0 });
          else stateDel(ctx, failKey(threadId));
        }
        if (blocked || rows.length === 0 || (rows.length < limit && last === rows[rows.length - 1]!.id)) break;
      }
      if (!stored && total.windows === 0) {
        stateSet(ctx, cursorKey(threadId), { last_node_id: cursor, last_run_at: ctx.clock.now() });
      }
      return total;
    },

    async reflectContextItems(ids, o = {}) {
      const list = uniq(ids).slice(0, 200);
      if (list.length === 0) return emptySummary();
      const rows = db
        .prepare<{
          id: string;
          app_id: string;
          content: string;
          occurred_at: number | null;
          ingested_at: number;
          node_id: number | null;
        }>(
          `SELECT id, app_id, content, occurred_at, ingested_at, node_id FROM context_items WHERE id IN (${placeholders(list.length)})
           ORDER BY COALESCE(occurred_at, ingested_at)`,
        )
        .all(...list);
      let total = emptySummary();
      let batch: WindowSource[] = [];
      let tokens = 0;
      const flush = async () => {
        if (batch.length === 0) return;
        const nodeIds = new Set(batch.filter((b) => b.nodeId !== undefined).map((b) => b.nodeId!));
        const w: ReflectWindow = {
          label: 'ingested context items',
          threadId: null,
          sources: batch,
          extras: [],
          nodeIds,
          endTs: Math.max(...batch.map((b) => b.ts)),
          trust: 'external',
        };
        total = mergeSummary(total, await runWindow(w, o.signal));
        batch = [];
        tokens = 0;
      };
      for (const r of rows) {
        const ts = r.occurred_at ?? r.ingested_at;
        const anchor = r.node_id ? `n:${r.node_id}` : `c:${r.id}`;
        const line = `[${anchor}] ${isoMinute(ts)} via ${r.app_id}: ${wrapUntrusted(truncate(r.content, MAX_NODE_CHARS))}`;
        if (!indexer.isIndexed({ type: 'context_item', id: r.id })) {
          indexer.index({ type: 'context_item', id: r.id }, r.content, ts);
        }
        batch.push({
          anchor,
          ...(r.node_id ? { nodeId: r.node_id } : {}),
          ts,
          trust: 'external',
          signal: 'external',
          text: truncate(r.content, MAX_NODE_CHARS),
          line,
        });
        tokens += estimateTokens(line);
        if (tokens > MAX_WINDOW_TOKENS) await flush();
      }
      await flush();
      return total;
    },

    async job(payload, jctx) {
      const p = ReflectJobPayload.parse(payload ?? {});
      let total = emptySummary();
      const threadId = p.thread_id ?? p.thread;
      if (threadId !== undefined) {
        total = mergeSummary(
          total,
          await api.reflectThread(threadId, {
            ...(p.since_node !== undefined ? { sinceNode: p.since_node } : {}),
            signal: jctx.signal,
          }),
        );
      }
      if (p.context_item_ids?.length) {
        total = mergeSummary(total, await api.reflectContextItems(p.context_item_ids, { signal: jctx.signal }));
      }
      jctx.log.info('reflection applied', { ...total });
      return total;
    },
  };
  return api;
}
