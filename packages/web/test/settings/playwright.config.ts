import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests of Settings and onboarding: the built PWA against the Settings fake backend
 * (test/settings/fake.ts), which extends the shared mock with every Settings route.
 * Run with `pnpm --filter @opentruffle/web test:e2e:settings`.
 *
 * Specs live in test/settings/e2e and test/onboarding. Desktop Chromium runs everything; WebKit
 * with an iPhone 15 profile runs the specs tagged `@mobile`.
 */
const PORT = Number(process.env.E2E_SETTINGS_PORT ?? 7392);
const pkgDir = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig({
  testDir: '..',
  testMatch: ['settings/e2e/**/*.spec.ts', 'onboarding/**/*.spec.ts'],
  // One fake backend holds the state, so tests run one at a time.
  workers: 1,
  fullyParallel: false,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-settings' }]]
    : 'list',
  outputDir: '../../test-results/settings',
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
    command: process.env.E2E_SKIP_BUILD ? 'node test/settings/dev.ts' : 'pnpm build && node test/settings/dev.ts',
    cwd: pkgDir,
    url: `http://127.0.0.1:${PORT}/__mock/state`,
    // The fake box runs in its own zone (Settings.timezone, Europe/Lisbon), whatever the host's.
    env: { MOCK_STATIC: '1', MOCK_PORT: String(PORT), MOCK_TOKEN_MS: '12', TZ: 'Europe/Lisbon' },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
  },
});
