import {
  type ChatEngine,
  type Clock,
  type Insight,
  type Logger,
  type MemoryApi,
  type ResolvedToolCall,
  ReviewerVerdict,
  SLOTS,
  type ToolCtx,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { NodeStore } from '../nodes.js';
import { parseJson, truncate } from '../util.js';
import type { Reviewer } from './gate.js';

const VERDICT_SCHEMA = z.toJSONSchema(ReviewerVerdict) as Record<string, unknown>;

export interface ReviewerDeps {
  chat: ChatEngine;
  nodes: NodeStore;
  clock: Clock;
  log: Logger;
  memory?: MemoryApi;
  /** prompts/reviewer.md */
  prompt: string;
}

/** Thread excerpt for the reviewer: the last few user/assistant/tool turns as plain text. */
export function threadExcerpt(nodes: NodeStore, threadId: number, maxNodes = 12, maxChars = 6000): string {
  const rows = nodes
    .query(
      `SELECT * FROM nodes WHERE thread_id = ? AND role IN ('user', 'assistant', 'tool', 'context')
         AND kind IN ('message', 'tool_call', 'tool_result', 'context_item') AND status <> 'pending'
       ORDER BY id DESC LIMIT ?`,
      threadId,
      maxNodes,
    )
    .reverse();
  const lines = rows.map((n) => {
    const who = n.kind === 'tool_call' ? `assistant→${String(n.data?.name ?? 'tool')}` : n.role;
    return `[n:${n.id}] ${who}: ${truncate(n.content.replace(/\s+/g, ' ').trim(), 600)}`;
  });
  let out = lines.join('\n');
  if (out.length > maxChars) out = out.slice(out.length - maxChars);
  return out;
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
      const payload = {
        review_notes: call.connection?.review_notes ?? '',
        tool: call.name,
        app_id: call.appId ?? null,
        annotations: call.annotations,
        args: call.args,
        trigger: ctx.trigger,
        thread_excerpt: threadExcerpt(deps.nodes, ctx.threadId),
        insights,
      };
      const res = await deps.chat.complete(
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
        { slot: SLOTS.worker, signal: ctx.signal },
      );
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
