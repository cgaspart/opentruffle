import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type Clock,
  type InstallSession,
  type JsonObject,
  type Logger,
  NODE_ROLE_BY_KIND,
  type Node,
  type SqlDb,
  THREAD_IDS,
  type ToolResult,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { NodeStore } from './nodes.js';
import type { ThreadStore } from './threads.js';

// ---------------------------------------------------------------------------
// Pending user actions in Convo (§1.2 C5, Truffle: "setup, OAuth and action nodes set
// pending_user_response; it tells you in Convo when an app needs sign-in").
//
// Contract gap: shared NodeKind has no `setup`/`oauth` kind and ActionNodeData has no field for
// what the user has to do. A prompt is therefore an `action` node (role `event`) whose data carries
// a `user_action` object, with `pending_user_response` set until it is resolved. Tools request one
// by returning `data.user_action` (apps' `app_install` and app tools whose connection needs a new
// sign-in); apps reports how install sessions end through the composition root (AppsConvoPort).
// ---------------------------------------------------------------------------

/** Key of the request on a tool result's `data` and on the action node's `data`. */
export const USER_ACTION_KEY = 'user_action';

/** `setup`: an app install waits for the user (form, files, welcome); `oauth`: a sign-in. */
export const UserActionType = z.enum(['setup', 'oauth']);
export type UserActionType = z.infer<typeof UserActionType>;

export const UserActionRequest = z.object({
  type: UserActionType,
  app_id: z.string().min(1),
  app_name: z.string().min(1),
  /** The connection being set up or signed in again. */
  connection_id: z.string().min(1).nullable().default(null),
  /** The install session waiting for the user (`GET /apps/install/:session`); null for a sign-in. */
  install_session_id: z.string().min(1).nullable().default(null),
  /** InstallPrompt type the session waits on (form, oauth, device_code, browser_login, files). */
  prompt_type: z.string().nullable().default(null),
  /** What `app_install` was asked to install, so the PWA can start over after the session expired. */
  source: z.string().min(1).optional(),
  title: z.string().min(1).max(200),
  detail: z.string().max(2000).optional(),
});
export type UserActionRequest = z.input<typeof UserActionRequest>;
export type UserActionRequestParsed = z.infer<typeof UserActionRequest>;

export const UserActionState = z.enum(['pending', 'done', 'cancelled', 'error', 'superseded']);
export type UserActionState = z.infer<typeof UserActionState>;

/** `data.user_action` as stored on the node. */
export const UserActionData = UserActionRequest.extend({
  state: UserActionState,
  resolved_at: z.number().int().optional(),
  error: z.string().optional(),
});
export type UserActionData = z.infer<typeof UserActionData>;

/** The request a tool result carries, or null (absent or malformed). */
export function userActionOf(data: unknown): UserActionRequestParsed | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const raw = (data as Record<string, unknown>)[USER_ACTION_KEY];
  if (raw === undefined) return null;
  const p = UserActionRequest.safeParse(raw);
  return p.success ? p.data : null;
}

/** Status line shown on the chip while the prompt waits. */
export function waitingText(r: Pick<UserActionRequestParsed, 'type' | 'app_name' | 'detail'>): string {
  if (r.detail) return r.detail;
  return r.type === 'oauth' ? `Waiting for you to sign in to ${r.app_name}` : `Waiting for you to finish ${r.app_name}`;
}

const RESOLVED_TEXT: Record<Exclude<UserActionState, 'pending'>, string> = {
  done: 'Connected',
  cancelled: 'Cancelled',
  error: 'Failed',
  superseded: 'Asked again below',
};

/** Which pending prompts an outcome applies to (every given field must match). */
export interface UserActionMatch {
  installSessionId?: string;
  connectionId?: string;
  appId?: string;
  type?: UserActionType;
  threadId?: number;
  /**
   * Only prompts that wait on no install session. A prompt tied to a session is settled by that
   * session's own end (`installEnded`, which also covers expiry), never by another session or
   * connection finishing for the same app while it still waits for the user.
   */
  sessionless?: boolean;
}

/** A tool call in progress whose result Convo shows in `threadId` (its chip or a prompt after it). */
interface CallScope {
  threadId: number;
  /** Sign-in prompts for Main raised while the call ran; the call's result shows them instead. */
  deferred: UserActionRequestParsed[];
  open: boolean;
}

export interface UserActionOutcome {
  state: Exclude<UserActionState, 'pending'>;
  error?: string | null;
}

/**
 * Pending user-action prompts. Implements the AppsConvoPort apps calls through the composition
 * root (`installEnded`, `needsSignIn`, `signedIn`, `removed`), so a prompt stops waiting whether the user
 * finishes it inline, in Settings → Apps or from the Home sign-in card.
 */
