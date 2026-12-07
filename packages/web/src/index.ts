import { fileURLToPath } from 'node:url';

/**
 * Node-side entry of @opentruffle/web, used by the server to serve the PWA (§3.4 "PWA static").
 *
 * `vite build` writes the app to `dist/app/`. The path is resolved relative to the package root so
 * it is the same whether this module is loaded from `src/index.ts` (source condition) or from the
 * compiled `dist/index.js`.
 */
export const WEB_DIST_DIR: string = fileURLToPath(new URL('../dist/app/', import.meta.url));

/** The SPA entry document; unknown non-API paths fall back to it (client-side routing). */
export const WEB_INDEX_HTML: string = fileURLToPath(new URL('../dist/app/index.html', import.meta.url));

/** The service worker script name (served with `Service-Worker-Allowed: /` and no long-term caching). */
export const WEB_SERVICE_WORKER = 'sw.js';

/**
 * Cache policy for a file under WEB_DIST_DIR: content-hashed assets are immutable; the shell,
 * manifest and service worker must always revalidate so updates reach installed PWAs.
 */
export function webCacheControl(relativePath: string): string {
  const p = relativePath.replace(/^\/+/, '');
  if (p.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  return 'no-cache';
}
