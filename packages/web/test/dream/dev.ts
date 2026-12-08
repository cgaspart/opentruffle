import { fileURLToPath } from 'node:url';
import { startDreamMock } from './dream-mock.ts';

/**
 * The fake backend with the Dream routes: `node test/dream/dev.ts`, then `pnpm dev` (Vite proxies
 * /api to port 7300). MOCK_STATIC=1 also serves the built PWA (the Dream Playwright web server).
 */
const port = Number(process.env.MOCK_PORT ?? 7300);
const staticDir = process.env.MOCK_STATIC ? fileURLToPath(new URL('../../dist/app/', import.meta.url)) : undefined;
const tokenMs = process.env.MOCK_TOKEN_MS ? Number(process.env.MOCK_TOKEN_MS) : undefined;

const mock = await startDreamMock({
  port,
  ...(staticDir ? { staticDir } : {}),
  ...(tokenMs !== undefined ? { tokenMs } : {}),
});
console.log(`[mock] opentruffle fake backend with Dream on ${mock.url}${staticDir ? ` (serving ${staticDir})` : ''}`);

const shutdown = () => {
  void mock.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
