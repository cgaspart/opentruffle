import { BUILTIN_TOOL_ARGS, type Node, THREAD_IDS, type Tool } from '@opentruffle/shared';
import { jsonSchemaOf } from '../../dynamic-tools.js';
import { byRenderKey, type NodeStore, renderKey } from '../../nodes.js';
import type { Search } from '../../search.js';
import type { ThreadStore } from '../../threads.js';
import { truncate } from '../../util.js';

export interface HistoryToolDeps {
  nodes: NodeStore;
  threads: ThreadStore;
  search: Search;
}

/** Nodes per history_expand page. */
export const EXPAND_PAGE_SIZE = 40;
/** Max nodes history_read returns. */
export const READ_MAX_NODES = 80;

const date = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');

/** A stored node as one readable line with its anchor (tool output for the model). */
export function renderNodeLine(n: Node, max = 2000): string | null {
  const text = (s: string) => truncate(s.trim(), max);
  const head = `[n:${n.id}] ${date(n.created_at)}`;
  switch (n.kind) {
    case 'message': {
      if (n.status === 'pending') return null;
      const att = n.attachments?.length
        ? ` [attachments: ${n.attachments
            .map((a) => `${a.filename ?? '(unnamed)'} (id=${a.id}, ${a.mime}, ${a.bytes}B)`)
            .join(', ')}]`
        : '';
      return `${head} ${n.role}: ${text(n.content)}${att}`;
    }
    case 'tool_call':
      return `${head} assistant called ${String(n.data?.name ?? 'tool')}(${text(n.content)})`;
    case 'tool_result':
      return `${head} result of ${String(n.data?.name ?? 'tool')}${n.status === 'error' ? ' (error)' : ''}: ${text(n.content)}`;
    case 'context_item':
      return `${head} context${typeof n.data?.purpose === 'string' ? ` (${n.data.purpose})` : ''}: ${text(n.content)}`;
    case 'summary':
      return `${head} summary (level ${Number(n.data?.level ?? 1)}) of [n:${n.covers_from}]..[n:${n.covers_to}]: ${text(n.content)}`;
    case 'approval':
      return `${head} approval request: ${text(n.content)}`;
    default:
      return null;
  }
}

