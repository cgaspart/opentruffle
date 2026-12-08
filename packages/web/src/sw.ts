/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { NetworkOnly } from 'workbox-strategies';
import { parsePushPayload, resolveNavigate } from './lib/push-payload';

/**
 * Service worker (§5.4): precaches the app shell, never caches the API, shows Declarative Web
 * Push notifications, opens their `navigate` URL on click and keeps the app badge current.
 */

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: (string | { url: string; revision: string | null })[] };

const API_PREFIXES = ['/api/', '/v1/', '/if2/', '/mcp'];
const isApi = (url: URL) =>
  API_PREFIXES.some((p) => url.pathname === p.replace(/\/$/, '') || url.pathname.startsWith(p));

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// The API is live data behind a session: always the network, never a cache.
registerRoute(({ url }) => url.origin === self.location.origin && isApi(url), new NetworkOnly(), 'GET');
for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
  registerRoute(({ url }) => url.origin === self.location.origin && isApi(url), new NetworkOnly(), method);
}

// Client-side routes are served from the precached shell, so the PWA opens offline.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), {
    denylist: [/^\/api\//, /^\/v1\//, /^\/if2\//, /^\/mcp/, /^\/sw\.js$/, /^\/manifest\.webmanifest$/],
  }),
);

self.addEventListener('message', (event) => {
  const data = event.data as { type?: string; count?: number } | null;
  if (data?.type === 'SKIP_WAITING') void self.skipWaiting();
  if (data?.type === 'SET_BADGE' && typeof data.count === 'number') void setBadge(data.count);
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
