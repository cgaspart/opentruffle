import { AGENT_LIMITS, type RecallPack, type RetrievedItem } from '@opentruffle/shared';
import type { MemoryContext } from './context.js';
import type { Retrieval } from './retrieve.js';
import { estimateTokens, isoDay, truncate } from './util.js';

/**
 * Context assembly item 8 (§4.4): memories (top 8) and history snippets (top 6) for the newest
 * user message, at most `budgetTokens`, rendered as one context node. Nodes already in the
 * thread's active context (after its last compaction summary) are excluded.
 */

const MEMORY_TYPES = new Set(['memory', 'profile', 'entity']);
const ANCHOR: Record<string, string> = {
  memory: 'm',
  profile: 'p',
  entity: 'e',
  node: 'n',
  context_item: 'c',
  attachment: 'a',
  caption: 'a',
  document: 'a',
};

export const anchorOf = (it: RetrievedItem): string => `[${ANCHOR[it.owner.type] ?? it.owner.type}:${it.owner.id}]`;

function line(it: RetrievedItem): string {
  const meta: string[] = [];
  if (MEMORY_TYPES.has(it.owner.type)) {
    if (it.kind) meta.push(it.kind);
    if (it.trust === 'external') meta.push('unverified');
  } else {
    if (it.occurred_at) meta.push(isoDay(it.occurred_at));
    if (it.citation.thread_id !== undefined) meta.push(`thread ${it.citation.thread_id}`);
    if (it.citation.app_id) meta.push(`via ${it.citation.app_id}`);
  }
  const text = truncate(it.text.replace(/\s+/g, ' ').trim(), 700);
  return `- ${anchorOf(it)}${meta.length ? ` (${meta.join(', ')})` : ''} ${text}`;
}

/** The node id after which a thread's nodes are in its active context (0 = all of them). */
export function activeContextStart(ctx: Pick<MemoryContext, 'db'>, threadId: number): number {
  const row = ctx.db
    .prepare<{ m: number | null }>(
      "SELECT MAX(covers_to) AS m FROM nodes WHERE thread_id = ? AND kind = 'summary' AND covers_to IS NOT NULL",
    )
    .get(threadId);
  return row?.m ?? 0;
}

export function renderRecall(memories: RetrievedItem[], history: RetrievedItem[]): string {
  const parts: string[] = [];
  if (memories.length) parts.push(`Recalled memories:\n${memories.map(line).join('\n')}`);
  if (history.length) parts.push(`Related history:\n${history.map(line).join('\n')}`);
  return parts.join('\n\n');
}

export async function recallFor(
  ctx: MemoryContext,
  retrieval: Retrieval,
  threadId: number,
  query: string,
  budgetTokens: number = AGENT_LIMITS.recallBudgetTokens,
): Promise<RecallPack> {
  const empty: RecallPack = { memories: [], history: [], tokens: 0, text: '', memory_ids: [] };
  if (!query.trim() || budgetTokens <= 0) return empty;
  const { items } = await retrieval.searchDetailed(
    query,
    { limit: (AGENT_LIMITS.recallMemories + AGENT_LIMITS.recallHistory) * 2 },
    { exclude: { threadId, afterNodeId: activeContextStart(ctx, threadId) } },
  );
  const memCands = items.filter((i) => MEMORY_TYPES.has(i.owner.type)).slice(0, AGENT_LIMITS.recallMemories);
  const histCands = items.filter((i) => !MEMORY_TYPES.has(i.owner.type)).slice(0, AGENT_LIMITS.recallHistory);

  // Greedy pack, best score first across both groups, within the budget (headers included).
  const headerCost = estimateTokens('Recalled memories:\nRelated history:\n');
  let used = headerCost;
  const memories: RetrievedItem[] = [];
  const history: RetrievedItem[] = [];
  for (const it of [...memCands, ...histCands].sort((a, b) => b.score - a.score)) {
    const cost = estimateTokens(line(it)) + 1;
    if (used + cost > budgetTokens) continue;
    used += cost;
    (MEMORY_TYPES.has(it.owner.type) ? memories : history).push(it);
  }
  const order = (xs: RetrievedItem[]) => xs.sort((a, b) => b.score - a.score);
  const text = renderRecall(order(memories), order(history));
  return {
    memories,
    history,
    tokens: estimateTokens(text),
    text,
    memory_ids: memories.filter((m) => m.owner.type === 'memory').map((m) => m.owner.id),
  };
}
