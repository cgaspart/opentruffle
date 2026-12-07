/**
 * Fault injection (§7.2). Faults come from the `X-Mock-Fault` request header, from a scenario's
 * `fault:` field, or from faults queued programmatically (`MockLlm.injectFault`). Grammar, comma
 * separated:
 *
 *   disconnect@N   drop the connection after N streamed chunks (N=0: before any body byte)
 *   slow[@MS]      wait MS (default 250) before every streamed chunk / before a non-stream reply
 *   500 | 4xx/5xx  reply with that HTTP status and an OpenAI-style error body
 *   loading        reply 503 "Loading model" (what llama-server returns while loading weights)
 */

export const FAULT_HEADER = 'x-mock-fault';
export const DEFAULT_SLOW_MS = 250;

export type Fault =
  | { kind: 'disconnect'; after: number }
  | { kind: 'slow'; delayMs: number }
  | { kind: 'status'; status: number }
  | { kind: 'loading' };

export class FaultParseError extends Error {
  constructor(spec: string, detail: string) {
    super(`invalid fault spec "${spec}": ${detail}`);
    this.name = 'FaultParseError';
  }
}

/** Parse a fault spec; empty or undefined gives no faults. Throws FaultParseError. */
export function parseFaults(spec: string | null | undefined): Fault[] {
  if (!spec) return [];
  const out: Fault[] = [];
  for (const raw of spec.split(',')) {
    const part = raw.trim().toLowerCase();
    if (!part) continue;
    const [name, arg] = part.split('@', 2) as [string, string | undefined];
    if (name === 'disconnect') {
      const n = arg === undefined ? 0 : Number(arg);
      if (!Number.isInteger(n) || n < 0) throw new FaultParseError(spec, `disconnect@N needs N >= 0, got "${arg}"`);
      out.push({ kind: 'disconnect', after: n });
    } else if (name === 'slow') {
      const ms = arg === undefined ? DEFAULT_SLOW_MS : Number(arg);
      if (!Number.isFinite(ms) || ms < 0) throw new FaultParseError(spec, `slow@MS needs MS >= 0, got "${arg}"`);
      out.push({ kind: 'slow', delayMs: ms });
    } else if (name === 'loading') {
      out.push({ kind: 'loading' });
    } else if (/^[45]\d\d$/.test(name) && arg === undefined) {
      out.push({ kind: 'status', status: Number(name) });
    } else {
      throw new FaultParseError(spec, `unknown fault "${part}"`);
    }
  }
  return out;
}

/** The effective fault plan for one request. Later entries override earlier ones of the same kind. */
export interface FaultPlan {
  /** Reply immediately with this status (loading → 503). */
  status?: number;
  loading: boolean;
  /** Drop the connection after this many streamed chunks. */
  disconnectAfter?: number;
  /** Extra delay before each chunk. */
  slowMs: number;
}

export function planFaults(faults: readonly Fault[]): FaultPlan {
  const plan: FaultPlan = { loading: false, slowMs: 0 };
  for (const f of faults) {
    switch (f.kind) {
      case 'disconnect':
        plan.disconnectAfter = f.after;
        break;
      case 'slow':
        plan.slowMs = f.delayMs;
        break;
      case 'status':
        plan.status = f.status;
        break;
      case 'loading':
        plan.loading = true;
        break;
    }
  }
  return plan;
}

/** A queue of one-shot fault specs consumed by the next N matching requests. */
export class FaultQueue {
  private readonly queue: { spec: string; remaining: number; path?: string }[] = [];

  /** Queue `spec` for the next `times` requests (optionally only those whose path starts with `path`). */
  push(spec: string, times = 1, path?: string): void {
    parseFaults(spec); // validate eagerly
    if (!Number.isInteger(times) || times < 1) throw new RangeError(`times must be a positive integer, got ${times}`);
    this.queue.push({ spec, remaining: times, ...(path ? { path } : {}) });
  }

  /** Take the fault spec for a request to `path`, if one is queued. */
  take(path: string): string | undefined {
    const idx = this.queue.findIndex((q) => !q.path || path.startsWith(q.path));
    if (idx < 0) return undefined;
    const entry = this.queue[idx]!;
    entry.remaining -= 1;
    if (entry.remaining <= 0) this.queue.splice(idx, 1);
    return entry.spec;
  }

  clear(): void {
    this.queue.length = 0;
  }

  get size(): number {
    return this.queue.length;
  }
}
