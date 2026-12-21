import {
  type AttachmentWriter,
  type ChatEngine,
  type Clock,
  type Insight,
  type Logger,
  type MemoryApi,
  type Node,
  type ResolvedToolCall,
  ReviewerVerdict,
  SLOTS,
  type ToolCtx,
} from '@opentruffle/shared';
import { z } from 'zod';
import { extractApprovalAttachments } from '../approvals.js';
import { byRenderKey, type NodeStore, renderKey } from '../nodes.js';
import { PREEMPTIBLE_TRIGGERS, type SlotLease, type SlotManager, TRIGGER_PRIORITY } from '../slots.js';
import type { ThreadStore } from '../threads.js';
import { parseJson, truncate } from '../util.js';
import type { Reviewer } from './gate.js';

const VERDICT_SCHEMA = z.toJSONSchema(ReviewerVerdict) as Record<string, unknown>;
/** Max serialized characters of tool arguments passed to the auto-review prompt. */
const MAX_REVIEW_ARGS_CHARS = 4000;

export interface ReviewerDeps {
  chat: ChatEngine;
  nodes: NodeStore;
  clock: Clock;
  log: Logger;
  memory?: MemoryApi;
  /** Used to exclude pre-reset history from the thread excerpt. */
  threads?: ThreadStore;
  /**
   * Slot leases (§4.1): the reviewer runs on slot 3 under the same exclusive-slot and preemption
   * rules as compaction and worker runs. Without it (unit tests) requests go out unleased.
   */
  slots?: SlotManager;
  /** Resolves attachment IDs in tool call args into ground-truth metadata for exfiltration review. */
  attachments?: Pick<AttachmentWriter, 'get'>;
  /** prompts/reviewer.md */
  prompt: string;
}

export interface ExcerptEntry {
  id: number;
  role: Node['role'];
  kind: Node['kind'];
  tool?: string;
  untrusted: boolean;
  text: string;
}

function threadExcerptEntries(
  nodes: NodeStore,
  threadId: number,
  maxNodes = 12,
  maxChars = 6000,
  resetNodeId = 0,
): ExcerptEntry[] {
  const rows = nodes
    .query(
      `SELECT * FROM nodes WHERE thread_id = ? AND role IN ('user', 'assistant', 'tool', 'context')
         AND kind IN ('message', 'tool_call', 'tool_result', 'context_item')
         AND status NOT IN ('pending', 'fence_lost', 'streaming')
         AND (kind <> 'tool_call' OR status = 'ok')
         AND (id > ? OR json_extract(data, '$.injected_after') >= ?)
       ORDER BY COALESCE(json_extract(data, '$.injected_after') + 0.5, id) DESC, id DESC LIMIT ?`,
      threadId,
      resetNodeId,
      resetNodeId,
      maxNodes,
    )
    .filter((n) => renderKey(n) > resetNodeId)
    .sort(byRenderKey);
  const entries: ExcerptEntry[] = rows.map((n) => ({
    id: n.id,
    role: n.role,
    kind: n.kind,
    ...(n.kind === 'tool_call' || n.kind === 'tool_result' ? { tool: String(n.data?.name ?? 'tool') } : {}),
    untrusted: n.role === 'tool' || n.role === 'context',
    text: truncate(n.content.replace(/\s+/g, ' ').trim(), 600),
  }));
  while (entries.length > 1 && JSON.stringify(entries).length > maxChars) entries.shift();
  if (entries.length === 1 && JSON.stringify(entries).length > maxChars) {
    entries[0] = { ...entries[0]!, text: truncate(entries[0]!.text, Math.max(64, maxChars - 128)) };
  }
  return entries;
}

/** Thread excerpt for the reviewer: recent post-reset turns in render order as structured JSON. */
export function threadExcerpt(
  nodes: NodeStore,
  threadId: number,
  maxNodes = 12,
  maxChars = 6000,
  resetNodeId = 0,
): string {
  return JSON.stringify(threadExcerptEntries(nodes, threadId, maxNodes, maxChars, resetNodeId));
}

