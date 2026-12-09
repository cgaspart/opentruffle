import type {
  GlobalPermission,
  PermissionLevel,
  ResolvedToolCall,
  RunTrigger,
  ToolAnnotations,
} from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { callAnnotations, evaluateGate, isWriteCall, paymentAmountUsd } from '../src/tools/gate.js';
import { type Harness, harness } from './helpers.js';

const app = (
  name: string,
  annotations: ToolAnnotations,
  permission: PermissionLevel = 'default',
  o: { allow_proactive_writes?: boolean; args?: unknown } = {},
): ResolvedToolCall => ({
  callId: 'c1',
  name,
  args: o.args ?? {},
  annotations,
  appId: name.split('.')[0]!,
  connection: {
    id: 'conn1',
    permission,
    allow_proactive_writes: o.allow_proactive_writes ?? false,
    review_notes: null,
  },
});

const builtin = (name: string, annotations: ToolAnnotations, args: unknown = {}): ResolvedToolCall => ({
  callId: 'c1',
  name,
  args,
  annotations,
});

const inputs = (globalPermission: GlobalPermission, autoPayUnderUsd: number | null = null) => ({
  globalPermission,
  autoPayUnderUsd,
  frontierApproval: 'policy' as const,
});

describe('permission gate decision table (§4.3)', () => {
  const read = { readOnlyHint: true };
  const write = { readOnlyHint: false };
  type Row = [string, ResolvedToolCall, RunTrigger, GlobalPermission, 'allow' | 'deny' | 'approve' | 'review'];
  const rows: Row[] = [
    // !isWrite → allow, whatever the permission
    ['read-only app tool under read_only', app('gmail.work.search', read), 'user', 'read_only', 'allow'],
    ['read-only app tool, proactive', app('gmail.work.search', read), 'proactive', 'read_only', 'allow'],
    // ALWAYS_WRITE names override readOnlyHint
    ['"send" name forces write', app('gmail.work.send_draft', read), 'user', 'read_only', 'deny'],
    ['"delete" name forces write', app('files.home.delete_file', read), 'user', 'read_write', 'allow'],
    [
      'destructive overrides readOnly',
      app('cal.me.clear', { readOnlyHint: true, destructiveHint: true }),
      'user',
      'read_only',
      'deny',
    ],
    ['missing readOnlyHint counts as write', app('notes.me.touch', {}), 'user', 'read_only', 'deny'],
    // effective permission
    ['global read_only denies writes', app('notes.me.edit', write), 'user', 'read_only', 'deny'],
    [
      'connection read_write overrides global read_only',
      app('notes.me.edit', write, 'read_write'),
      'user',
      'read_only',
      'allow',
    ],
    [
      'connection read_only overrides global read_write',
      app('notes.me.edit', write, 'read_only'),
      'user',
      'read_write',
      'deny',
    ],
    ['global read_write allows writes', app('notes.me.edit', write), 'user', 'read_write', 'allow'],
    ['auto_review goes to the reviewer', app('notes.me.edit', write, 'auto_review'), 'user', 'read_only', 'review'],
    ['global auto_review', app('notes.me.edit', write), 'card', 'auto_review', 'review'],
    // proactive/schedule writes
    ['proactive write needs approval', app('notes.me.edit', write), 'proactive', 'read_write', 'approve'],
    ['schedule write needs approval', app('notes.me.edit', write), 'schedule', 'read_write', 'approve'],
    [
      'allow_proactive_writes lets it through',
      app('notes.me.edit', write, 'default', { allow_proactive_writes: true }),
      'schedule',
      'read_write',
      'allow',
    ],
    ['read_only still denies proactive writes', app('notes.me.edit', write), 'proactive', 'read_only', 'deny'],
    // worker (meeting notes) and dream runs are unattended too
    ['worker write needs approval', app('notes.me.edit', write), 'worker', 'read_write', 'approve'],
    ['dream write needs approval', app('notes.me.edit', write), 'dream', 'read_write', 'approve'],
    ['worker read is still allowed', app('gmail.work.search', read), 'worker', 'read_write', 'allow'],
    ['mutating built-in in a worker run', builtin('memory_write', write), 'worker', 'read_write', 'approve'],
    [
      'allow_proactive_writes covers worker runs',
      app('notes.me.edit', write, 'default', { allow_proactive_writes: true }),
      'worker',
      'read_write',
      'allow',
    ],
    // payments
    [
      'payment needs approval under read_write',
      app('shop.me.checkout', { payment: true }),
      'user',
      'read_write',
      'approve',
    ],
    // built-ins (no connection)
    ['read-only built-in', builtin('history_search', read), 'user', 'read_only', 'allow'],
    ['plain built-in without hints is not gated', builtin('notify_user', {}), 'proactive', 'read_only', 'allow'],
    [
      'destructive built-in under read_only',
      builtin('browser_click', { destructiveHint: true }),
      'user',
      'read_only',
      'deny',
    ],
    [
      'destructive built-in under read_write',
      builtin('browser_click', { destructiveHint: true }),
      'user',
      'read_write',
      'allow',
    ],
    [
      'destructive built-in, proactive',
      builtin('browser_click', { destructiveHint: true }),
      'proactive',
      'read_write',
      'approve',
    ],
    ['app_install always needs approval', builtin('app_install', read), 'user', 'read_write', 'approve'],
    ['app_uninstall always needs approval', builtin('app_uninstall', read), 'user', 'read_write', 'approve'],
    ['tool_create always needs approval', builtin('tool_create', read), 'user', 'read_write', 'approve'],
  ];
  it.each(rows)('%s', (_name, call, trigger, global, expected) => {
    expect(evaluateGate(call, trigger, inputs(global)).kind).toBe(expected);
  });

  it('deny carries the model-facing reason', () => {
    expect(evaluateGate(app('notes.me.edit', write), 'user', inputs('read_only'))).toEqual({
      kind: 'deny',
      reason: 'blocked by permission (read_only)',
    });
  });

  it('auto-pay allows small USD payments only', () => {
    const pay = (args: unknown) => app('shop.me.checkout', { payment: true }, 'default', { args });
    expect(evaluateGate(pay({ amount: 4.5 }), 'user', inputs('read_write', 10)).kind).toBe('allow');
    expect(evaluateGate(pay({ amount: 10 }), 'user', inputs('read_write', 10)).kind).toBe('approve');
    expect(evaluateGate(pay({ amount: '$3.20' }), 'user', inputs('read_write', 10)).kind).toBe('allow');
    expect(evaluateGate(pay({ amount: 3, currency: 'EUR' }), 'user', inputs('read_write', 10)).kind).toBe('approve');
    expect(evaluateGate(pay({ note: 'no amount' }), 'user', inputs('read_write', 10)).kind).toBe('approve');
    expect(evaluateGate(pay({ amount: 3 }), 'user', inputs('read_write', null)).kind).toBe('approve');
    expect(evaluateGate(pay({ amount: 3 }), 'proactive', inputs('read_write', 10)).kind).toBe('approve');
    expect(paymentAmountUsd({ order: { total: 12.5 } })).toBe(12.5);
  });

  it('auto-pay reads an amount only when it is unambiguous', () => {
    const pay = (args: unknown) => app('shop.me.checkout', { payment: true }, 'default', { args });
    // a unit price with a quantity is not the total
    expect(paymentAmountUsd({ price: 5, quantity: 100 })).toBeNull();
    expect(evaluateGate(pay({ price: 5, quantity: 100 }), 'user', inputs('read_write', 10)).kind).toBe('approve');
    expect(paymentAmountUsd({ price: 5, quantity: 1 })).toBe(5);
    // negative, zero and non-finite amounts
    expect(paymentAmountUsd({ amount: -1000 })).toBeNull();
    expect(paymentAmountUsd({ order: { amount: -5 } })).toBeNull();
    expect(paymentAmountUsd({ amount: 0 })).toBeNull();
    expect(evaluateGate(pay({ amount: -1000 }), 'user', inputs('read_write', 10)).kind).toBe('approve');
    // minor units (cents) are never read as dollars
    expect(paymentAmountUsd({ amount: 500, amount_cents: 500 })).toBeNull();
    expect(paymentAmountUsd({ unit_amount: 500 })).toBeNull();
    // conflicting amounts, line items, unparseable strings
    expect(paymentAmountUsd({ amount: 3, total: 300 })).toBeNull();
    expect(paymentAmountUsd({ amount: 3, total: 3 })).toBe(3);
    expect(paymentAmountUsd({ total: 3, items: [{ sku: 'a', price: 300 }] })).toBeNull();
    expect(paymentAmountUsd({ amount: '1,000' })).toBeNull();
    expect(paymentAmountUsd({ amount: 3, currency: 'usd' })).toBe(3);
    expect(paymentAmountUsd({ amount: 3, currency: 'EUR' })).toBeNull();
    expect(paymentAmountUsd({ order: { amount: 3 }, fee: { amount: 50 } })).toBeNull();
  });

  it('ask_frontier needs approval per use unless the policy allows it', () => {
    const call = builtin('ask_frontier', { readOnlyHint: true });
    expect(evaluateGate(call, 'user', { ...inputs('read_write'), frontierApproval: 'per_use' }).kind).toBe('approve');
    expect(evaluateGate(call, 'user', inputs('read_write')).kind).toBe('allow');
  });

  it('classifies writes', () => {
    expect(isWriteCall(app('x.y.list', { readOnlyHint: true }))).toBe(false);
    expect(isWriteCall(app('x.y.transfer_funds', { readOnlyHint: true }))).toBe(true);
    expect(isWriteCall(builtin('memory_write', {}))).toBe(false);
  });

  it('gates mutating built-ins under proactive/schedule triggers while allowing Bulletin cards & notifications', () => {
    const gatedNames = [
      'schedule_create',
      'schedule_update',
      'schedule_delete',
      'reminder_create',
      'memory_write',
      'memory_update',
      'memory_retire',
      'profile_set',
      'insight_write',
      'insight_revise',
      'long_context_job',
      'tool_run',
      'browser_open',
    ];
    for (const toolName of gatedNames) {
      const c = builtin(toolName, { readOnlyHint: false, destructiveHint: false });
      expect(evaluateGate(c, 'proactive', inputs('read_only')).kind).toBe('deny');
      expect(evaluateGate(c, 'proactive', inputs('read_write')).kind).toBe('approve');
      expect(evaluateGate(c, 'schedule', inputs('read_write')).kind).toBe('approve');
    }
    // Bulletin card & notification tools stay allowed for background Bulletin runs.
    for (const safe of ['home_card_upsert', 'home_card_remove', 'notify_user']) {
      const c = builtin(safe, { readOnlyHint: false, destructiveHint: false });
      expect(evaluateGate(c, 'proactive', inputs('read_only')).kind).toBe('allow');
      expect(evaluateGate(c, 'schedule', inputs('read_only')).kind).toBe('allow');
    }
    // long_context_job also requires approval when triggered from a card.
    expect(evaluateGate(builtin('long_context_job', { readOnlyHint: false }), 'card', inputs('read_write')).kind).toBe(
      'approve',
    );
    expect(evaluateGate(builtin('long_context_job', { readOnlyHint: false }), 'user', inputs('read_only')).kind).toBe(
      'allow',
    );
  });
});

