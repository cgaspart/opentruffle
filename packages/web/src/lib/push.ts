import type { Device } from '@opentruffle/shared';
import { api } from './api';

/**
 * Web Push subscription for this device (§3.5, §5.4). Must be called from a user gesture: iOS
 * only grants notification permission to an installed Home Screen PWA after a tap.
 */

export function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export type PushSupport = 'supported' | 'needs_install' | 'unsupported';

export function pushSupport(standalone: boolean, ios: boolean): PushSupport {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return 'unsupported';
  if (!('PushManager' in window) || !('Notification' in window))
    return ios && !standalone ? 'needs_install' : 'unsupported';
  return 'supported';
}

export class PushError extends Error {}

export async function enablePush(deviceId: string): Promise<Device> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new PushError('Notifications are not supported here. On iPhone, add the app to your Home Screen first.');
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new PushError('Notifications were not allowed.');
  const reg = await navigator.serviceWorker.ready;
  const { public_key } = await api.call('GET /push/vapid');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(public_key),
    });
  }
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth)
    throw new PushError('The browser returned an incomplete subscription.');
  return api.call('POST /devices/:id/push', {
    params: { id: deviceId },
    body: {
      endpoint: json.endpoint,
      expirationTime: json.expirationTime ?? null,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    },
  });
}

export async function disablePush(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  await sub?.unsubscribe();
}

/** App icon badge (installed PWAs); silently ignored where unsupported. */
export function setBadge(count: number): void {
  const nav = navigator as Navigator & {
    setAppBadge?: (n?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    if (count > 0) void nav.setAppBadge?.(count)?.catch(() => {});
    else void nav.clearAppBadge?.()?.catch(() => {});
  } catch {
    // not supported
  }
}