export class UserActions {
  private readonly calls = new AsyncLocalStorage<CallScope | undefined>();

  constructor(private readonly d: { db: SqlDb; nodes: NodeStore; threads: ThreadStore; clock: Clock; log: Logger }) {}

  /**
   * Run a tool call whose result Convo shows in `threadId` (a run's action chip, or the prompt
   * after an approved call); null for a call whose result goes back to code (AgentApi.callTool).
   * When the call itself trips A5 in Main, the sign-in prompt is not posted as a separate node
   * (it would land after the run's chip, split its reply and ask twice): the call's result
   * carries it, merged in here when the tool did not add it itself.
   */
  async runCall(threadId: number | null, fn: () => Promise<ToolResult>): Promise<ToolResult> {
    if (threadId === null) return this.calls.run(undefined, fn);
    const scope: CallScope = { threadId, deferred: [], open: true };
    let result: ToolResult;
    try {
      result = await this.calls.run(scope, fn);
    } finally {
      scope.open = false;
    }
    let carried = userActionOf(result.data);
    for (const req of scope.deferred) {
      if (carried && carried.connection_id === req.connection_id) continue;
      if (!carried) {
        result = withUserAction(result, req);
        carried = req;
        continue;
      }
      this.postSignIn(req);
    }
    return result;
  }

  /**
   * Turn a tool call's action chip into a pending prompt (the tool returned `data.user_action`).
   * Older prompts for the same thing in the thread give way to it; when a newer one is already
   * there, the chip is recorded as asked again instead, so "asked again" always points down.
   */
  attach(actionId: number, req: UserActionRequestParsed): Node | undefined {
    const n = this.d.nodes.get(actionId);
    if (!n) return undefined;
    const same = this.same(n.thread_id, req).filter((p) => p.id !== actionId);
    for (const p of same) if (p.id < actionId) this.settle(p, { state: 'superseded' });
    const node = this.d.nodes.update(actionId, {
      pending_user_response: true,
      data: {
        ...(n.data ?? {}),
        status: 'running',
        progress: waitingText(req),
        [USER_ACTION_KEY]: { ...req, state: 'pending' } satisfies UserActionData,
      },
    });
    return same.some((p) => p.id > actionId) ? this.settle(node, { state: 'superseded' }) : node;
  }

  /**
   * A prompt that no run owns (an approved call outside a run, a connection that needs sign-in
   * found by a background cycle): a new event node at the end of the thread. Returns null when
   * the thread does not exist.
   */
  request(threadId: number, input: UserActionRequest, o: { tool?: string; label?: string } = {}): Node | null {
    const req = UserActionRequest.parse(input);
    if (!this.d.threads.get(threadId)) return null;
    // The new node is the newest: every earlier prompt for the same thing gives way to it.
    for (const p of this.same(threadId, req)) this.settle(p, { state: 'superseded' });
    const label = o.label ?? req.title;
    return this.d.nodes.insert(threadId, {
      role: NODE_ROLE_BY_KIND.action,
      kind: 'action',
      content: req.title,
      data: {
        label,
        status: 'running',
        ...(o.tool ? { tool: o.tool } : {}),
        progress: waitingText(req),
        [USER_ACTION_KEY]: { ...req, state: 'pending' } satisfies UserActionData,
      },
      pending_user_response: true,
    });
  }

  /** Pending prompts matching `m`, oldest first. */
  pending(m: UserActionMatch = {}): Node[] {
    const where = [
      "kind = 'action'",
      'pending_user_response = 1',
      `json_extract(data, '$.${USER_ACTION_KEY}') IS NOT NULL`,
    ];
    const vals: unknown[] = [];
    const field = (path: string, v: string | undefined) => {
      if (v === undefined) return;
      where.push(`json_extract(data, '$.${USER_ACTION_KEY}.${path}') = ?`);
      vals.push(v);
    };
    field('install_session_id', m.installSessionId);
    field('connection_id', m.connectionId);
    field('app_id', m.appId);
    field('type', m.type);
    if (m.sessionless) where.push(`json_extract(data, '$.${USER_ACTION_KEY}.install_session_id') IS NULL`);
    if (m.threadId !== undefined) {
      where.push('thread_id = ?');
      vals.push(m.threadId);
    }
    return this.d.nodes.query(`SELECT * FROM nodes WHERE ${where.join(' AND ')} ORDER BY id`, ...vals);
  }

