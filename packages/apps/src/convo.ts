import type { Connection, InstallSession, Logger } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// Inline setup and sign-in prompts in Convo (§1.2 C5, A5, A7, C17).
//
// Contract gap: neither ToolResult nor AppsDeps can express "the user has to do something in the
// conversation". Apps asks for it by returning `data.user_action` from a tool (the agent turns the
// call's action chip into a node with `pending_user_response`), and reports how install sessions
// end, connections that need a new sign-in, and removals through AppsConvoPort, which the
// composition root wires to the agent's UserActions. The request shape below is the agent's
// `UserActionRequest` (packages/agent/src/user-actions.ts), which validates it.
// ---------------------------------------------------------------------------

/** Key on a tool result's `data`. */
export const USER_ACTION_KEY = 'user_action';

export interface UserActionRequest {
  type: 'setup' | 'oauth';
  app_id: string;
  app_name: string;
  connection_id: string | null;
  install_session_id: string | null;
  prompt_type: string | null;
  source?: string;
  title: string;
  detail?: string;
}

/** Where apps reports what the agent needs to keep Convo prompts current (AppsOptions.convo). */
export interface AppsConvoPort {
  /** An install session ended: done, error or cancelled. */
  installEnded(s: Pick<InstallSession, 'id' | 'app_id' | 'connection_id' | 'status' | 'error'>): void;
  /** A connection needs the user to sign in again (A5): tell them in Convo. */
  needsSignIn(req: UserActionRequest): void;
  /**
   * A connection that needed a new sign-in works again without a reconnect (a call or background
   * cycle that was already in flight succeeded): its sign-in prompts stop waiting.
   */
  signedIn(o: { appId: string; connectionId: string }): void;
  /** A connection, or the whole app when `connectionId` is absent, was removed. */
  removed(o: { appId: string; connectionId?: string | null }): void;
}

/** Install prompts that are a sign-in rather than a setup question. */
const SIGN_IN_PROMPTS: ReadonlySet<string> = new Set(['oauth', 'device_code', 'browser_login']);

/** The prompt for an install session that waits for the user (`app_install` from Convo). */
export function setupRequest(o: {
  sessionId: string;
  appId: string;
  appName: string;
  connectionId: string | null;
  promptType: string | null;
  source: string;
}): UserActionRequest {
  const signIn = o.promptType !== null && SIGN_IN_PROMPTS.has(o.promptType);
  return {
    type: signIn ? 'oauth' : 'setup',
    app_id: o.appId,
    app_name: o.appName,
    connection_id: o.connectionId,
    install_session_id: o.sessionId,
    prompt_type: o.promptType,
    source: o.source,
    title: signIn ? `Sign in to ${o.appName}` : `Finish setting up ${o.appName}`,
    detail: signIn
      ? `${o.appName} needs you to sign in before I can use it.`
      : `${o.appName} needs a few details from you before I can use it.`,
  };
}

/** The prompt for a connection whose credentials stopped working (A5, or a rejected call). */
export function signInRequest(o: {
  appId: string;
  appName: string;
  connection: Pick<Connection, 'id' | 'label'>;
  detail?: string | undefined;
}): UserActionRequest {
  const why = o.detail?.trim();
  return {
    type: 'oauth',
    app_id: o.appId,
    app_name: o.appName,
    connection_id: o.connection.id,
    install_session_id: null,
    prompt_type: null,
    title: `Sign in to ${o.appName} again`,
    detail: `${o.connection.label}: ${why ? why.slice(0, 300) : 'its sign-in stopped working'}. Sign in again so I can keep using it.`,
  };
}

/** Call the port if one is wired; a failure there never fails the apps operation that reported it. */
export function notifyConvo(
  rt: { convo?: AppsConvoPort | undefined; deps: { log: Logger } },
  fn: (port: AppsConvoPort) => void,
): void {
  if (!rt.convo) return;
  try {
    fn(rt.convo);
  } catch (err) {
    rt.deps.log.warn('could not update the Convo prompts', { err: String(err) });
  }
}