describe('createPermissionGate with the auto-review reviewer', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  const ctx = (trigger: RunTrigger = 'user') => ({
    runId: 'r1',
    threadId: 0,
    trigger,
    signal: new AbortController().signal,
    progress: () => {},
  });

  it('allows when the reviewer allows, escalates to approval otherwise, and audits both', async () => {
    h = await harness({ settings: { global_permission: 'auto_review' } });
    const call = app('notes.me.edit', { readOnlyHint: false });
    const r1 = await h.agent.gate.explain(call, ctx());
    expect(r1.decision).toBe('allow');
    expect(r1.verdict?.verdict).toBe('allow');
    const reviewReq = h.mock.requests.at(-1)!;
    expect(reviewReq.slot).toBe(3);
    expect(reviewReq.body.response_format?.type).toBe('json_schema');

    h.mock.addScenarios([
      {
        name: 'escalate',
        priority: 10,
        match: { system_contains: 'reviewer', response_format: 'json_schema' },
        steps: [{ json: { verdict: 'escalate', reason: 'new recipient' } }],
      },
    ]);
    const r2 = await h.agent.gate.check(call, ctx());
    expect(r2).toMatchObject({ approve: { tool: 'notes.me.edit', reason: 'auto-review escalated: new recipient' } });

    const rows = h.db
      .prepare<{ actor: string; action: string; details: string }>(
        'SELECT actor, action, details FROM audit_log ORDER BY id',
      )
      .all();
    expect(rows.map((r) => `${r.actor} ${r.action}`)).toEqual([
      'reviewer tool.review',
      'agent:r1 tool.permission',
      'reviewer tool.review',
      'agent:r1 tool.permission',
    ]);
    expect(JSON.parse(rows[3]!.details)).toMatchObject({ decision: 'approve', rule: 'review', connection_id: 'conn1' });
  });

  it('escalates when the reviewer output is invalid or the engine fails', async () => {
    h = await harness({ settings: { global_permission: 'auto_review' } });
    h.mock.addScenarios([
      {
        name: 'garbage',
        priority: 10,
        match: { system_contains: 'reviewer', response_format: 'json_schema' },
        steps: [{ json: { nope: true } }],
      },
    ]);
    const call = app('notes.me.edit', { readOnlyHint: false });
    const r = await h.agent.gate.explain(call, ctx());
    expect(r.verdict).toEqual({ verdict: 'escalate', reason: 'the reviewer returned an invalid verdict' });
    h.mock.injectFault('500', 1, '/v1/chat');
    const r2 = await h.agent.gate.explain(call, ctx());
    expect(typeof r2.decision === 'object' && r2.decision.approve.reason).toMatch(/review failed/);
  });
});

