import type {
  Connection,
  EventBus,
  InstallSession,
  Logger,
  UserActionRequest,
  UserActionsPort,
} from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// Inline setup and sign-in prompts in Convo (§1.2 C5, A5, A7, C17).
//
// Contract: @opentruffle/shared (convo.ts USER_ACTION_KEY / UserActionRequest, interfaces.ts
// UserActionsPort). Apps asks for a prompt by returning `data.user_action` from a tool (the agent
// turns the call's action chip into a node with `pending_user_response`), and reports how install
// sessions end, connections that need a new sign-in, and removals through AppsDeps.convo (the
// agent's UserActions, wired by the composition root). Clients learn the same outcomes from the
// `app.install_ended` and `app.reconnected` events.
// ---------------------------------------------------------------------------

export { USER_ACTION_KEY, type UserActionRequest } from '@opentruffle/shared';

/** The port apps reports to (shared UserActionsPort). */
export type AppsConvoPort = UserActionsPort;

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

/**
 * An install, add-connection or reconnect session ended without finishing (`error` or
 * `cancelled`, expiry included): tell Convo's prompts and the clients (`app.install_ended`).
 */
export function reportInstallEnded(
  rt: { convo?: AppsConvoPort | undefined; deps: { log: Logger; bus: EventBus } },
  s: Pick<InstallSession, 'id' | 'app_id' | 'connection_id' | 'status' | 'error'>,
): void {
  notifyConvo(rt, (c) => c.installEnded(s));
  if (s.status !== 'error' && s.status !== 'cancelled') return;
  try {
    rt.deps.bus.emit('app.install_ended', {
      session_id: s.id,
      app_id: s.app_id,
      connection_id: s.connection_id,
      status: s.status,
      error: s.error,
    });
  } catch (err) {
    rt.deps.log.warn('could not emit app.install_ended', { err: String(err) });
  }
}

/** A connection that needed a new sign-in works again: Convo's prompts and `app.reconnected`. */
export function reportReconnected(
  rt: { convo?: AppsConvoPort | undefined; deps: { log: Logger; bus: EventBus } },
  o: { appId: string; connectionId: string },
): void {
  notifyConvo(rt, (c) => c.signedIn(o));
  try {
    rt.deps.bus.emit('app.reconnected', { app_id: o.appId, connection_id: o.connectionId });
  } catch (err) {
    rt.deps.log.warn('could not emit app.reconnected', { err: String(err) });
  }
}
