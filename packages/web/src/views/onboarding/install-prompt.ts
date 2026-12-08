/**
 * Chromium's `beforeinstallprompt` fires once, early, and only if a listener is attached. The
 * onboarding module attaches one on load and keeps the event so the Home Screen step can offer
 * a real Install button. Safari has no such event; that step shows instructions instead.
 */

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    for (const l of listeners) l();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    for (const l of listeners) l();
  });
}

export function canPromptInstall(): boolean {
  return deferred !== null;
}

export function onInstallPromptChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Show the browser's install dialog; true when the person accepted. */
export async function promptInstall(): Promise<boolean> {
  const e = deferred;
  if (!e) return false;
  deferred = null;
  await e.prompt();
  const choice = await e.userChoice;
  for (const l of listeners) l();
  return choice.outcome === 'accepted';
}

export type InstallPlatform = 'ios' | 'android' | 'desktop';

/** `ios` comes from lib/platform's isIOS (which also catches iPadOS's desktop user agent). */
export function installPlatform(ua: string, ios: boolean): InstallPlatform {
  if (ios) return 'ios';
  if (/Android/.test(ua)) return 'android';
  return 'desktop';
}

/** Reject if `p` takes longer than `ms` (enabling push waits on the service worker). */
export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const h = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(h);
        resolve(v);
      },
      (e) => {
        clearTimeout(h);
        reject(e);
      },
    );
  });
}
