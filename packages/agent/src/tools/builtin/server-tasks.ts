import { BUILTIN_TOOL_ARGS, isOwnerOrigin, type Tool } from '@opentruffle/shared';
import { jsonSchemaOf } from '../../dynamic-tools.js';
import type { ServerTasks } from '../../server-tasks/coordinator.js';
import { errorMessage } from '../../util.js';

export function serverTaskTools(tasks: ServerTasks): Tool[] {
  const descriptions = {
    server_task_start:
      'Delegate a complete host request to a background agent with Bash and file access. Include the goal, constraints and paths.',
    server_task_status: 'Check a server task or list recent tasks in this conversation.',
    server_task_stop: 'Stop a background server task in this conversation.',
  };
  return (Object.keys(descriptions) as (keyof typeof descriptions)[]).map((name) => ({
    name,
    description: descriptions[name],
    inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS[name]),
    annotations: { readOnlyHint: name === 'server_task_status' },
    async execute(args, ctx) {
      const request = ctx.trustedRequest;
      if (ctx.trigger !== 'user' || !request || !isOwnerOrigin(request.origin)) {
        return { isError: true, content: 'Server tasks require an authenticated owner chat.' };
      }
      try {
        if (name === 'server_task_start') {
          const { goal } = BUILTIN_TOOL_ARGS.server_task_start.parse(args);
          const task = tasks.create({ goal, thread_id: ctx.threadId }, request.origin, request);
          return {
            content: `Server task ${task.id} is ${task.status}. The live card shows progress. You will get the result automatically. Do not poll or start it again.`,
            data: { task_id: task.id, status: task.status },
          };
        }
        const { task_id } = BUILTIN_TOOL_ARGS[name].parse(args);
        if (!task_id) {
          const recent = tasks.list({ thread_id: ctx.threadId, limit: 10 });
          return {
            content: recent.map((t) => `${t.id} ${t.status} · ${t.goal.slice(0, 120)}`).join('\n') || 'No tasks.',
          };
        }
        const task = tasks.require(task_id);
        if (task.thread_id !== ctx.threadId) return { isError: true, content: 'Task belongs to another conversation.' };
        const t = name === 'server_task_stop' ? tasks.cancel(task_id, request.origin.actor_id) : task;
        return {
          content: `Server task ${t.id} is ${t.status}. ${t.status === 'done' ? t.message : 'See the live card for details.'}`,
        };
      } catch (err) {
        return { isError: true, content: errorMessage(err) };
      }
    },
  }));
}
