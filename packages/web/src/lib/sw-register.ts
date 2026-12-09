import { toast } from './toast';

/**
 * Registers `/sw.js` (built from src/sw.ts by vite-plugin-pwa in injectManifest mode) and wires
 * the update prompt and notification deep links.
 */
export function registerServiceWorker(navigate: (href: string) => void): void {
  if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

  navigator.serviceWorker.addEventListener('message', (ev: MessageEvent) => {
    const data = ev.data as { type?: string; url?: string } | null;
    if (data?.type === 'navigate' && typeof data.url === 'string') {
      const u = new URL(data.url, window.location.origin);
      if (u.origin === window.location.origin) navigate(`${u.pathname}${u.search}${u.hash}`);
    }
  });

  // The first install claims the page too (clientsClaim); only a replaced worker means new code.
  let hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    if (reloading) return;
    reloading = true;
    window.location.reload();
  });

  const promptUpdate = (waiting: ServiceWorker) => {
    // Stays until answered: the waiting worker is announced once, so a timed toast that was
    // missed would leave the app on the old version until every tab closed.
    toast.info('A new version is ready', {
      body: 'Reload to update the app.',
      ttl: Number.POSITIVE_INFINITY,
      action: { label: 'Reload', run: () => waiting.postMessage({ type: 'SKIP_WAITING' }) },
    });
  };

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((reg) => {
        if (reg.waiting && navigator.serviceWorker.controller) promptUpdate(reg.waiting);
        reg.addEventListener('updatefound', () => {
          const sw = reg.installing;
          sw?.addEventListener('statechange', () => {
            if (sw.state === 'installed' && navigator.serviceWorker.controller) promptUpdate(sw);
          });
        });
        // Installed PWAs can stay open for days; look for updates hourly.
        setInterval(() => void reg.update().catch(() => {}), 60 * 60 * 1000);
      })
      .catch((err) => console.warn('[sw] registration failed', err));
  });
}
