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

/** Best-effort payment amount in USD from tool arguments; null when unknown or not USD. */
export function paymentAmountUsd(args: unknown): number | null {
  if (!args || typeof args !== 'object') return null;
  const scan = (o: Record<string, unknown>, depth: number): number | null => {
    const currency = o.currency;
    if (typeof currency === 'string' && currency.trim().toUpperCase() !== 'USD') return null;
    for (const key of ['amount_usd', 'amount', 'total', 'price', 'cost']) {
      const v = o[key];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string') {
        const m = /^\s*(?:US)?\$?\s*(\d+(?:[.,]\d{1,2})?)\s*(?:usd)?\s*$/i.exec(v);
        if (m) return Number(m[1]!.replace(',', '.'));
      }
    }
    if (depth > 0) {
      for (const v of Object.values(o)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const found = scan(v as Record<string, unknown>, depth - 1);
          if (found !== null) return found;
        }
      }
    }
    return null;
  };
  return scan(args as Record<string, unknown>, 1);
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

/**
 * The §4.3 decision table:
 * ```
 * effective = connection.permission == 'default' ? settings.global_permission : connection.permission
 * isWrite   = !readOnlyHint || destructiveHint || tool ∈ ALWAYS_WRITE
 * !isWrite                                             → allow
 * effective == read_only                               → deny
 * trigger ∈ {proactive, schedule} && !allow_proactive_writes → approve
 * effective == read_write                              → allow (payment → approve unless under auto-pay)
 * effective == auto_review                             → reviewer (allow | escalate → approve)
 * ```
 * Plus: `app_install`, `app_uninstall`, `tool_create` always need approval, and `ask_frontier`
 * does when the frontier policy is per-use.
 */
export function evaluateGate(call: ResolvedToolCall, trigger: ToolCtx['trigger'], s: GateInputs): GateRule {
  const name = bareToolName(call.name);
  if (!call.appId && (ALWAYS_APPROVE_TOOLS as string[]).includes(name)) {
    return { kind: 'approve', reason: `${name} always requires approval` };
  }
  if (!call.appId && name === 'ask_frontier' && s.frontierApproval === 'per_use') {
    return { kind: 'approve', reason: 'frontier handoff requires approval for each use' };
  }
  if (!isWriteCall(call)) return { kind: 'allow', reason: 'read-only tool' };
  const level: PermissionLevel = call.connection?.permission ?? 'default';
  const effective: GlobalPermission = level === 'default' ? s.globalPermission : level;
  if (effective === 'read_only') return { kind: 'deny', reason: 'blocked by permission (read_only)' };
  if ((trigger === 'proactive' || trigger === 'schedule') && !call.connection?.allow_proactive_writes) {
    return { kind: 'approve', reason: 'proactive writes need approval' };
  }
  if (effective === 'read_write') {
    if (call.annotations?.payment) {
      const amount = paymentAmountUsd(call.args);
      if (s.autoPayUnderUsd !== null && amount !== null && amount < s.autoPayUnderUsd) {
        return { kind: 'allow', reason: `payment of $${amount} is under the auto-pay limit` };
      }
      return { kind: 'approve', reason: 'payments need approval' };
    }
    return { kind: 'allow', reason: 'read_write' };
  }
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
    const rule = evaluateGate(call, ctx.trigger, inputs());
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
        let verdict: ReviewerVerdict;
        if (!deps.reviewer) {
          verdict = { verdict: 'escalate', reason: 'no reviewer configured' };
        } else {
          try {
            verdict = await deps.reviewer.review(call, ctx);
          } catch (err) {
            deps.log.warn('auto-review failed; escalating to the user', { tool: call.name, err });
            verdict = { verdict: 'escalate', reason: `review failed: ${(err as Error).message}` };
          }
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
