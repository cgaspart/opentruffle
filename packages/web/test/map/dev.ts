import { fileURLToPath } from 'node:url';
import { startMapMockBackend } from './mock.ts';

/**
 * The fake backend with Map routes, serving the built PWA: the Playwright web server for the Map
 * specs (`pnpm --filter @opentruffle/web test:e2e:map`). Also handy for UI work on the Map:
 * `MOCK_PORT=7300 node test/map/dev.ts` next to `pnpm dev`.
 */
const port = Number(process.env.MOCK_PORT ?? 7300);
const staticDir = process.env.MOCK_STATIC ? fileURLToPath(new URL('../../dist/app/', import.meta.url)) : undefined;
const tokenMs = process.env.MOCK_TOKEN_MS ? Number(process.env.MOCK_TOKEN_MS) : undefined;

const mock = await startMapMockBackend({
  port,
  ...(staticDir ? { staticDir } : {}),
  ...(tokenMs !== undefined ? { tokenMs } : {}),
});
console.log(`[mock] opentruffle fake backend with Map on ${mock.url}${staticDir ? ` (serving ${staticDir})` : ''}`);

const shutdown = () => {
  void mock.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
