import {
  ALWAYS_APPROVE_TOOLS,
  ALWAYS_WRITE_PATTERNS,
  type Clock,
  type GlobalPermission,
  type Logger,
  type PermissionDecision,
  type PermissionGate,
  type PermissionLevel,
  type ResolvedToolCall,
  type ReviewerVerdict,
  type SettingsRepo,
  type SqlDb,
  THREAD_IDS,
  type Tool,
  type ToolAnnotations,
  type ToolCtx,
} from '@opentruffle/shared';

/** Reviewer pass for `auto_review` connections (§4.3), implemented in reviewer.ts. */
export interface Reviewer {
  review(call: ResolvedToolCall, ctx: ToolCtx): Promise<ReviewerVerdict>;
}

/** Outcome of the decision table before the reviewer runs. */
export type GateRule =
  | { kind: 'allow'; reason: string }
  | { kind: 'deny'; reason: string }
  | { kind: 'approve'; reason: string }
  | { kind: 'review'; reason: string };

export interface GateInputs {
  globalPermission: GlobalPermission;
  autoPayUnderUsd: number | null;
  frontierApproval: 'per_use' | 'policy';
}

/** The bare tool name of a qualified `<app>.<connection>.<tool>` (or the name itself). */
export function bareToolName(name: string): string {
  const parts = name.split('.');
  return parts.length >= 3 ? parts.slice(2).join('.') : name;
}

const AMOUNT_KEYS = [
  'amount_usd',
  'amount',
  'total',
  'total_usd',
  'price',
  'price_usd',
  'cost',
  'cost_usd',
  'subtotal',
  'tip',
  'fee',
  'tax',
  'shipping',
  'charge',
  'value',
  'budget',
];
/** Separate surcharges that add to (rather than restate) a base amount. */
const ADDITIVE_AMOUNT_KEYS = new Set(['tip', 'fee', 'tax', 'shipping']);
/** Multipliers: an amount next to one of these is a unit price, not the total. */
const QUANTITY_KEYS = [
  'quantity',
  'qty',
  'count',
  'units',
  'unit_count',
  'number_of_items',
  'num_items',
  'seats',
  'shares',
  'contracts',
  'lots',
  'tickets',
  'nights',
  'months',
  'days',
];
/** Currency / asset fields that must unambiguously specify USD. */
const CURRENCY_KEYS = new Set(['currency', 'currency_code', 'asset', 'unit_currency']);
/** Currency-suffixed amount fields such as `amount_eur`, `price_gbp`, `total_btc`. */
const SUFFIXED_AMOUNT_KEY =
  /^(?:amount|total|price|cost|subtotal|tip|fee|tax|shipping|charge|value|budget)_([a-z]{2,5})$/i;
/** Minor-unit fields (Stripe-style cents): the major-unit reading would be 100× too small. */
const MINOR_UNIT_KEY = /(cents|minor|^unit_amount$|_in_cents$|_minor_units?$)/i;

function amountValue(v: unknown): number | null | 'invalid' {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 'invalid';
  if (typeof v === 'string') {
    const m = /^\s*(?:US)?\$?\s*(\d+(?:\.\d{1,2})?)\s*(?:usd)?\s*$/i.exec(v);
    return m ? Number(m[1]) : 'invalid';
  }
  if (v === undefined || v === null) return null;
  return 'invalid';
}

/**
 * The payment amount in USD from tool arguments, only when it is unambiguous; null otherwise
 * (and the call then needs approval). Unambiguous means: exactly one positive, finite amount
 * anywhere in the arguments (up to four levels deep; repeated keys must agree), no quantity
 * multiplier other than 1, no line-item arrays, no minor-unit (cents) fields and no currency
 * other than USD. Real money moves on this answer, so any doubt returns null.
 */
