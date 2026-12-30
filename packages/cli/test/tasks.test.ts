import type { ServerTask } from '@opentruffle/shared';
import { expect, it } from 'vitest';
import { ot, startFakeCore, testEnv } from './helpers.js';

it('delegates an arbitrary goal and controls the task by ID', async () => {
  const task: ServerTask = {
    id: 'task1',
    goal: 'Check the disk',
    thread_id: 0,
    status: 'awaiting_approval',
    message: 'Waiting',
    created_at: 10,
    updated_at: 10,
  };
  const core = await startFakeCore({
    handlers: {
      'POST /server-tasks': (r) => ({
        status: 202,
        json: { task: { ...task, goal: (r.body as { goal: string }).goal } },
      }),
      'GET /server-tasks': () => ({ json: { tasks: [task] } }),
      'GET /server-tasks/:id': () => ({
        json: {
          task,
          steps: [{ id: 'one', tool: 'shell', label: 'df -h', output: 'Exit 0', failed: false, change: null }],
        },
      }),
      'POST /server-tasks/:id/approve': () => ({ json: { task: { ...task, status: 'queued' } } }),
      'POST /server-tasks/:id/answer': (r) => ({
        json: { task: { ...task, message: (r.body as { answer: string }).answer } },
      }),
      'POST /server-tasks/:id/cancel': () => ({ json: { task: { ...task, status: 'cancelled' } } }),
      'POST /server-tasks/stop-all': () => ({ json: { stopped: 2 } }),
    },
  });
  const t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
  try {
    expect((await ot(t, 'tasks', 'list')).out).toContain('Check the disk');
    expect((await ot(t, 'tasks', 'show', 'task1')).out).toContain('df -h');
    expect(JSON.parse((await ot(t, 'tasks', 'start', 'List free ports', '--json')).out).task.goal).toBe(
      'List free ports',
    );
    expect((await ot(t, 'tasks', 'approve', 'task1')).out).toContain('queued');
    expect((await ot(t, 'tasks', 'answer', 'task1', 'one', 'go ahead')).out).toContain('go ahead');
    expect((await ot(t, 'tasks', 'stop', 'task1')).out).toContain('cancelled');
    expect((await ot(t, 'tasks', 'stop-all')).out).toContain('Stopped 2');
    expect((await ot(t, 'tasks', 'policy', 'invalid')).code).not.toBe(0);
  } finally {
    await core.close();
    t.cleanup();
  }
});
