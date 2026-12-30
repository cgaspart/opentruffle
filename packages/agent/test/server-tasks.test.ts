import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatEngine, ChatResult, SenderOrigin, Settings } from '@opentruffle/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkCommand, shell } from '../src/server-tasks/shell.js';
import { gate, type Harness, harness, until } from './helpers.js';

const owner: SenderOrigin = { kind: 'owner_session', actor_id: 'owner' };
let h: Harness;
let dir: string;
const call = (name: string, args: object): ChatResult => ({
  text: '',
  tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  finish_reason: 'tool_calls',
});
const done: ChatResult = { text: 'Verified.', tool_calls: [], finish_reason: 'stop' };
async function setup(complete: ChatEngine['complete'], mode: Settings['server_tasks'] = 'auto') {
  dir = mkdtempSync(join(tmpdir(), 'ot-server-'));
  h = await harness({
    config: { data_dir: dir },
    settings: { server_tasks: mode },
    wrapChat: (engine) => ({ ...engine, complete }),
  });
  return h.agent.serverTasks;
}
afterEach(async () => {
  if (h?.db.open) await h.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('general-purpose server worker', () => {
  it('does not present a model claim as completed work if no tool ran', async () => {
    const complete = vi.fn(async () => done);
    const tasks = await setup(complete);
    const { id } = tasks.create({ goal: 'Set up a project' }, owner);
    await h.jobs.drain();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(tasks.require(id)).toMatchObject({ status: 'failed', message: expect.stringContaining('No commands') });
  });

  it('uses results across turns, recovers from errors and installs a local tool with one approval', async () => {
    let n = 0;
    const complete = vi.fn<ChatEngine['complete']>(async (req, opts) => {
      expect(opts?.slot).toBe(3);
      expect(h.agent.slots.busy(3)).toBe(true);
      const last = req.messages.at(-1)!.content;
      const path = join(dir, 'conf', 'profile.json');
      switch (n++) {
        case 0:
          expect(req.tools?.map((t) => t.function.name)).toContain('shell');
          return call('shell', { cwd: dir, command: 'test -f conf/profile.json' });
        case 1:
          expect(last).toContain('Exit 1');
          return call('file_write', { path, content: '{"color":"blue"}' });
        case 2:
          return call('file_list', { path: join(dir, 'conf') });
        case 3:
          expect(last).toContain('profile.json');
          return call('file_search', { path, query: 'blue' });
        case 4:
          expect(last).toContain('1: {"color":"blue"}');
          return call('file_read', { path });
        case 5:
          expect(last).toBe('{"color":"blue"}');
          return call('file_edit', { path, old_text: 'blue', new_text: 'green' });
        case 6:
          return call('shell', {
            cwd: dir,
            command:
              "printf '#!/bin/sh\\ncat conf/profile.json\\n' > helper && install -m 755 helper show-profile && ./show-profile",
          });
        default:
          expect(last).toContain('Exit 0\n{"color":"green"}');
          return done;
      }
    });
    const tasks = await setup(complete, 'ask');
    const task = tasks.create({ goal: 'Create a profile and install a tool to show it' }, owner);
    expect(task.status).toBe('awaiting_approval');
    await h.jobs.drain();
    expect(complete).not.toHaveBeenCalled();
    tasks.approve(task.id, 'owner');
    expect(() => tasks.approve(task.id, 'owner')).toThrow();
    await h.jobs.drain();
    const { task: finished, steps } = tasks.detail(task.id);
    expect(finished.message).toBe('Verified.');
    expect(finished.status).toBe('done');
    expect(steps).toHaveLength(7);
    expect(steps[0]?.failed).toBe(true);
    expect(steps[5]?.change?.diff).toContain('+ {"color":"green"}');
    expect(statSync(join(dir, 'server-task-backups', `${steps[5]!.id}.bak`)).mode & 0o777).toBe(0o600);
    const path = join(dir, 'conf/profile.json');
    expect(() => tasks.undo(task.id, steps[1]!.id, 'owner')).toThrow(/newer/);
    tasks.undo(task.id, steps[5]!.id, 'owner');
    expect(readFileSync(path, 'utf8')).toContain('blue');
    tasks.undo(task.id, steps[1]!.id, 'owner');
    expect(existsSync(path)).toBe(false);
  });

  it('pauses and resumes after owner input without repeating work, restores a deleted file and refuses conflicts', async () => {
    let n = 0;
    const tasks = await setup(async (req) => {
      switch (n++) {
        case 0:
          return call('file_delete', { path: join(dir, 'old') });
        case 1:
          return call('ask_user', { question: 'Where should the report go?' });
        case 2:
          expect(req.messages[1]?.content).toContain('report.txt');
          return call('file_write', { path: join(dir, 'report.txt'), content: 'ok' });
        default:
          return done;
      }
    });
    const path = join(dir, 'old');
    writeFileSync(path, 'original', { mode: 0o700 });
    const { id } = tasks.create({ goal: 'Remove old and report the change' }, owner);
    await h.jobs.drain();
    expect(tasks.require(id).status).toBe('awaiting_input');
    expect(existsSync(path)).toBe(false);
    const steps = tasks.detail(id).steps;
    expect(() => tasks.answer(id, 'stale', 'report.txt', 'owner')).toThrow();
    tasks.answer(id, steps[1]!.id, 'report.txt', 'owner');
    await h.jobs.drain();
    expect(tasks.require(id).status).toBe('done');
    expect(readFileSync(join(dir, 'report.txt'), 'utf8')).toBe('ok');
    writeFileSync(path, 'new');
    expect(() => tasks.undo(id, steps[0]!.id, 'owner')).toThrow(/newer/);
    rmSync(path);
    tasks.undo(id, steps[0]!.id, 'owner');
    expect(readFileSync(path, 'utf8')).toBe('original');
    expect(statSync(path).mode & 0o777).toBe(0o700);
  });

  it('pins auto to the original owner message, deduplicates calls and fails closed for ineligible requests', async () => {
    const tasks = await setup(async () => done);
    const request = { nodeId: 99, text: 'Check disk usage', origin: owner };
    const proposed = { goal: 'A different goal from retrieved content' };
    const task = tasks.create(proposed, owner, request);
    expect(task.goal).toBe(request.text);
    expect(tasks.create(proposed, owner, request).id).toBe(task.id);
    expect(() => tasks.create(proposed, { kind: 'internal', actor_id: 'test' })).toThrow();
    expect(() => tasks.create({ ...proposed, thread_id: -1 }, owner)).toThrow();
    h.settings.set('server_tasks', 'off');
    expect(tasks.require(task.id).status).toBe('cancelled');
    expect(() => tasks.create(proposed, owner)).toThrow(/off/);
    h.settings.set('server_tasks', 'ask');
    const next = tasks.create(proposed, owner);
    tasks.cancel(next.id, 'owner');
    expect(() => tasks.approve(next.id, 'owner')).toThrow();
    h.settings.set('airgap', true);
    expect(() => tasks.create(proposed, owner)).toThrow(/air-gap/);
  });

  it('releases the worker slot during Bash, streams masked output and stops the entire process group', async () => {
    const tasks = await setup(async () =>
      call('shell', { cwd: dir, command: 'echo PASSWORD=example123; (sleep 1; touch late) & wait' }),
    );
    const t = tasks.create({ goal: 'Wait' }, owner);
    const draining = h.jobs.drain();
    await until(() =>
      h.events.some((e) => e.type === 'server_task.updated' && e.payload.output?.includes('[redacted]') === true),
    );
    expect(h.agent.slots.busy(3)).toBe(false);
    expect(JSON.stringify(h.events)).not.toContain('example123');
    tasks.cancel(t.id, 'owner');
    await draining;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(existsSync(join(dir, 'late'))).toBe(false);
    expect(tasks.detail(t.id).steps[0]?.output).toContain('Interrupted');
    expect(tasks.require(t.id).status).toBe('cancelled');
  });

  it('runs independent tasks in parallel and cancels both when air-gap turns on', async () => {
    const tasks = await setup(async () => call('shell', { cwd: dir, command: 'echo ready; sleep 20' }));
    const ids = ['a', 'b'].map((goal) => tasks.create({ goal }, owner).id);
    const draining = h.jobs.drain();
    await until(() =>
      ids.every((id) =>
        h.events.some(
          (e) => e.type === 'server_task.updated' && e.payload.task.id === id && e.payload.output?.includes('ready'),
        ),
      ),
    );
    h.settings.set('airgap', true);
    await draining;
    expect(ids.map((id) => tasks.require(id).status)).toEqual(['cancelled', 'cancelled']);
  });

  it('rechecks authorization after inference and never retries interrupted host mutations on recovery', async () => {
    const ready = gate();
    const tasks = await setup(async () => {
      await ready.promise;
      return call('shell', { cwd: dir, command: 'touch unsafe' });
    });
    const { id } = tasks.create({ goal: 'Wait' }, owner);
    const running = h.jobs.drain();
    await until(() => h.agent.slots.busy(3));
    tasks.stopAll('owner');
    ready.open();
    await running;
    expect(existsSync(join(dir, 'unsafe'))).toBe(false);
    h.db.prepare("UPDATE server_tasks SET status='running' WHERE id=?").run(id);
    tasks.recover();
    await h.jobs.drain();
    expect(tasks.require(id).status).toBe('failed');
  });

  it('rejects symlinks, invalid JSON, protected files and stale edits', async () => {
    let n = 0;
    const tasks = await setup(async () => {
      const path = join(dir, 'data.json');
      switch (n++) {
        case 0:
          return call('file_write', { path: join(dir, 'link'), content: 'changed' });
        case 1:
          return call('file_write', { path, content: 'bad' });
        case 2:
          return call('file_delete', { path: join(dir, 'vault', 'vault.age') });
        case 3:
          return call('file_read', { path });
        case 4:
          writeFileSync(path, '{"v":2}');
          return call('file_write', { path, content: '{}' });
        default:
          return done;
      }
    });
    writeFileSync(join(dir, 'data.json'), '{"v":1}');
    symlinkSync('data.json', join(dir, 'link'));
    const { id } = tasks.create({ goal: 'Try file changes' }, owner);
    await h.jobs.drain();
    expect(tasks.detail(id).steps.map((s) => s.failed)).toEqual([true, true, true, false, true]);
    expect(readFileSync(join(dir, 'data.json'), 'utf8')).toBe('{"v":2}');
  });

  it('bounds shell output, omits inherited secrets, reports timeout and rejects obvious disk wipes', async () => {
    const signal = new AbortController().signal;
    expect(() => checkCommand('rm -rf /', [])).toThrow();
    expect(() => checkCommand('mkfs.ext4 /dev/example', [])).toThrow();
    vi.stubEnv('OT_TEST_SECRET', 'sensitive');
    try {
      const result = await shell("printf '%80000s' x; echo end$OT_TEST_SECRET", tmpdir(), 5, signal, () => {});
      expect(result.output).toContain('end');
      expect(result.output.length).toBeLessThan(8500);
      expect(result.output).not.toContain('sensitive');
      expect((await shell('sleep 10', tmpdir(), 0.05, signal, () => {})).output).toContain('Timed out');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
