import { fileURLToPath } from 'node:url';
import { startSettingsBackend } from './fake.ts';

/**
 * Runs the Settings/onboarding fake backend: `node test/settings/dev.ts`. With MOCK_STATIC=1 it
 * also serves the built PWA (the Playwright web server for test/settings and test/onboarding).
 * For UI work, run it on port 7300 and start `pnpm dev` (Vite proxies /api there).
 */
const port = Number(process.env.MOCK_PORT ?? 7300);
const staticDir = process.env.MOCK_STATIC ? fileURLToPath(new URL('../../dist/app/', import.meta.url)) : undefined;
const tokenMs = process.env.MOCK_TOKEN_MS ? Number(process.env.MOCK_TOKEN_MS) : undefined;

const fake = await startSettingsBackend({
  port,
  ...(staticDir ? { staticDir } : {}),
  ...(tokenMs !== undefined ? { tokenMs } : {}),
});
console.log(`[fake] settings backend on ${fake.url}${staticDir ? ` (serving ${staticDir})` : ''}`);

const shutdown = () => {
  void fake.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