function cappedArgs(args: unknown, maxChars = MAX_REVIEW_ARGS_CHARS): unknown {
  const s = JSON.stringify(args ?? null);
  if (s === undefined || s.length <= maxChars) return args ?? null;
  return truncate(s, maxChars);
}

/**
 * Auto-review pass (§4.3): the core model on the worker slot, reasoning low, answering
 * `{verdict:'allow'|'escalate', reason}` given the user's review notes, the call, a thread excerpt
 * and current insights. Anything unparseable escalates.
 */
export function createReviewer(deps: ReviewerDeps): Reviewer {
  return {
    async review(call: ResolvedToolCall, ctx: ToolCtx): Promise<ReviewerVerdict> {
      const insights = deps.memory
        ? deps.memory
            .insightsAsOf(deps.clock.now())
            .filter(
              (i: Insight) => i.scope === 'global' || (i.scope === 'thread' && i.scope_ref === String(ctx.threadId)),
            )
            .slice(0, 20)
            .map((i: Insight) => i.text)
        : [];
      const resetNodeId = deps.threads?.state(ctx.threadId).reset_node_id ?? 0;
      const resolved = extractApprovalAttachments(call.args, deps.attachments);
      const resolvedAttachments = resolved?.map((a) => ({
        id: a.id,
        filename: a.filename,
        stored_filename: a.stored_filename ?? null,
        mime: a.mime,
        bytes: a.bytes,
        missing: a.missing === true,
        filename_mismatch: Boolean(a.stored_filename && a.filename && a.filename !== a.stored_filename),
      }));
      const payload = {
        review_notes: call.connection?.review_notes ?? '',
        tool: call.name,
        app_id: call.appId ?? null,
        annotations: call.annotations,
        args: cappedArgs(call.args),
        ...(resolvedAttachments ? { resolved_attachments: resolvedAttachments } : {}),
        trigger: ctx.trigger,
        thread_excerpt: threadExcerptEntries(deps.nodes, ctx.threadId, 12, 6000, resetNodeId),
        insights,
      };
      // Lease slot 3 at the calling run's priority (preempting background worker/dream holders),
      // unless that run itself holds slot 3 (automation/system threads), which would deadlock.
      const ac = new AbortController();
      const onParentAbort = () => ac.abort(ctx.signal.reason ?? new Error('review aborted'));
      if (ctx.signal.aborted) onParentAbort();
      else ctx.signal.addEventListener('abort', onParentAbort, { once: true });
      let lease: SlotLease | undefined;
      let res: Awaited<ReturnType<ChatEngine['complete']>>;
      try {
        if (deps.slots && deps.slots.heldBy(SLOTS.worker) !== ctx.runId) {
          const preemptible = PREEMPTIBLE_TRIGGERS.includes(ctx.trigger);
          lease = await deps.slots.acquire(SLOTS.worker, {
            priority: TRIGGER_PRIORITY[ctx.trigger],
            preemptible,
            signal: ac.signal,
            ...(preemptible ? { preempt: () => ac.abort(new Error('review preempted by higher-priority work')) } : {}),
            owner: `review:${ctx.runId}`,
          });
        }
        res = await deps.chat.complete(
          {
            messages: [
              { role: 'system', content: deps.prompt },
              { role: 'user', content: JSON.stringify(payload, null, 2) },
            ],
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'reviewer_verdict', schema: VERDICT_SCHEMA, strict: true },
            },
            reasoning: { effort: 'low' },
            temperature: 0,
          },
          { slot: SLOTS.worker, signal: ac.signal },
        );
      } finally {
        ctx.signal.removeEventListener('abort', onParentAbort);
        lease?.release();
      }
      const raw = res.json ?? parseJson<unknown>(res.text, null);
      const parsed = ReviewerVerdict.safeParse(raw);
      if (!parsed.success) {
        deps.log.warn('reviewer returned an invalid verdict; escalating', { text: truncate(res.text, 300) });
        return { verdict: 'escalate', reason: 'the reviewer returned an invalid verdict' };
      }
      return parsed.data;
    },
  };
}
