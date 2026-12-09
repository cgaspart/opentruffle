import type { Device } from '@opentruffle/shared';
import type { QueryClient } from '@tanstack/react-query';
import { api } from './api';
import { readPref, writePref } from './drafts';
import { isIOS, isStandalone } from './platform';
import { errorMessage, toast } from './toast';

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

/** Kept on this browser when the person turned notifications off here themselves. */
const PUSH_DECLINED_PREF = 'push.declined';

/**
 * "Turn on" for this device: subscribe it, and un-mute it. The box stores the subscription
 * without touching `notify`, so a device that was turned off before would otherwise come back
 * subscribed and still muted, and read as off.
 */
export async function turnOnPush(deviceId: string): Promise<Device> {
  const device = await enablePush(deviceId);
  writePref(PUSH_DECLINED_PREF, false);
  if (device.notify) return device;
  return api.call('PATCH /devices/:id', { params: { id: deviceId }, body: { notify: true } });
}

/** "Turn off" for this device: drop the browser's subscription and mute the device on the box. */
export async function turnOffPush(deviceId: string | undefined): Promise<void> {
  await disablePush();
  writePref(PUSH_DECLINED_PREF, true);
  if (deviceId) await api.call('PATCH /devices/:id', { params: { id: deviceId }, body: { notify: false } });
}

/**
 * Whether to offer notifications right after a sign-in. The box forgets a device's subscription
 * when the device is signed out, so a browser that already allows notifications comes back with
 * them off and nothing says so. Not where they cannot work, and not when the person turned them
 * off here themselves.
 */
export function shouldOfferPush(o: {
  support: PushSupport;
  permission: string;
  device: Pick<Device, 'has_push'> | undefined;
  declined: boolean;
}): boolean {
  return o.support === 'supported' && o.permission === 'granted' && !!o.device && !o.device.has_push && !o.declined;
}

/** After signing in: one quiet toast with the one tap that turns notifications back on. */
export async function offerPushAfterSignIn(qc: QueryClient, deviceId: string): Promise<void> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return;
  const support = pushSupport(isStandalone(), isIOS());
  const declined = readPref(PUSH_DECLINED_PREF, false);
  // Asked before the request: most sign-ins stop here.
  if (!shouldOfferPush({ support, permission: Notification.permission, device: { has_push: false }, declined })) return;
  try {
    const { devices } = await api.call('GET /devices');
    const device = devices.find((d) => d.id === deviceId);
    if (!shouldOfferPush({ support, permission: Notification.permission, device, declined })) return;
  } catch {
    return;
  }
  toast.info('Notifications are off on this device', {
    body: 'Signing out stopped them here.',
    ttl: 15_000,
    action: {
      label: 'Turn on',
      run: () =>
        void turnOnPush(deviceId)
          .then(() => {
            toast.success('Notifications are on for this device');
            return qc.invalidateQueries({ queryKey: ['devices'] });
          })
          .catch((e) => toast.error('Notifications not turned on', { body: errorMessage(e) })),
    },
  });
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