export function paymentAmountUsd(args: unknown): number | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const amounts: number[] = [];
  let hasAdditive = false;
  let ambiguous = false;
  const scan = (o: Record<string, unknown>, depth: number): void => {
    for (const [key, v] of Object.entries(o)) {
      const k = key.toLowerCase();
      if (CURRENCY_KEYS.has(k) || /(?:^|_)currency(?:_code)?$/i.test(k)) {
        if (typeof v !== 'string' || v.trim().toUpperCase() !== 'USD') ambiguous = true;
        continue;
      }
      if (MINOR_UNIT_KEY.test(k)) {
        ambiguous = true;
        continue;
      }
      const suffixed = SUFFIXED_AMOUNT_KEY.exec(k);
      if (suffixed && suffixed[1]!.toLowerCase() !== 'usd') {
        ambiguous = true;
        continue;
      }
      if (QUANTITY_KEYS.includes(k)) {
        if (v !== 1 && v !== '1') ambiguous = true;
        continue;
      }
      if (AMOUNT_KEYS.includes(k)) {
        const n = amountValue(v);
        if (n === 'invalid') ambiguous = true;
        else if (n !== null) {
          amounts.push(n);
          if (ADDITIVE_AMOUNT_KEYS.has(k)) hasAdditive = true;
        }
        continue;
      }
      if (Array.isArray(v)) {
        // Line items, split payments, multiple recipients/items: never auto-pay.
        if (v.length > 1 || v.some((x) => x !== null && typeof x === 'object')) ambiguous = true;
        continue;
      }
      if (v && typeof v === 'object') {
        if (depth > 0) scan(v as Record<string, unknown>, depth - 1);
        else ambiguous = true;
      }
    }
  };
  scan(args as Record<string, unknown>, 4);
  if (ambiguous || amounts.length === 0) return null;
  if (hasAdditive && amounts.length > 1) return null;
  const first = amounts[0]!;
  if (amounts.some((a) => a !== first)) return null;
  if (!(first > 0) || !Number.isFinite(first)) return null;
  return first;
}

/**
 * The annotations of one call: the tool's per-call `classify(args)` (Tool contract) when it has
 * one, else its static annotations. A classifier that throws falls back to the static ones, which
 * are the conservative reading.
 */
export function callAnnotations(tool: Pick<Tool, 'annotations' | 'classify'>, args: unknown): ToolAnnotations {
  if (tool.classify) {
    try {
      const a = tool.classify(args);
      if (a && typeof a === 'object') return { ...a };
    } catch {
      // fall through to the static annotations
    }
  }
  return { ...tool.annotations };
}

/** The call with its per-call annotations applied (a no-op for tools without `classify`). */
function classified(call: ResolvedToolCall): ResolvedToolCall {
  return call.tool?.classify ? { ...call, annotations: callAnnotations(call.tool, call.args) } : call;
}

/** Read-only by their hints, yet they leave something behind (or expose persistent workspace/server-task state). */
const LEAVES_TRACE =
  /^(context_message|notify_user|ambient_set|download_attachment|browser_.*|workspace_.*|server_task_.*)$/;

/** Whether a call may run in the private chat: it only reads, and nothing of it is kept. */
export function leavesNoTrace(resolved: Pick<ResolvedToolCall, 'name' | 'args' | 'annotations' | 'appId' | 'tool'>) {
  const call = classified(resolved as ResolvedToolCall);
  return call.annotations?.readOnlyHint === true && !isWriteCall(call) && !LEAVES_TRACE.test(bareToolName(call.name));
}

/** Whether a call writes (§4.3 `isWrite`). Built-ins without a connection are gated only when destructive. */
export function isWriteCall(call: ResolvedToolCall): boolean {
  const a = call.annotations ?? {};
  if (!call.appId) return a.destructiveHint === true || a.payment === true;
  const bare = bareToolName(call.name);
  return (
    a.readOnlyHint !== true ||
    a.destructiveHint === true ||
    a.payment === true ||
    ALWAYS_WRITE_PATTERNS.some((re) => re.test(bare))
  );
}

/** Built-in tools allowed to write without approval in background Bulletin/proactive runs (cards & notifications). */
const PROACTIVE_ALLOWED_BUILTIN_WRITES = new Set(['home_card_upsert', 'home_card_remove', 'notify_user']);

/** Built-in tools that are always gated under unattended background triggers. */
const PROACTIVE_GATED_BUILTINS = new Set([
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
  'attachment_create',
  'workspace_write',
  'workspace_delete',
  'workspace_import',
  'workspace_attach',
  'tool_run',
  'tool_create',
  'app_install',
  'app_uninstall',
]);

