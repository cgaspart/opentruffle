import { type ServerTask, ServerTaskMode } from '@opentruffle/shared';
import { type Command, requirePositional } from '../command.js';
import type { Ctx } from '../context.js';
import { EXIT, UsageError } from '../exit.js';
import { table, truncate } from '../output.js';

function print(ctx: Ctx, res: { task: ServerTask }) {
  if (ctx.json) ctx.printJson(res);
  else ctx.out(`${res.task.id} [${res.task.status}] ${res.task.goal}\n${res.task.message}`);
  return EXIT.ok;
}

export const tasksCommand: Command = {
  name: 'tasks',
  summary: 'manage background agents with host shell and file access',
  subcommands: [
    {
      name: 'start',
      usage: '<goal>',
      summary: 'delegate a task to the server agent',
      maxPositionals: 1,
      async run(ctx, args) {
        const goal = requirePositional(args, 0, '<goal>');
        return print(ctx, await ctx.client().call('POST /server-tasks', { body: { goal } }));
      },
    },
    {
      name: 'list',
      aliases: ['ls'],
      summary: 'list recent server tasks',
      maxPositionals: 0,
      async run(ctx) {
        const res = await ctx.client().call('GET /server-tasks', { query: {} });
        if (ctx.json) ctx.printJson(res);
        else
          ctx.out(
            res.tasks.length
              ? table(
                  res.tasks.map((t) => [t.id, t.status, truncate(t.goal, 60)]),
                  ['ID', 'STATUS', 'GOAL'],
                )
              : 'No server tasks.',
          );
        return EXIT.ok;
      },
    },
    {
      name: 'show',
      aliases: ['status'],
      usage: '<id>',
      summary: 'show the goal, output, questions and file changes',
      maxPositionals: 1,
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<id>');
        const res = await ctx.client().call('GET /server-tasks/:id', { params: { id } });
        print(ctx, res);
        if (!ctx.json)
          for (const step of res.steps) {
            ctx.out(
              `${step.id}  ${step.failed ? 'Failed · ' : ''}${step.label}${step.change?.undone ? ' (undone)' : ''}\n${step.output}`,
            );
          }
        return EXIT.ok;
      },
    },
    {
      name: 'approve',
      usage: '<id>',
      summary: 'allow all commands and edits for this task',
      maxPositionals: 1,
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<id>');
        return print(ctx, await ctx.client().call('POST /server-tasks/:id/approve', { params: { id } }));
      },
    },
    {
      name: 'answer',
      usage: '<id> <question-id> <answer>',
      summary: 'answer a pending question and resume work',
      maxPositionals: 3,
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<id>');
        const question_id = requirePositional(args, 1, '<question-id>');
        const answer = requirePositional(args, 2, '<answer>');
        return print(
          ctx,
          await ctx.client().call('POST /server-tasks/:id/answer', { params: { id }, body: { question_id, answer } }),
        );
      },
    },
    {
      name: 'stop',
      aliases: ['cancel', 'reject'],
      usage: '<id>',
      summary: 'stop or decline a task',
      maxPositionals: 1,
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<id>');
        return print(ctx, await ctx.client().call('POST /server-tasks/:id/cancel', { params: { id } }));
      },
    },
    {
      name: 'stop-all',
      summary: 'stop all open server tasks',
      maxPositionals: 0,
      async run(ctx) {
        const res = await ctx.client().call('POST /server-tasks/stop-all');
        if (ctx.json) ctx.printJson(res);
        else ctx.out(`Stopped ${res.stopped} tasks.`);
        return EXIT.ok;
      },
    },
    {
      name: 'undo',
      usage: '<id> <step-id>',
      summary: 'undo one file change',
      maxPositionals: 2,
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<id>');
        const step_id = requirePositional(args, 1, '<step-id>');
        const res = await ctx.client().call('POST /server-tasks/:id/undo', { params: { id }, body: { step_id } });
        if (ctx.json) ctx.printJson(res);
        else ctx.out(`Undid file change ${step_id}.`);
        return EXIT.ok;
      },
    },
    {
      name: 'policy',
      usage: '[off|ask|auto]',
      summary: 'show or change server access. Auto allows shell commands without review.',
      maxPositionals: 1,
      async run(ctx, args) {
        const mode = args.positionals[0];
        const parsed = ServerTaskMode.optional().safeParse(mode);
        if (!parsed.success) throw new UsageError('Choose off, ask or auto.');
        const settings = parsed.data
          ? await ctx.client().call('PUT /settings', { body: { server_tasks: parsed.data } })
          : await ctx.client().call('GET /settings');
        if (ctx.json) ctx.printJson({ server_tasks: settings.server_tasks });
        else ctx.out(`Server tasks: ${settings.server_tasks}`);
        return EXIT.ok;
      },
    },
  ],
};
