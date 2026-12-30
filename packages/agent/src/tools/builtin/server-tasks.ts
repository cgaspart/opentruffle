import { BUILTIN_TOOL_ARGS, isOwnerOrigin, ServerTaskCreate, type Tool } from '@opentruffle/shared';
import { jsonSchemaOf } from '../../dynamic-tools.js';
import type { ServerTasks } from '../../server-tasks/coordinator.js';
import { errorMessage } from '../../util.js';

/**
 * Built-in delegation tools for Main and side chats (docs/server-tasks.md):
 * - `server_task_start`: propose a background server task (model download, Tailscale setup,
 *   project edits & checks, package/service setup, or compound subtasks). Returns immediately
 *   with the task ID so chat stays available.
 * - `server_task_status`: check progress or outcome of one or recent server tasks.
 * - `server_task_stop`: stop a running/waiting server task (and any child subtasks).
 */
export function serverTaskTools(tasks: ServerTasks): Tool[] {
  return [
    {
      name: 'server_task_start',
      description:
        'Start a background server task (model download, Tailscale, project work, software install, command).',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.server_task_start),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async execute(args, ctx) {
        try {
          const obj = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
          const extra =
            obj.options && typeof obj.options === 'object' && !Array.isArray(obj.options)
              ? (obj.options as Record<string, unknown>)
              : {};
          const { options: _ignored, ...top } = obj;
          const parsed = ServerTaskCreate.parse({ ...extra, ...top, thread_id: ctx.threadId });
          const task = tasks.proposeFromTool(parsed, {
            threadId: ctx.threadId,
            runId: ctx.runId,
            trigger: ctx.trigger,
            ...(ctx.trustedRequest ? { trustedRequest: ctx.trustedRequest } : {}),
          });
          ctx.progress(`Started background task ${task.id}`);
          return {
            content: `Started server task ${task.id} (“${task.title}”, status: ${task.status}). It is running in the background and its live card is shown in Convo.`,
            data: {
              task_id: task.id,
              kind: task.kind,
              status: task.status,
              title: task.title,
            },
          };
        } catch (err) {
          return { isError: true, content: errorMessage(err) };
        }
      },
    },
    {
      name: 'server_task_status',
      description: 'Check status of one or recent background server tasks.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.server_task_status),
      annotations: { readOnlyHint: true },
      async execute(args, ctx) {
        if (ctx.trigger !== 'user' || !isOwnerOrigin(ctx.trustedRequest?.origin)) {
          return { isError: true, content: 'Server task details are only available to the authenticated owner.' };
        }
        const { task_id } = BUILTIN_TOOL_ARGS.server_task_status.parse(args);
        if (task_id) {
          const detail = tasks.detail(task_id);
          const t = detail.task;
          const lines = [
            `Task ${t.id}: ${t.title} [${t.status}]`,
            t.progress_label ? `Progress: ${t.progress_label}` : null,
            t.summary ? `Summary: ${t.summary}` : null,
            t.error ? `Error: ${t.error}` : null,
            detail.children.length
              ? `Subtasks: ${detail.children.map((c) => `${c.title} (${c.status})`).join(', ')}`
              : null,
          ].filter(Boolean);
          return {
            content: lines.join('\n'),
            data: { task: t, steps: detail.steps, children: detail.children },
          };
        }
        const list = tasks.list({ limit: 10 });
        if (list.length === 0) return { content: 'No server tasks have been started yet.', data: { tasks: [] } };
        return {
          content: list
            .map((t) => `- ${t.id}: ${t.title} [${t.status}]${t.progress_label ? ` — ${t.progress_label}` : ''}`)
            .join('\n'),
          data: { tasks: list },
        };
      },
    },
    {
      name: 'server_task_stop',
      description: 'Stop a background server task and its subtasks.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.server_task_stop),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async execute(args, ctx) {
        const origin = ctx.trustedRequest?.origin;
        if (ctx.trigger !== 'user' || !isOwnerOrigin(origin)) {
          return { isError: true, content: 'Only the signed-in owner can stop server tasks.' };
        }
        const { task_id } = BUILTIN_TOOL_ARGS.server_task_stop.parse(args);
        try {
          const t = tasks.cancel(task_id, 'Stopped from chat', origin!.actor_id);
          return {
            content: `Server task ${t.id} is now ${t.status}.`,
            data: { task_id: t.id, status: t.status },
          };
        } catch (err) {
          return { isError: true, content: errorMessage(err) };
        }
      },
    },
  ];
}
