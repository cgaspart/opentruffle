import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests of the built PWA against the fake backend (test/mock/server.ts), which serves
 * both `dist/app` and `/api`. Run with `pnpm --filter @opentruffle/web test:e2e`.
 *
 * Desktop Chromium runs every spec; WebKit with an iPhone 15 profile runs the specs tagged
 * `@mobile` (login, the composer and the phone layout).
 */
const PORT = Number(process.env.E2E_PORT ?? 7391);
const pkgDir = fileURLToPath(new URL('..', import.meta.url));

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  // One fake backend holds the state, so tests run one at a time.
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    locale: 'en-US',
    timezoneId: 'Europe/Lisbon',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'iphone', use: { ...devices['iPhone 15'] }, grep: /@mobile/ },
  ],
  webServer: {
    command: process.env.E2E_SKIP_BUILD ? 'node test/mock/dev.ts' : 'pnpm build && node test/mock/dev.ts',
    cwd: pkgDir,
    url: `http://127.0.0.1:${PORT}/__mock/state`,
    env: { MOCK_STATIC: '1', MOCK_PORT: String(PORT), MOCK_TOKEN_MS: '12' },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
  },
});
