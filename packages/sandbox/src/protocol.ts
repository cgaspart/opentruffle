// ---------------------------------------------------------------------------
// The sandbox RPC protocol (§4.10): newline-delimited JSON over the sandbox process's stdio.
// Mirrored by src/python/ot/__init__.py and src/python/ot_runner.py.
//
//   core → sandbox (stdin):  one StartMessage, then one ResponseMessage per request
//   sandbox → core (stdout): RequestMessage | ProgressMessage | LogMessage, then one ResultMessage
//
// The channel is private to one invocation (the container's stdio), so it needs no token and no
// network: it works with `--network none` in air-gap mode, and nothing else on the podman
// network can reach it.
// ---------------------------------------------------------------------------

/** Context the tool sees as `ot.context`. */
export interface InvocationContext {
  tool: string;
  trigger: string;
  run_id: string;
  thread_id: number;
}

export type StartMessage =
  | {
      type: 'start';
      mode: 'run';
      args: Record<string, unknown>;
      context: InvocationContext;
      /** The runner's own alarm (seconds); core also kills the process at its deadline. */
      deadline_s: number;
    }
  | { type: 'start'; mode: 'check'; code: string };

export type RpcMethod =
  | 'call_tool'
  | 'notify'
  | 'submit_context'
  | 'attachment.put'
  | 'attachment.put_workspace'
  | 'attachment.stage'
  | 'kv.get'
  | 'kv.set'
  | 'kv.delete'
  | 'kv.keys';

export interface RequestMessage {
  type: 'request';
  id: number;
  method: string;
  params: unknown;
}

export interface ResponseMessage {
  type: 'response';
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface ProgressMessage {
  type: 'progress';
  msg: string;
}

export interface LogMessage {
  type: 'log';
  level?: string;
  msg: string;
}

export interface SandboxErrorInfo {
  type: string;
  message: string;
  traceback?: string;
  /** Set when the tool stopped on an unhandled `ot.ApprovalRequired`. */
  approval_id?: string;
  tool?: string;
  reason?: string | null;
}

export type ResultMessage =
  | { type: 'result'; ok: true; value: unknown }
  | { type: 'result'; ok: false; error: SandboxErrorInfo };

export type OutboundMessage = RequestMessage | ProgressMessage | LogMessage | ResultMessage;

/** Result of `check` mode. */
export type CheckOutcome = { ok: true } | { ok: false; error: string };

export function parseOutbound(line: string): OutboundMessage | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const m = v as Record<string, unknown>;
  switch (m.type) {
    case 'request':
      return typeof m.id === 'number' && typeof m.method === 'string'
        ? { type: 'request', id: m.id, method: m.method, params: m.params ?? {} }
        : null;
    case 'progress':
      return { type: 'progress', msg: String(m.msg ?? '') };
    case 'log':
      return { type: 'log', msg: String(m.msg ?? ''), ...(typeof m.level === 'string' ? { level: m.level } : {}) };
    case 'result':
      if (m.ok === true) return { type: 'result', ok: true, value: m.value ?? null };
      if (m.ok === false && m.error && typeof m.error === 'object') {
        const e = m.error as Record<string, unknown>;
        return {
          type: 'result',
          ok: false,
          error: {
            type: String(e.type ?? 'Error'),
            message: String(e.message ?? ''),
            ...(typeof e.traceback === 'string' ? { traceback: e.traceback } : {}),
            ...(typeof e.approval_id === 'string' ? { approval_id: e.approval_id } : {}),
            ...(typeof e.tool === 'string' ? { tool: e.tool } : {}),
            ...(typeof e.reason === 'string' || e.reason === null ? { reason: e.reason as string | null } : {}),
          },
        };
      }
      return null;
    default:
      return null;
  }
}
