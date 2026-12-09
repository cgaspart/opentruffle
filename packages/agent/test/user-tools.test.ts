import type { SqlDb, ToolCtx } from '@opentruffle/shared';
import { THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, harness, provider, schema } from './helpers.js';

// A13 / §4.10 "tools can be scheduled": a self-authored tool resolves by its own name to
// tool_run({name, args}), so a schedule's gate_tool (called with {}) or tool action can name it.

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function seedUserTool(db: SqlDb, name: string, enabled = true): void {
  db.prepare(
    'INSERT INTO user_tools(id, name, description, input_schema, path, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)',
  ).run(`ut_${name}`, name, `${name} tool`, JSON.stringify({ type: 'object' }), `/tools/${name}`, enabled ? 1 : 0);
}

function sandboxProvider(runs: { args: unknown; ctx: ToolCtx }[]) {
  return provider('sandbox', [
    {
      name: 'tool_run',
      description: 'Run a self-authored tool',
      inputSchema: schema({ name: { type: 'string' }, args: { type: 'object', additionalProperties: true } }, ['name']),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async execute(args, ctx) {
        runs.push({ args, ctx });
        return { content: JSON.stringify({ wake: true, context: '2 PRs need review' }), data: { wake: true } };
      },
    },
  ]);
}

const userCtx = { runId: 'r1', threadId: THREAD_IDS.main, trigger: 'user' as const };
const scheduleCtx = { runId: 'schedule:s1:r1:gate', threadId: THREAD_IDS.system, trigger: 'schedule' as const };

describe('self-authored tools by name', () => {
  it('runs a user tool through tool_run on direct user turns, and gates unattended schedule/proactive triggers (CR-2, N-MD-12)', async () => {
    h = await harness();
    const runs: { args: unknown; ctx: ToolCtx }[] = [];
    h.agent.registerProvider(sandboxProvider(runs));
    seedUserTool(h.db, 'prs_waiting');
    // Unattended schedule/proactive triggers cannot silently run self-authored Python tools.
    expect(await h.agent.callTool('prs_waiting', {}, scheduleCtx)).toMatchObject({
      isError: true,
      content: 'blocked by permission (read_only)',
    });
    expect(runs).toHaveLength(0);
    h.settings.set('global_permission', 'read_write');
    expect('approval' in (await h.agent.callTool('prs_waiting', {}, scheduleCtx))).toBe(true);
    expect(runs).toHaveLength(0);
    // Direct user turns execute through tool_run and are audited as tool_run.
    h.settings.set('global_permission', 'read_only');
    const res = await h.agent.callTool('prs_waiting', {}, userCtx);
    expect(res).toMatchObject({ data: { wake: true } });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args).toEqual({ name: 'prs_waiting', args: {} });
    expect(runs[0]!.ctx).toMatchObject({ trigger: 'user', runId: userCtx.runId });
    const audited = h.db.prepare<{ target: string }>("SELECT target FROM audit_log WHERE action LIKE 'tool%'").all();
    expect(audited.map((r) => r.target)).toContain('tool_run');
  });

  it('passes arguments through, and registered built-ins win over user tools', async () => {
    h = await harness();
    const runs: { args: unknown; ctx: ToolCtx }[] = [];
    h.agent.registerProvider(sandboxProvider(runs));
    seedUserTool(h.db, 'digest');
    await h.agent.callTool('digest', { since: '1d' }, userCtx);
    expect(runs.at(-1)!.args).toEqual({ name: 'digest', args: { since: '1d' } });
    seedUserTool(h.db, 'threads_list');
    const list = await h.agent.callTool('threads_list', {}, scheduleCtx);
    expect('content' in list && list.content).toMatch(/thread/);
    expect(runs).toHaveLength(1);
  });

  it('disabled or unknown tools, or no sandbox, stay unknown', async () => {
    h = await harness();
    seedUserTool(h.db, 'prs_waiting');
    // Without the sandbox provider there is no tool_run to run it.
    expect(await h.agent.callTool('prs_waiting', {}, userCtx)).toMatchObject({
      isError: true,
      content: 'Unknown tool "prs_waiting".',
    });
    const runs: { args: unknown; ctx: ToolCtx }[] = [];
    h.agent.registerProvider(sandboxProvider(runs));
    seedUserTool(h.db, 'paused', false);
    expect(await h.agent.callTool('paused', {}, userCtx)).toMatchObject({
      isError: true,
      content: expect.stringContaining('disabled'),
    });
    expect(await h.agent.callTool('nope', {}, userCtx)).toMatchObject({
      isError: true,
      content: 'Unknown tool "nope".',
    });
    expect(runs).toHaveLength(0);
  });
});
