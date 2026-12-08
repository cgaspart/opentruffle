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

const ctx = { runId: 'schedule:s1:r1:gate', threadId: THREAD_IDS.system, trigger: 'schedule' as const };

describe('self-authored tools by name', () => {
  it('a gate call with empty args runs the tool through tool_run (allowed under read_only)', async () => {
    h = await harness();
    const runs: { args: unknown; ctx: ToolCtx }[] = [];
    h.agent.registerProvider(sandboxProvider(runs));
    seedUserTool(h.db, 'prs_waiting');
    const res = await h.agent.callTool('prs_waiting', {}, ctx);
    expect(res).toMatchObject({ data: { wake: true } });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args).toEqual({ name: 'prs_waiting', args: {} });
    expect(runs[0]!.ctx).toMatchObject({ trigger: 'schedule', runId: ctx.runId });
    // The call is audited as tool_run (the gate decision for the wrapper).
    const audited = h.db.prepare<{ target: string }>("SELECT target FROM audit_log WHERE action LIKE 'tool%'").all();
    expect(audited.map((r) => r.target)).toContain('tool_run');
  });

  it('passes arguments through, and registered built-ins win over user tools', async () => {
    h = await harness();
    const runs: { args: unknown; ctx: ToolCtx }[] = [];
    h.agent.registerProvider(sandboxProvider(runs));
    seedUserTool(h.db, 'digest');
    await h.agent.callTool('digest', { since: '1d' }, ctx);
    expect(runs.at(-1)!.args).toEqual({ name: 'digest', args: { since: '1d' } });
    seedUserTool(h.db, 'threads_list');
    const list = await h.agent.callTool('threads_list', {}, ctx);
    expect('content' in list && list.content).toMatch(/thread/);
    expect(runs).toHaveLength(1);
  });

  it('disabled or unknown tools, or no sandbox, stay unknown', async () => {
    h = await harness();
    seedUserTool(h.db, 'prs_waiting');
    // Without the sandbox provider there is no tool_run to run it.
    expect(await h.agent.callTool('prs_waiting', {}, ctx)).toMatchObject({
      isError: true,
      content: 'Unknown tool "prs_waiting".',
    });
    const runs: { args: unknown; ctx: ToolCtx }[] = [];
    h.agent.registerProvider(sandboxProvider(runs));
    seedUserTool(h.db, 'paused', false);
    expect(await h.agent.callTool('paused', {}, ctx)).toMatchObject({
      isError: true,
      content: expect.stringContaining('disabled'),
    });
    expect(await h.agent.callTool('nope', {}, ctx)).toMatchObject({ isError: true, content: 'Unknown tool "nope".' });
    expect(runs).toHaveLength(0);
  });
});
