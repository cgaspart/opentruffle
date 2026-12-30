import type { AuthStatus, SessionInfo, Settings } from '@opentruffle/shared';
import { type QueryClient, queryOptions, useQuery } from '@tanstack/react-query';
import { useConvoUi } from '../views/convo/store';
import { cancelActivationPolling } from '../views/dream/data';
import { useDreamProgress } from '../views/dream/events';
import { resetEngagedCards } from '../views/home/data';
import { useImageConsent } from '../views/home/hooks';
import { saveStep } from '../views/onboarding/flow';
import { api } from './api';
import { clearAllDrafts } from './drafts';
import { forgetEventCursor, reconnectEvents } from './events';
import { useMeetingStore } from './meeting';
import { disablePush, offerPushAfterSignIn, setBadge } from './push';
import { qk } from './query';
import { stopSpeaking } from './speech';
import { useRunStore, useStreamStore, useUiStore } from './stores';
import { safeZone } from './time';
import { useToastStore } from './toast';
import { credentialToJSON, passkeyUnavailableReason, requestOptionsFromJSON } from './webauthn';

export const authStatusQuery = queryOptions({
  queryKey: qk.authStatus,
  queryFn: ({ signal }) => api.call('GET /auth/status', { signal }),
  staleTime: 60_000,
});

export const useAuthStatus = () => useQuery(authStatusQuery);

export const settingsQuery = queryOptions({
  queryKey: qk.settings,
  queryFn: ({ signal }) => api.call('GET /settings', { signal }),
  staleTime: 5 * 60_000,
});

export function useSettings() {
  return useQuery(settingsQuery);
}

/**
 * The box's IANA time zone (Settings.timezone), or undefined (device zone) until settings load or
 * when it is not one Intl knows. Dream windows and schedules run in this zone on the server, so
 * their times are shown in it, whatever zone this device is in.
 */
export function useBoxTimeZone(): string | undefined {
  const { data } = useSettings();
  return safeZone((data as Settings | undefined)?.timezone);
}

/** "Ask <name>" placeholder and greetings use the onboarding-chosen assistant name. */
export function useAssistantName(): string {
  const { data } = useSettings();
  return (data as Settings | undefined)?.assistant_name?.trim() || 'opentruffle';
}

async function afterSignIn(qc: QueryClient, session: SessionInfo): Promise<void> {
  qc.setQueryData<AuthStatus>(qk.authStatus, {
    setup_complete: true,
    authenticated: true,
    device_id: session.device_id,
  });
  // A stream opened under the previous session is closed by the box: come back at once.
  reconnectEvents();
  // Everything cached under the previous (missing) session is suspect.
  await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
  // The box dropped this device's push subscription when it was signed out.
  void offerPushAfterSignIn(qc, session.device_id);
}

export async function loginWithPassphrase(qc: QueryClient, passphrase: string, deviceName: string): Promise<void> {
  const { session } = await api.call('POST /auth/login', {
    body: { passphrase, ...(deviceName.trim() ? { device_name: deviceName.trim() } : {}) },
  });
  await afterSignIn(qc, session);
}

/**
 * Refresh the current device's sign-in window (`RECENT_SIGN_IN_MS`) with the passphrase without
 * invalidating in-progress page state or creating a second device.
 */
export async function reauthenticateWithPassphrase(qc: QueryClient, passphrase: string): Promise<SessionInfo> {
  const { session } = await api.call('POST /auth/login', { body: { passphrase } });
  qc.setQueryData<AuthStatus>(qk.authStatus, {
    setup_complete: true,
    authenticated: true,
    device_id: session.device_id,
  });
  return session;
}

/** Recovery: a one-time code plus a new passphrase; returns the 10 fresh recovery codes. */
export async function recoverWithCode(
  qc: QueryClient,
  code: string,
  newPassphrase: string,
  deviceName: string,
): Promise<string[]> {
  const res = await api.call('POST /auth/recovery', {
    body: {
      code: code.trim(),
      new_passphrase: newPassphrase,
      ...(deviceName.trim() ? { device_name: deviceName.trim() } : {}),
    },
  });
  await afterSignIn(qc, res.session);
  return res.recovery_codes;
}