describe('per-call classification (Tool.classify)', () => {
  const WRITE = { readOnlyHint: false, destructiveHint: true };
  const clickTool = {
    name: 'browser_click',
    description: 'click',
    inputSchema: { type: 'object' },
    annotations: WRITE,
    classify: (args: unknown) => {
      const ref = (args as { ref?: string }).ref;
      if (ref === 'link') return { readOnlyHint: false, destructiveHint: false };
      if (ref === 'buy') return { readOnlyHint: false, destructiveHint: true, payment: true };
      return WRITE;
    },
    execute: async () => ({ content: '' }),
  };
  const call = (args: unknown): ResolvedToolCall => ({
    callId: 'c1',
    name: 'browser_click',
    args,
    // What a caller that did not classify would pass: the static annotations.
    annotations: { ...WRITE },
    tool: clickTool,
  });

  it('lets a non-destructive call through under read_only and still gates the destructive ones', () => {
    expect(evaluateGate(call({ ref: 'link' }), 'user', inputs('read_only')).kind).toBe('allow');
    expect(evaluateGate(call({ ref: 'submit' }), 'user', inputs('read_only')).kind).toBe('deny');
    expect(evaluateGate(call({ ref: 'buy' }), 'user', inputs('read_write')).kind).toBe('approve');
    expect(evaluateGate(call({ ref: 'submit' }), 'user', inputs('read_write')).kind).toBe('allow');
  });

  it('uses the static annotations when the classifier is missing or throws', () => {
    const { classify: _drop, ...plain } = clickTool;
    expect(evaluateGate({ ...call({ ref: 'link' }), tool: plain }, 'user', inputs('read_only')).kind).toBe('deny');
    const broken = {
      ...clickTool,
      classify: () => {
        throw new Error('boom');
      },
    };
    expect(callAnnotations(broken, { ref: 'link' })).toEqual(WRITE);
    expect(evaluateGate({ ...call({ ref: 'link' }), tool: broken }, 'user', inputs('read_only')).kind).toBe('deny');
  });
});
