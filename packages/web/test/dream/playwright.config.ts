import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * Dream view end-to-end tests (chunk 13d) against the fake backend extended with the Dream routes
 * (dream-mock.ts). Run with `pnpm --filter @opentruffle/web exec playwright test -c test/dream/playwright.config.ts`;
 * set E2E_SKIP_BUILD=1 to reuse an existing `dist/app`.
 */
const PORT = Number(process.env.E2E_DREAM_PORT ?? 7393);
const pkgDir = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig({
  testDir: '.',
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
    command: process.env.E2E_SKIP_BUILD ? 'node test/dream/dev.ts' : 'pnpm build && node test/dream/dev.ts',
    cwd: pkgDir,
    url: `http://127.0.0.1:${PORT}/__mock/state`,
    // The fake box runs in its own zone (Settings.timezone, Europe/Lisbon), whatever the host's.
    env: { MOCK_STATIC: '1', MOCK_PORT: String(PORT), MOCK_TOKEN_MS: '12', TZ: 'Europe/Lisbon' },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
  },
});