export class PasskeyError extends Error {}

async function authenticateWithPasskey(deviceName?: string): Promise<SessionInfo> {
  const unavailable = passkeyUnavailableReason();
  if (unavailable) throw new PasskeyError(unavailable);
  const options = await api.call('POST /auth/passkey/login/options', { body: {} });
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.get({ publicKey: requestOptionsFromJSON(options) });
  } catch (e) {
    const name = (e as DOMException)?.name;
    if (name === 'NotAllowedError' || name === 'AbortError') throw new PasskeyError('Passkey sign-in was cancelled.');
    if (name === 'SecurityError') {
      throw new PasskeyError(
        passkeyUnavailableReason() ?? 'Passkeys cannot be used on this address. Open the app over HTTPS or localhost.',
      );
    }
    if (name === 'NotSupportedError') {
      throw new PasskeyError('This browser or device does not support passkey sign-in here.');
    }
    throw new PasskeyError('No passkey for this box was found on this device.');
  }
  if (!cred) throw new PasskeyError('Passkey sign-in was cancelled.');
  const res = await api.call('POST /auth/passkey/login/verify', {
    body: {
      response: credentialToJSON(cred as PublicKeyCredential),
      ...(deviceName?.trim() ? { device_name: deviceName.trim() } : {}),
    },
  });
  if (!res.verified || !res.session) throw new PasskeyError('That passkey was not accepted.');
  return res.session;
}

export async function loginWithPasskey(qc: QueryClient, deviceName: string): Promise<void> {
  const session = await authenticateWithPasskey(deviceName);
  await afterSignIn(qc, session);
}

/** Refresh the current device's sign-in window with an existing passkey. */
export async function reauthenticateWithPasskey(qc: QueryClient): Promise<SessionInfo> {
  const session = await authenticateWithPasskey();
  qc.setQueryData<AuthStatus>(qk.authStatus, {
    setup_complete: true,
    authenticated: true,
    device_id: session.device_id,
  });
  return session;
}

/**
 * Tear down every client-side cache, draft, store and local session marker (sign-out, revoking
 * this device, or factory reset). Nothing of the person's may stay on screen, in storage, on the
 * app icon or in the notification tray of a browser that is no longer signed in.
 */
export function clearLocalSession(qc: QueryClient, o: { setupComplete?: boolean } = {}): void {
  forgetEventCursor();
  clearAllDrafts();
  saveStep(null);
  cancelActivationPolling();
  // The box keeps a device's push subscription after its session ends: unsubscribing here is what
  // stops this browser from showing the next reply or card as a notification.
  void disablePush().catch(() => {});
  setBadge(0);
  stopSpeaking();
  useToastStore.getState().clear();
  useMeetingStore.getState().discard();
  useStreamStore.getState().clearAll();
  useRunStore.getState().reset();
  useConvoUi.getState().reset();
  useDreamProgress.getState().reset();
  useImageConsent.getState().reset();
  useUiStore.getState().setViewingThread(null);
  resetEngagedCards();
  qc.clear();
  qc.setQueryData<AuthStatus>(qk.authStatus, {
    setup_complete: o.setupComplete ?? true,
    authenticated: false,
    device_id: null,
  });
}

export async function logout(qc: QueryClient): Promise<void> {
  try {
    await api.call('POST /auth/logout');
  } finally {
    clearLocalSession(qc, { setupComplete: true });
  }
}

/** Only same-origin in-app paths are accepted as post-login redirects. */
export function safeRedirect(target: unknown): string {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\')) {
    return '/';
  }
  try {
    const u = new URL(target, 'https://ot.local');
    if (u.origin !== 'https://ot.local') return '/';
    if (u.pathname.startsWith('/login')) return '/';
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return '/';
  }
}