/** `history_search`, `history_read` and `history_expand` (§4.2: LCM navigation across threads). */
export function historyTools(d: HistoryToolDeps): Tool[] {
  return [
    {
      name: 'history_search',
      description:
        'Full-text search over every message in every thread (including summarised history). Returns matching messages with node anchors [n:id]; read around a hit with history_read.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.history_search),
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const a = BUILTIN_TOOL_ARGS.history_search.parse(args);
        const hits = d.search.searchText(a.query, {
          ...(a.thread !== undefined ? { thread: a.thread } : {}),
          ...(a.from !== undefined ? { from: a.from } : {}),
          ...(a.to !== undefined ? { to: a.to } : {}),
          limit: 12,
        });
        if (hits.length === 0) return { content: `No messages match "${a.query}".`, data: { hits: [] } };
        const titles = new Map<number, string>();
        const lines = hits.map((h) => {
          if (!titles.has(h.thread_id))
            titles.set(h.thread_id, d.threads.get(h.thread_id)?.title ?? `thread ${h.thread_id}`);
          const n = d.nodes.get(h.node_id);
          return `[n:${h.node_id}] (${titles.get(h.thread_id)}, thread ${h.thread_id}${n ? `, ${date(n.created_at)}, ${n.role}` : ''}) ${h.text}`;
        });
        return {
          content: `Messages matching "${a.query}":\n${lines.join('\n')}`,
          data: { hits: hits.map((h) => ({ node_id: h.node_id, thread_id: h.thread_id })) },
          citations: hits.map((h) => ({
            owner_type: 'node',
            owner_id: String(h.node_id),
            node_id: h.node_id,
            thread_id: h.thread_id,
            quote: truncate(h.text, 200, '…'),
          })),
        };
      },
    },
    {
      name: 'history_read',
      description:
        'Read the original stored messages between two node anchors (inclusive) of one thread, oldest first. Use it to see the exact text behind a summary anchor or a search hit.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.history_read),
      annotations: { readOnlyHint: true },
      execute: async (args, ctx) => {
        const a = BUILTIN_TOOL_ARGS.history_read.parse(args);
        const lo = Math.min(a.node_from, a.node_to);
        const hi = Math.max(a.node_from, a.node_to);
        const anchor = d.nodes.get(lo) ?? d.nodes.get(hi);
        const hidden = anchor?.thread_id === THREAD_IDS.private && ctx.threadId !== THREAD_IDS.private;
        if (!anchor || hidden) return { content: `Node ${lo} does not exist.`, isError: true };
        const rows = d.nodes
          .query(
            `SELECT * FROM nodes WHERE thread_id = ? AND id BETWEEN ? AND ? AND kind <> 'summary' AND status <> 'pending'
             ORDER BY id LIMIT ?`,
            anchor.thread_id,
            lo,
            hi,
            READ_MAX_NODES + 1,
          )
          .sort(byRenderKey);
        const more = rows.length > READ_MAX_NODES;
        const lines = rows
          .slice(0, READ_MAX_NODES)
          .map((n) => renderNodeLine(n))
          .filter((l): l is string => l !== null);
        if (lines.length === 0) return { content: `No messages between [n:${lo}] and [n:${hi}].` };
        const lastId = rows[Math.min(rows.length, READ_MAX_NODES) - 1]!.id;
        return {
          content: `Thread ${anchor.thread_id}, [n:${lo}]..[n:${hi}]:\n${lines.join('\n')}${more ? `\n(more: continue with history_read from ${lastId + 1})` : ''}`,
          data: { thread_id: anchor.thread_id, node_ids: rows.slice(0, READ_MAX_NODES).map((n) => n.id) },
        };
      },
    },
    {
      name: 'history_expand',
      description:
        'Expand a conversation summary back into the original messages it covers, paged (page 0 first). Nothing is ever deleted by summarisation.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.history_expand),
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const a = BUILTIN_TOOL_ARGS.history_expand.parse(args);
        const s = d.nodes.get(a.summary_id);
        if (s?.kind !== 'summary' || s.covers_from === null || s.covers_to === null) {
          return { content: `[n:${a.summary_id}] is not a summary.`, isError: true };
        }
        const from = d.nodes.get(s.covers_from);
        const to = d.nodes.get(s.covers_to);
        const minKey = from ? renderKey(from) : s.covers_from;
        const maxKey = to ? renderKey(to) : s.covers_to;
        const minFloor = Math.floor(minKey);
        const maxFloor = Math.floor(maxKey);
        const covered = d.nodes
          .query(
            `SELECT * FROM nodes WHERE thread_id = ? AND kind <> 'summary' AND status <> 'pending'
               AND (id BETWEEN ? AND ? OR json_extract(data, '$.injected_after') BETWEEN ? AND ?) ORDER BY id`,
            s.thread_id,
            minFloor,
            maxFloor,
            minFloor,
            maxFloor,
          )
          .filter((n) => {
            const k = renderKey(n);
            const geFrom = k > minKey || (k === minKey && n.id >= s.covers_from!);
            const leTo = k < maxKey || (k === maxKey && n.id <= s.covers_to!);
            return geFrom && leTo;
          })
          .sort(byRenderKey);
        const page = a.page ?? 0;
        const pages = Math.max(1, Math.ceil(covered.length / EXPAND_PAGE_SIZE));
        const slice = covered.slice(page * EXPAND_PAGE_SIZE, (page + 1) * EXPAND_PAGE_SIZE);
        if (slice.length === 0) {
          return { content: `Summary [n:${s.id}] has ${pages} page(s); page ${page} is empty.`, data: { pages } };
        }
        const lines = slice.map((n) => renderNodeLine(n)).filter((l): l is string => l !== null);
        return {
          content: `Summary [n:${s.id}] covers [n:${s.covers_from}]..[n:${s.covers_to}] — page ${page + 1} of ${pages}:\n${lines.join('\n')}${page + 1 < pages ? `\n(next: history_expand with page ${page + 1})` : ''}`,
          data: { pages, page, node_ids: slice.map((n) => n.id) },
        };
      },
    },
  ];
}
