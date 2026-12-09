import { describe, expect, it, vi } from 'vitest';
import { clearLocalSession, loginWithPassphrase } from '../../src/lib/auth.ts';
import { startEvents } from '../../src/lib/events.ts';
import { shouldOfferPush } from '../../src/lib/push.ts';
import { createQueryClient } from '../../src/lib/query.ts';
import { useSpeechStore } from '../../src/lib/speech.ts';
import { toast, useToastStore } from '../../src/lib/toast.ts';

/** Stand-ins for the browser APIs sign-out has to reach (node has neither). */
function withBrowser<T>(
  fn: (spies: { unsubscribe: ReturnType<typeof vi.fn>; clearAppBadge: ReturnType<typeof vi.fn> }) => T,
): T {
  const unsubscribe = vi.fn(async () => true);
  const clearAppBadge = vi.fn(async () => {});
  const nav = globalThis.navigator as unknown as Record<string, unknown>;
  const prev = { sw: Object.getOwnPropertyDescriptor(nav, 'serviceWorker'), badge: nav.clearAppBadge };
  Object.defineProperty(nav, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ unsubscribe }) } }) },
  });
  nav.clearAppBadge = clearAppBadge;
  try {
    return fn({ unsubscribe, clearAppBadge });
  } finally {
    if (prev.sw) Object.defineProperty(nav, 'serviceWorker', prev.sw);
    else delete nav.serviceWorker;
    if (prev.badge === undefined) delete nav.clearAppBadge;
    else nav.clearAppBadge = prev.badge;
  }
}

describe('clearLocalSession leaves nothing of the person behind in the browser', () => {
  it('unsubscribes push, clears the app badge, stops read-aloud and drops toasts', async () => {
    const spies = withBrowser((s) => {
      toast.info('Dinner with Sam at The Donna', { body: 'Friday 7:00 PM' });
      toast.error('A reply failed', { link: '/convo/3' });
      useSpeechStore.setState({ nodeId: 12, phase: 'playing' });
      expect(useToastStore.getState().toasts).toHaveLength(2);

      clearLocalSession(createQueryClient(), { setupComplete: true });

      expect(useToastStore.getState().toasts).toEqual([]);
      expect(useSpeechStore.getState()).toEqual({ nodeId: null, phase: 'idle' });
      expect(s.clearAppBadge).toHaveBeenCalledTimes(1);
      return s;
    });
    // The push subscription is dropped in the background (the sign-out itself is not held up).
    await vi.waitFor(() => expect(spies.unsubscribe).toHaveBeenCalledTimes(1));
  });

  it('still signs out where there is no service worker or the browser refuses', () => {
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    const prev = Object.getOwnPropertyDescriptor(nav, 'serviceWorker');
    Object.defineProperty(nav, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: async () => {
          throw new Error('blocked');
        },
      },
    });
    try {
      expect(() => clearLocalSession(createQueryClient(), { setupComplete: true })).not.toThrow();
    } finally {
      if (prev) Object.defineProperty(nav, 'serviceWorker', prev);
      else delete nav.serviceWorker;
    }
  });
});

describe('after signing back in', () => {
  it('offers notifications only where they would work, are allowed, are off, and were not turned off by hand', () => {
    const base = { support: 'supported', permission: 'granted', device: { has_push: false }, declined: false } as const;
    expect(shouldOfferPush(base)).toBe(true);
    // Already on, or no row for this device yet.
    expect(shouldOfferPush({ ...base, device: { has_push: true } })).toBe(false);
    expect(shouldOfferPush({ ...base, device: undefined })).toBe(false);
    // The browser has not been asked, or said no: that takes the Settings page and a tap.
    expect(shouldOfferPush({ ...base, permission: 'default' })).toBe(false);
    expect(shouldOfferPush({ ...base, permission: 'denied' })).toBe(false);
    // Safari on an iPhone before the app is installed, or a browser without push.
    expect(shouldOfferPush({ ...base, support: 'needs_install' })).toBe(false);
    expect(shouldOfferPush({ ...base, support: 'unsupported' })).toBe(false);
    // "Turn off" in Settings on this browser.
    expect(shouldOfferPush({ ...base, declined: true })).toBe(false);
  });

  it('reconnects the event stream at once instead of waiting for the old one to be closed', async () => {
    const events: AbortSignal[] = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/events')) {
        events.push(init!.signal as AbortSignal);
        // An open stream that says nothing until it is aborted.
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            init!.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.endsWith('/api/auth/login')) {
        return Response.json({ session: { device_id: 'dev_1', expires_at: Date.now() + 60_000 } });
      }
      return Response.json({});
    });
    const listeners = { addEventListener: () => {}, removeEventListener: () => {} };
    vi.stubGlobal('fetch', fetchStub);
    vi.stubGlobal('window', { ...listeners, setTimeout, clearTimeout });
    vi.stubGlobal('document', { ...listeners, visibilityState: 'visible' });
    try {
      const qc = createQueryClient();
      const stop = startEvents(qc);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]!.aborted).toBe(false);

      await loginWithPassphrase(qc, 'correct horse battery staple', '');
      // Straight away: the old connection is dropped and a new one is asked for.
      expect(events[0]!.aborted).toBe(true);
      await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 500 });
      stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