  /** Stop the matching prompts from waiting; returns the updated nodes. */
  resolve(m: UserActionMatch, outcome: UserActionOutcome): Node[] {
    if (m.installSessionId === undefined && m.connectionId === undefined && m.appId === undefined) return [];
    return this.pending(m).map((n) => this.settle(n, outcome));
  }

  // --- AppsConvoPort ---------------------------------------------------------------------------

  /** An install session ended (done, error or cancelled). */
  installEnded(s: Pick<InstallSession, 'id' | 'app_id' | 'connection_id' | 'status' | 'error'>): void {
    try {
      if (s.status === 'done') {
        const done: UserActionOutcome = { state: 'done' };
        this.resolve({ installSessionId: s.id }, done);
        // Signed in or set up through another session (Settings, the Home card, a retry): the
        // prompts that wait on no session of their own. One whose session still waits for the
        // user stays; it settles when that session ends.
        if (s.connection_id) this.resolve({ connectionId: s.connection_id, sessionless: true }, done);
        if (s.app_id) this.resolve({ appId: s.app_id, type: 'setup', sessionless: true }, done);
      } else if (s.status === 'cancelled' || s.status === 'error') {
        this.resolve({ installSessionId: s.id }, { state: s.status, error: s.error });
      }
    } catch (err) {
      this.d.log.warn('could not resolve user actions for an install session', { session: s.id, err: String(err) });
    }
  }

  /**
   * A connection needs the user to sign in again (A5): say so in Main. When a call running in
   * Main tripped it, that call's result carries the prompt instead (see `runCall`).
   */
  needsSignIn(req: UserActionRequest): void {
    try {
      const parsed = UserActionRequest.parse({ ...req, type: 'oauth' });
      const scope = this.calls.getStore();
      if (scope?.open && scope.threadId === THREAD_IDS.main) scope.deferred.push(parsed);
      else this.postSignIn(parsed);
    } catch (err) {
      this.d.log.warn('could not post the sign-in prompt', { app: req.app_id, err: String(err) });
    }
  }

  /** A connection that needed a new sign-in works again: its sign-in prompts stop waiting. */
  signedIn(o: { appId: string; connectionId: string }): void {
    try {
      this.resolve({ connectionId: o.connectionId, type: 'oauth', sessionless: true }, { state: 'done' });
    } catch (err) {
      this.d.log.warn('could not resolve sign-in prompts', { app: o.appId, err: String(err) });
    }
  }

  /** A connection (or the whole app) was removed: its prompts no longer apply. */
  removed(o: { appId: string; connectionId?: string | null }): void {
    try {
      const outcome: UserActionOutcome = { state: 'cancelled', error: 'The app was removed.' };
      if (o.connectionId) this.resolve({ connectionId: o.connectionId }, outcome);
      else this.resolve({ appId: o.appId }, outcome);
    } catch (err) {
      this.d.log.warn('could not resolve user actions for a removed app', { app: o.appId, err: String(err) });
    }
  }

  // --- internals -------------------------------------------------------------------------------

  private postSignIn(req: UserActionRequestParsed): void {
    try {
      this.request(THREAD_IDS.main, req);
    } catch (err) {
      this.d.log.warn('could not post the sign-in prompt', { app: req.app_id, err: String(err) });
    }
  }

  /** Pending prompts in a thread for the same thing as `req` (app, type and connection). */
  private same(threadId: number, req: UserActionRequestParsed): Node[] {
    return this.pending({
      threadId,
      appId: req.app_id,
      type: req.type,
      ...(req.connection_id ? { connectionId: req.connection_id } : {}),
    });
  }

  private settle(n: Node, outcome: UserActionOutcome): Node {
    const prev = (n.data?.[USER_ACTION_KEY] ?? {}) as JsonObject;
    const error = outcome.error?.trim();
    return this.d.nodes.update(n.id, {
      pending_user_response: false,
      data: {
        ...(n.data ?? {}),
        status: outcome.state === 'done' || outcome.state === 'superseded' ? 'ok' : 'error',
        progress: error && outcome.state === 'error' ? error : RESOLVED_TEXT[outcome.state],
        [USER_ACTION_KEY]: {
          ...prev,
          state: outcome.state,
          resolved_at: this.d.clock.now(),
          ...(error ? { error } : {}),
        },
      },
    });
  }
}

/** `result` with a prompt added to its data (an object; anything else is kept under `result`). */
function withUserAction(result: ToolResult, req: UserActionRequestParsed): ToolResult {
  const data =
    result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? { ...(result.data as Record<string, unknown>), [USER_ACTION_KEY]: req }
      : { ...(result.data !== undefined ? { result: result.data } : {}), [USER_ACTION_KEY]: req };
  return { ...result, data };
}
