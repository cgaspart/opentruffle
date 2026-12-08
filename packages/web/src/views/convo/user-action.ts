import {
  type InstallSession,
  type Node,
  type Thread,
  USER_ACTION_KEY,
  UserActionData,
  UserActionState,
} from '@opentruffle/shared';
import { z } from 'zod';

/**
 * Inline setup and sign-in prompts (§1.2 C5: "setup, OAuth and action nodes set
 * pending_user_response; it tells you in Convo when an app needs sign-in"). The agent writes them
 * as `action` nodes whose data carries `user_action` (shared convo.ts `UserActionData`) and keeps
 * `pending_user_response` set until apps reports the outcome.
 */

export type UserAction = UserActionData;

/**
 * The shared schema, read leniently: a state this build does not know (from a newer box) reads as
 * pending, so `pending_user_response` decides, and malformed optional text is dropped rather than
 * hiding the prompt. The required fields (type, app, title) still have to be right.
 */
const LenientUserAction = UserActionData.extend({
  state: UserActionState.catch('pending'),
  source: z.string().min(1).optional().catch(undefined),
  detail: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  resolved_at: z.number().int().optional().catch(undefined),
});

/** The prompt an action node carries, or null for an ordinary action chip (or a malformed one). */
export function userActionOf(n: Pick<Node, 'kind' | 'data'>): UserAction | null {
  if (n.kind !== 'action' || !n.data) return null;
  const raw = (n.data as Record<string, unknown>)[USER_ACTION_KEY];
  if (raw === undefined) return null;
  const p = LenientUserAction.safeParse(raw);
  return p.success ? p.data : null;
}

export type PromptState = UserActionState;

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
