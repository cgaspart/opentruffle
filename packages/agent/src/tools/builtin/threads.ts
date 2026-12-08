import { BUILTIN_TOOL_ARGS, type NodeDraft, type Tool } from '@opentruffle/shared';
import { jsonSchemaOf } from '../../dynamic-tools.js';
import type { ThreadStore } from '../../threads.js';

export interface ThreadToolDeps {
  threads: ThreadStore;
  /** AgentApi.appendNode (delivers after the target's active run when it is busy). */
  appendNode(threadId: number, node: NodeDraft): number;
}

/** `context_message` and `threads_list` (§4.2 cross-context messaging). */
export function threadTools(d: ThreadToolDeps): Tool[] {
  return [
    {
      name: 'context_message',
      description:
        "Leave a message for another thread (for example tell the Main conversation about something the user should know). It is stored there as context the assistant sees on that thread's next turn.",
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.context_message),
      annotations: { readOnlyHint: true },
      execute: async (args, ctx) => {
        const a = BUILTIN_TOOL_ARGS.context_message.parse(args);
        const target = d.threads.get(a.thread);
        if (!target) return { content: `Thread ${a.thread} does not exist. Use threads_list.`, isError: true };
        if (target.id === ctx.threadId) return { content: 'That is the current thread.', isError: true };
        const nodeId = d.appendNode(target.id, {
          role: 'context',
          kind: 'context_item',
          content: a.text,
          data: { purpose: 'context_message', from_thread_id: ctx.threadId },
        });
        return {
          content: `Delivered to ${target.title ?? `thread ${target.id}`} (thread ${target.id}) as [n:${nodeId}].`,
          data: { node_id: nodeId, thread_id: target.id },
        };
      },
    },
    {
      name: 'threads_list',
      description: 'List conversation threads (id, kind, title, unread count, last activity).',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.threads_list),
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const a = BUILTIN_TOOL_ARGS.threads_list.parse(args);
        const list = d.threads.list({ includeHidden: a.include_hidden === true });
        if (list.length === 0) return { content: 'No threads.', data: { threads: [] } };
        const lines = list.map(
          (t) =>
            `- thread ${t.id} (${t.kind}${t.hidden ? ', hidden' : ''}${t.running ? ', running' : ''}): ${t.title ?? '(untitled)'} — ${t.unread_count} unread, updated ${new Date(t.updated_at).toISOString().slice(0, 16).replace('T', ' ')}`,
        );
        return {
          content: lines.join('\n'),
          data: { threads: list.map((t) => ({ id: t.id, kind: t.kind, title: t.title })) },
        };
      },
    },
  ];
}