/**
 * The §4.3 decision table:
 * ```
 * effective = connection.permission == 'default' ? settings.global_permission : connection.permission
 * isWrite   = !readOnlyHint || destructiveHint || tool ∈ ALWAYS_WRITE
 * !isWrite                                             → allow
 * effective == read_only                               → deny
 * trigger ∈ {proactive, schedule, worker, dream} && !allow_proactive_writes → approve
 * effective == read_write                              → allow (payment → approve unless under auto-pay)
 * effective == auto_review                             → reviewer (allow | escalate → approve)
 * ```
 * Plus: `app_install`, `app_uninstall`, `tool_create` always need approval, `ask_frontier`
 * does when the frontier policy is per-use, `long_context_job` requires approval outside direct
 * user turns, and unattended background triggers (`proactive`, `schedule`, `worker`, `dream`) gate built-in write
 * tools (anything with `readOnlyHint === false` or in `PROACTIVE_GATED_BUILTINS`, except the
 * explicit Bulletin card/notification tools). Annotations are the call's own when the tool
 * classifies calls (`Tool.classify`), else the tool's static ones.
 */
export function evaluateGate(resolved: ResolvedToolCall, trigger: ToolCtx['trigger'], s: GateInputs): GateRule {
  // Per-call classification (Tool.classify) replaces the static annotations for this call.
  const call = classified(resolved);
  const name = bareToolName(call.name);
  // Delegation has a separate owner decision. Never send it through account auto-review.
  if (!call.appId && ['server_task_start', 'server_task_status', 'server_task_stop'].includes(call.name)) {
    return trigger === 'user'
      ? { kind: 'allow', reason: 'server task policy' }
      : { kind: 'deny', reason: 'requires an owner chat' };
  }
  if (!call.appId && (ALWAYS_APPROVE_TOOLS as string[]).includes(name)) {
    return { kind: 'approve', reason: `${name} always requires approval` };
  }
  if (!call.appId && name === 'ask_frontier' && s.frontierApproval === 'per_use') {
    return { kind: 'approve', reason: 'frontier handoff requires approval for each use' };
  }
  if (!call.appId && name === 'long_context_job' && trigger === 'card') {
    return { kind: 'approve', reason: 'long_context_job requires approval outside a direct user turn' };
  }
  // Runs nobody is watching. `worker` runs are unattended too (meeting notes are written from a
  // transcript of whatever was said in the room), and so is `dream`.
  const isBackgroundTrigger =
    trigger === 'proactive' || trigger === 'schedule' || trigger === 'worker' || trigger === 'dream';
  const isBackgroundBuiltinWrite =
    !call.appId &&
    isBackgroundTrigger &&
    !PROACTIVE_ALLOWED_BUILTIN_WRITES.has(name) &&
    (PROACTIVE_GATED_BUILTINS.has(name) || call.annotations?.readOnlyHint === false);
  if (!isWriteCall(call) && !isBackgroundBuiltinWrite) return { kind: 'allow', reason: 'read-only tool' };
  const level: PermissionLevel = call.connection?.permission ?? 'default';
  const effective: GlobalPermission = level === 'default' ? s.globalPermission : level;
  if (effective === 'read_only') return { kind: 'deny', reason: 'blocked by permission (read_only)' };
  if (isBackgroundTrigger && !call.connection?.allow_proactive_writes) {
    return { kind: 'approve', reason: 'proactive writes need approval' };
  }
  if (call.annotations?.payment) {
    const amount = paymentAmountUsd(call.args);
    const underAutoPay = s.autoPayUnderUsd !== null && amount !== null && amount < s.autoPayUnderUsd;
    if (!underAutoPay) return { kind: 'approve', reason: 'payments need approval' };
    if (effective === 'read_write') {
      return { kind: 'allow', reason: `payment of $${amount} is under the auto-pay limit` };
    }
    return { kind: 'review', reason: 'auto_review' };
  }
  if (effective === 'read_write') return { kind: 'allow', reason: 'read_write' };
  return { kind: 'review', reason: 'auto_review' };
}

