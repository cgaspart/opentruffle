/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { parsePushPayload, resolveNavigate } from './lib/push-payload';

/**
 * Service worker (§5.4): precaches the app shell, never intercepts or caches the API (letting
 * `GET /api/events` SSE streams and uploads bypass the worker natively), shows Declarative Web
 * Push notifications, opens their `navigate` URL on click and keeps the app badge current.
 */

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: (string | { url: string; revision: string | null })[] };

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// Client-side routes are served from the precached shell, so the PWA opens offline.
// API, v1, if2 and MCP paths are intentionally left unmatched (no route, no `respondWith`) so
// live SSE streams (`GET /api/events`) and API calls go straight to the network without being
// proxied or stalled by the service worker.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), {
    denylist: [
      /^\/api(\/|$)/,
      /^\/v1(\/|$)/,
      /^\/if2(\/|$)/,
      /^\/mcp(\/|$)/,
      /^\/sw\.js$/,
      /^\/manifest\.webmanifest$/,
    ],
  }),
);

self.addEventListener('message', (event) => {
  const data = event.data as { type?: string } | null;
  if (data?.type === 'SKIP_WAITING') void self.skipWaiting();
});

clientsClaim();

type BadgeNavigator = WorkerNavigator & {
  setAppBadge?: (n?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

async function setBadge(count: number): Promise<void> {
  const nav = self.navigator as BadgeNavigator;
  try {
    if (count > 0) await nav.setAppBadge?.(count);
    else await nav.clearAppBadge?.();
  } catch {
    // badging unsupported
  }
}

self.addEventListener('push', (event) => {
  let text: string | null = null;
  try {
    text = event.data?.text() ?? null;
  } catch {
    text = null;
  }
  const parsed = parsePushPayload(text, self.location.origin);
  if (!parsed) return;
  event.waitUntil(
    (async () => {
      if (parsed.badge !== null) await setBadge(parsed.badge);
      await self.registration.showNotification(parsed.title, {
        body: parsed.body,
        ...(parsed.tag ? { tag: parsed.tag } : {}),
        silent: parsed.silent,
        icon: '/icons/icon-192.png',
        badge: '/icons/badge-96.png',
        data: { navigate: parsed.navigate },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data as { navigate?: unknown } | null)?.navigate;
  const target = resolveNavigate(typeof raw === 'string' ? raw : undefined, self.location.origin);
  event.waitUntil(
    (async () => {
      const controlled = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
      const sameControlled = controlled.find((c) => new URL(c.url).origin === self.location.origin) as
        | WindowClient
        | undefined;
      if (sameControlled) {
        await sameControlled.focus();
        // The page routes client-side (keeps state).
        sameControlled.postMessage({ type: 'navigate', url: target });
        return;
      }
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const sameAny = all.find((c) => new URL(c.url).origin === self.location.origin) as WindowClient | undefined;
      if (sameAny) {
        await sameAny.focus();
        if (typeof sameAny.navigate === 'function') {
          await sameAny.navigate(target).catch(() => self.clients.openWindow(target));
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
