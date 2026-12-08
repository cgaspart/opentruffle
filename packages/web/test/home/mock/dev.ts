import { fileURLToPath } from 'node:url';
import { startHomeMockBackend } from './server.ts';

/**
 * The fake backend with Home: `node test/home/mock/dev.ts`, then `pnpm dev` (Vite proxies /api to
 * port 7300). MOCK_STATIC=1 also serves the built PWA (the Home Playwright web server).
 * MOCK_HOME_LIVE=<ms> advances the live delivery card on a timer.
 */
const port = Number(process.env.MOCK_PORT ?? 7300);
const staticDir = process.env.MOCK_STATIC ? fileURLToPath(new URL('../../../dist/app/', import.meta.url)) : undefined;
const tokenMs = process.env.MOCK_TOKEN_MS ? Number(process.env.MOCK_TOKEN_MS) : undefined;
const liveMs = process.env.MOCK_HOME_LIVE ? Number(process.env.MOCK_HOME_LIVE) : undefined;

const mock = await startHomeMockBackend({
  port,
  ...(staticDir ? { staticDir } : {}),
  ...(tokenMs !== undefined ? { tokenMs } : {}),
  ...(liveMs !== undefined ? { liveMs } : {}),
});
console.log(`[mock] opentruffle fake backend with Home on ${mock.url}${staticDir ? ` (serving ${staticDir})` : ''}`);

const shutdown = () => {
  void mock.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