export interface GateDeps {
  db: SqlDb;
  clock: Clock;
  settings: SettingsRepo;
  log: Logger;
  reviewer?: Reviewer;
}

export interface GateResult {
  decision: PermissionDecision;
  rule: GateRule;
  verdict?: ReviewerVerdict;
}

export interface AgentGate extends PermissionGate {
  /** check() with the rule and reviewer verdict that produced the decision. */
  explain(call: ResolvedToolCall, ctx: ToolCtx): Promise<GateResult>;
}

export function audit(
  db: SqlDb,
  clock: Clock,
  e: { actor: string; action: string; target?: string | null; details?: Record<string, unknown> },
): void {
  db.prepare('INSERT INTO audit_log(ts, actor, action, target, details) VALUES (?, ?, ?, ?, ?)').run(
    clock.now(),
    e.actor,
    e.action,
    e.target ?? null,
    e.details ? JSON.stringify(e.details) : null,
  );
}

/** PermissionGate (§4.3). Every decision is written to `audit_log`. */
export function createPermissionGate(deps: GateDeps): AgentGate {
  const inputs = (): GateInputs => ({
    globalPermission: deps.settings.get('global_permission'),
    autoPayUnderUsd: deps.settings.get('auto_pay_under_usd'),
    frontierApproval: deps.settings.get('frontier').approval,
  });

  const explain = async (call: ResolvedToolCall, ctx: ToolCtx): Promise<GateResult> => {
    const rule: GateRule =
      ctx.threadId === THREAD_IDS.private && !leavesNoTrace(call)
        ? { kind: 'deny', reason: 'not available in a private chat, which can only read' }
        : evaluateGate(call, ctx.trigger, inputs());
    let result: GateResult;
    const approve = (reason: string, verdict?: ReviewerVerdict): PermissionDecision => ({
      approve: {
        tool: call.name,
        args: call.args,
        connection_id: call.connection?.id ?? null,
        card_id: ctx.cardId ?? null,
        reason,
        reviewer_verdict: verdict ?? null,
      },
    });
    switch (rule.kind) {
      case 'allow':
        result = { decision: 'allow', rule };
        break;
      case 'deny':
        result = { decision: 'deny', rule };
        break;
      case 'approve':
        result = { decision: approve(rule.reason), rule };
        break;
      case 'review': {
        if (ctx.signal.aborted) {
          throw ctx.signal.reason ?? new Error('aborted during auto-review');
        }
        let verdict: ReviewerVerdict;
        if (!deps.reviewer) {
          verdict = { verdict: 'escalate', reason: 'no reviewer configured' };
        } else {
          try {
            verdict = await deps.reviewer.review(call, ctx);
          } catch (err) {
            if (ctx.signal.aborted) throw err;
            deps.log.warn('auto-review failed; escalating to the user', { tool: call.name, err });
            verdict = { verdict: 'escalate', reason: `review failed: ${(err as Error).message}` };
          }
        }
        if (ctx.signal.aborted) {
          throw ctx.signal.reason ?? new Error('aborted during auto-review');
        }
        result =
          verdict.verdict === 'allow'
            ? { decision: 'allow', rule, verdict }
            : { decision: approve(`auto-review escalated: ${verdict.reason}`, verdict), rule, verdict };
        if (deps.reviewer) {
          audit(deps.db, deps.clock, {
            actor: 'reviewer',
            action: 'tool.review',
            target: call.name,
            details: { run_id: ctx.runId, thread_id: ctx.threadId, verdict },
          });
        }
        break;
      }
    }
    audit(deps.db, deps.clock, {
      actor: `agent:${ctx.runId}`,
      action: 'tool.permission',
      target: call.name,
      details: {
        decision: typeof result.decision === 'string' ? result.decision : 'approve',
        rule: rule.kind,
        reason: typeof result.decision === 'object' ? result.decision.approve.reason : rule.reason,
        trigger: ctx.trigger,
        thread_id: ctx.threadId,
        app_id: call.appId ?? null,
        connection_id: call.connection?.id ?? null,
        call_id: call.callId,
      },
    });
    return result;
  };

  return {
    explain,
    async check(call, ctx) {
      return (await explain(call, ctx)).decision;
    },
  };
}
