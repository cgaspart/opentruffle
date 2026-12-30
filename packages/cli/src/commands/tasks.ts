import { ServerTaskStatus } from '@opentruffle/shared';
import { bool, type Command, intOption, requirePositional, str } from '../command.js';
import { EXIT, UsageError } from '../exit.js';
import { formatBytes, formatTime, table, truncate } from '../output.js';

export const tasksCommand: Command = {
  name: 'tasks',
  summary: 'list, inspect, approve and stop background server tasks',
  subcommands: [
    {
      name: 'list',
      aliases: ['ls'],
      summary: 'list background server tasks',
      maxPositionals: 0,
      options: {
        status: { type: 'string', value: '<status>', description: 'filter by status' },
        limit: { type: 'string', value: '<n>', description: 'maximum rows (default 30)' },
      },
      async run(ctx, args) {
        const rawStatus = str(args, 'status');
        let status: ServerTaskStatus | undefined;
        if (rawStatus !== undefined) {
          const parsed = ServerTaskStatus.safeParse(rawStatus);
          if (!parsed.success) {
            throw new UsageError(`--status must be one of ${ServerTaskStatus.options.join(', ')}`);
          }
          status = parsed.data;
        }
        const limit = intOption(args, 'limit', { min: 1, max: 200 }) ?? 30;
        const res = await ctx.client().call('GET /server-tasks', {
          query: { ...(status ? { status } : {}), limit },
        });
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        if (res.tasks.length === 0) {
          ctx.out('No server tasks.');
          return EXIT.ok;
        }
        ctx.out(
          table(
            res.tasks.map((t) => [
              t.id,
              t.status,
              t.kind,
              truncate(t.title, 36),
              truncate(t.progress_label ?? t.summary ?? '', 36),
              formatTime(t.updated_at),
            ]),
            ['ID', 'STATUS', 'KIND', 'TITLE', 'PROGRESS', 'UPDATED'],
          ),
        );
        return EXIT.ok;
      },
    },
    {
      name: 'show',
      aliases: ['status', 'get'],
      summary: 'show details, plan, steps and verification for a server task',
      maxPositionals: 1,
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<task-id>');
        const res = await ctx.client().call('GET /server-tasks/:id', { params: { id } });
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        const { task: t, steps, children, file_changes } = res;
        ctx.out(`${t.title} (${t.id})`);
        ctx.out(`Status: ${t.status}${t.progress_label ? ` — ${t.progress_label}` : ''}`);
        if (t.bytes_total) {
          ctx.out(`Transfer: ${formatBytes(t.bytes_done ?? 0)} / ${formatBytes(t.bytes_total)}`);
        }
        if (t.login_url) ctx.out(`Sign-in URL: ${t.login_url}`);
        if (t.summary) ctx.out(`Summary: ${t.summary}`);
        if (t.error) ctx.out(`Error: ${t.error}`);
        if (t.plan) {
          ctx.out(`Plan (rev ${t.plan.revision}): ${t.plan.summary}`);
          for (const op of t.plan.operations) {
            ctx.out(`  - [${op.already_satisfied ? 'skip' : op.kind}] ${op.summary}`);
          }
        }
        if (steps.length > 0) {
          ctx.out('Steps:');
          for (const s of steps) {
            ctx.out(`  - [${s.status}] ${s.title}${s.progress_text ? ` (${s.progress_text})` : ''}`);
          }
        }
        if (file_changes.length > 0) {
          ctx.out('Files changed:');
          for (const fc of file_changes) {
            ctx.out(`  - [${fc.action}${fc.undone_at ? ', undone' : ''}] ${fc.path}`);
          }
        }
        if (children.length > 0) {
          ctx.out('Subtasks:');
          for (const ch of children) {
            ctx.out(`  - ${ch.id} [${ch.status}] ${ch.title}`);
          }
        }
        return EXIT.ok;
      },
    },
    {
      name: 'start',
      summary: 'start a background server task',
      maxPositionals: 1,
      options: {
        kind: {
          type: 'string',
          value: '<kind>',
          description: 'auto, model_download, tailscale_setup, project_work, software_install or custom_command',
        },
        model: { type: 'string', value: '<query>', description: 'model family or Hugging Face repo' },
        folder: { type: 'string', value: '<path>', description: 'project folder path' },
        command: { type: 'string', value: '<cmd>', description: 'build/check or explicit command' },
      },
      async run(ctx, args) {
        const goal = requirePositional(args, 0, '<goal>');
        const kind = str(args, 'kind') as
          | 'auto'
          | 'model_download'
          | 'tailscale_setup'
          | 'project_work'
          | 'software_install'
          | 'custom_command'
          | undefined;
        const model_query = str(args, 'model');
        const project_path = str(args, 'folder');
        const command = str(args, 'command');
        const res = await ctx.client().call('POST /server-tasks', {
          body: {
            goal,
            ...(kind ? { kind } : {}),
            ...(model_query ? { model_query } : {}),
            ...(project_path ? { project_path } : {}),
            ...(command ? { command } : {}),
          },
        });
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        ctx.out(`Started server task ${res.task.id}: ${res.task.title} [${res.task.status}]`);
        return EXIT.ok;
      },
    },
    {
      name: 'approve',
      summary: 'approve a waiting server task (one decision covering its bounded plan)',
      maxPositionals: 1,
      options: {
        enable: { type: 'boolean', description: 'enable Server tasks at the same time' },
        'share-opentruffle': { type: 'boolean', description: 'also share OpenTruffle over Tailscale Serve' },
        remember: { type: 'boolean', description: 'remember this repeatable choice in Settings' },
      },
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<task-id>');
        const selected_options = bool(args, 'share-opentruffle') ? ['share_opentruffle'] : [];
        const res = await ctx.client().call('POST /server-tasks/:id/approve', {
          params: { id },
          body: {
            ...(bool(args, 'enable') ? { enable_server_tasks: true } : {}),
            ...(selected_options.length ? { selected_options } : {}),
            ...(bool(args, 'remember') ? { remember: true } : {}),
          },
        });
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        ctx.out(`Approved ${res.task.id} (${res.task.status}).`);
        return EXIT.ok;
      },
    },
    {
      name: 'reject',
      summary: 'decline a waiting server task',
      maxPositionals: 1,
      options: { note: { type: 'string', value: '<reason>', description: 'optional reason' } },
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<task-id>');
        const note = str(args, 'note');
        const res = await ctx.client().call('POST /server-tasks/:id/reject', {
          params: { id },
          body: { ...(note ? { note } : {}) },
        });
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        ctx.out(`Declined ${res.task.id} (${res.task.status}).`);
        return EXIT.ok;
      },
    },
    {
      name: 'stop',
      aliases: ['cancel'],
      summary: 'stop a server task and its subtasks',
      maxPositionals: 1,
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<task-id>');
        const res = await ctx.client().call('POST /server-tasks/:id/cancel', { params: { id } });
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        ctx.out(`Stopped ${res.task.id} (${res.task.status}).`);
        return EXIT.ok;
      },
    },
    {
      name: 'stop-all',
      summary: 'emergency stop: cancel every active server task and revoke all grants',
      maxPositionals: 0,
      async run(ctx) {
        const res = await ctx.client().call('POST /server-tasks/stop-all');
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        ctx.out(`Stopped ${res.stopped} active server task(s).`);
        return EXIT.ok;
      },
    },
    {
      name: 'undo',
      summary: 'undo file changes made by a server task (only when files still match)',
      maxPositionals: 1,
      options: { change: { type: 'string', value: '<change-id>', description: 'undo a specific file change' } },
      async run(ctx, args) {
        const id = requirePositional(args, 0, '<task-id>');
        const change_id = str(args, 'change');
        const res = await ctx.client().call('POST /server-tasks/:id/undo', {
          params: { id },
          body: { ...(change_id ? { change_id } : {}) },
        });
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        if (res.restored.length) ctx.out(`Restored: ${res.restored.join(', ')}`);
        for (const s of res.skipped) ctx.out(`Skipped ${s.path}: ${s.reason}`);
        return EXIT.ok;
      },
    },
    {
      name: 'policy',
      summary: 'show or toggle Server tasks policy',
      maxPositionals: 0,
      options: {
        enable: { type: 'boolean', description: 'enable Server tasks' },
        disable: { type: 'boolean', description: 'disable Server tasks (stops active tasks)' },
      },
      async run(ctx, args) {
        const enable = bool(args, 'enable');
        const disable = bool(args, 'disable');
        if (enable && disable) throw new UsageError('pass only one of --enable or --disable');
        const res =
          enable || disable
            ? await ctx.client().call('PUT /server-tasks/policy', { body: { enabled: enable } })
            : await ctx.client().call('GET /server-tasks/policy');
        if (ctx.json) {
          ctx.printJson(res);
          return EXIT.ok;
        }
        const p = res.policy;
        ctx.out(`Server tasks: ${p.enabled ? 'enabled' : 'disabled'} (policy v${p.policy_version})`);
        ctx.out(
          `Auto model downloads: ${p.auto_model_downloads ? 'on' : 'off'} (budget ${p.model_storage_budget_gb} GB)`,
        );
        ctx.out(`System changes: ${p.system_changes}`);
        ctx.out(`Project folders: ${p.project_folders.length ? p.project_folders.join(', ') : '(none)'}`);
        ctx.out(`Remembered rules: ${res.rules.length}`);
        return EXIT.ok;
      },
    },
  ],
};
