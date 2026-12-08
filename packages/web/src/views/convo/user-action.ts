import type { InstallSession, Node, Thread } from '@opentruffle/shared';
import { z } from 'zod';

/**
 * Inline setup and sign-in prompts (§1.2 C5: "setup, OAuth and action nodes set
 * pending_user_response; it tells you in Convo when an app needs sign-in"). The agent writes them
 * as `action` nodes whose data carries `user_action` (packages/agent/src/user-actions.ts; not in
 * the shared contract, so this reader is defensive) and keeps `pending_user_response` set until
 * apps reports the outcome.
 */

const UserAction = z.object({
  type: z.enum(['setup', 'oauth']),
  app_id: z.string().min(1),
  app_name: z.string().min(1),
  connection_id: z.string().nullable().optional().catch(null),
  install_session_id: z.string().nullable().optional().catch(null),
  prompt_type: z.string().nullable().optional().catch(null),
  source: z.string().optional().catch(undefined),
  title: z.string().min(1),
  detail: z.string().optional().catch(undefined),
  state: z.enum(['pending', 'done', 'cancelled', 'error', 'superseded']).catch('pending'),
  error: z.string().optional().catch(undefined),
});
export type UserAction = z.infer<typeof UserAction>;

/** The prompt an action node carries, or null for an ordinary action chip. */
export function userActionOf(n: Pick<Node, 'kind' | 'data'>): UserAction | null {
  if (n.kind !== 'action') return null;
  const raw = (n.data as { user_action?: unknown } | null)?.user_action;
  if (raw === undefined) return null;
  const p = UserAction.safeParse(raw);
  return p.success ? p.data : null;
}

export type PromptState = 'pending' | 'done' | 'cancelled' | 'error' | 'superseded';

/** `pending_user_response` is the source of truth: a prompt that stopped waiting is settled. */
export function promptState(n: Pick<Node, 'pending_user_response'>, ua: UserAction): PromptState {
  if (n.pending_user_response) return 'pending';
  return ua.state === 'pending' ? 'done' : ua.state;
}

/**
 * What the prompt's main button does. `session` is the install session the prompt waits on:
 * undefined while it loads, null when it is gone (expired, or the box no longer knows it).
 */
export type PromptAction =
  | { kind: 'loading' }
  /** The session waits on an OAuth sign-in: open the provider's page directly. */
  | { kind: 'oauth_link'; url: string; session: InstallSession }
  /** Continue the session in the setup dialog (forms, device codes, files, the box's browser). */
  | { kind: 'resume'; session: InstallSession }
  /** The session ended without finishing: install from the same source again. */
  | { kind: 'restart'; source: string }
  /** Sign the connection in again (`POST /connections/:id/reconnect`). */
  | { kind: 'reconnect'; connectionId: string }
  /** Nothing to drive from here: Settings → Apps. */
  | { kind: 'settings' };

const LIVE: ReadonlySet<InstallSession['status']> = new Set(['awaiting_user', 'running']);

export function promptAction(ua: UserAction, session: InstallSession | null | undefined): PromptAction {
  if (ua.install_session_id) {
    if (session === undefined) return { kind: 'loading' };
    if (session && LIVE.has(session.status)) {
      if (session.status === 'awaiting_user' && session.prompt?.type === 'oauth') {
        return { kind: 'oauth_link', url: session.prompt.authorize_url, session };
      }
      return { kind: 'resume', session };
    }
    if (ua.source) return { kind: 'restart', source: ua.source };
  }
  if (ua.connection_id && ua.type === 'oauth' && !ua.install_session_id) {
    return { kind: 'reconnect', connectionId: ua.connection_id };
  }
  if (ua.source) return { kind: 'restart', source: ua.source };
  return { kind: 'settings' };
}

export function actionLabel(a: PromptAction, ua: UserAction): string {
  switch (a.kind) {
    case 'loading':
      return 'Loading…';
    case 'oauth_link':
      return `Sign in to ${ua.app_name}`;
    case 'resume':
      return ua.type === 'oauth' ? 'Sign in' : 'Continue setup';
    case 'restart':
      return 'Start again';
    case 'reconnect':
      return 'Sign in again';
    case 'settings':
      return 'Open Settings';
  }
}

export function settledText(state: Exclude<PromptState, 'pending'>, ua: UserAction): string {
  switch (state) {
    case 'done':
      return ua.type === 'oauth' ? `Signed in to ${ua.app_name}` : `${ua.app_name} is connected`;
    case 'cancelled':
      return ua.error ? `Not finished: ${ua.error}` : 'The setup was cancelled';
    case 'error':
      return `It did not work${ua.error ? `: ${ua.error}` : ''}`;
    case 'superseded':
      return 'Asked again further down';
  }
}

/**
 * Where Convo's minimize control goes (the Truffle demo's collapse icon, top-right): a card's
 * thread folds back into its card on Home (H4: the mini-thread under the focused card), any
 * other conversation back to Home. The draft stays (C12) and the thread keeps streaming.
 */
export function minimizeTarget(thread: Pick<Thread, 'kind' | 'card_id'> | undefined): {
  to: '/';
  search: { card?: string };
} {
  if (thread?.kind === 'card' && thread.card_id) return { to: '/', search: { card: thread.card_id } };
  return { to: '/', search: {} };
}
