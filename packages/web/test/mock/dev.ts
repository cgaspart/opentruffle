import { fileURLToPath } from 'node:url';
import { startMockBackend } from './server.ts';

/**
 * Runs the fake backend for local UI work: `pnpm --filter @opentruffle/web dev:mock`, then
 * `pnpm --filter @opentruffle/web dev` (Vite proxies /api to port 7300).
 * Set MOCK_STATIC=1 to also serve the built PWA (used by the Playwright web server).
 */
const port = Number(process.env.MOCK_PORT ?? 7300);
const staticDir = process.env.MOCK_STATIC ? fileURLToPath(new URL('../../dist/app/', import.meta.url)) : undefined;
const tokenMs = process.env.MOCK_TOKEN_MS ? Number(process.env.MOCK_TOKEN_MS) : undefined;

const mock = await startMockBackend({
  port,
  ...(staticDir ? { staticDir } : {}),
  ...(tokenMs !== undefined ? { tokenMs } : {}),
});
console.log(`[mock] opentruffle fake backend on ${mock.url}${staticDir ? ` (serving ${staticDir})` : ''}`);

const shutdown = () => {
  void mock.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
