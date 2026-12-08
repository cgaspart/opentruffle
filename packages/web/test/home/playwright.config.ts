import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * Home's Playwright suite (chunk 13b): card renderer stories as screenshots, the ask flow, actions
 * and live updates, against the fake backend with Home (test/home/mock/server.ts) serving the
 * built PWA. Run with `pnpm --filter @opentruffle/web test:e2e:home`
 * (`-- --update-snapshots` after an intended visual change).
 *
 * Screenshot baselines are per platform (font rasterisation differs between macOS and Linux);
 * a platform without baselines records them on its first run.
 */
const PORT = Number(process.env.E2E_HOME_PORT ?? 47613);
const pkgDir = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFileName}/{arg}-{projectName}-{platform}{ext}',
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  expect: {
    timeout: 7_000,
    toHaveScreenshot: { animations: 'disabled', caret: 'hide', scale: 'css', maxDiffPixelRatio: 0.01 },
  },
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report/home' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    locale: 'en-US',
    timezoneId: 'Europe/Lisbon',
    // Cards drift forever, which Playwright's actionability check reads as "not stable"; the
    // drift itself is covered by a test that turns motion back on.
    reducedMotion: 'reduce',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } } },
    { name: 'iphone', use: { ...devices['iPhone 15'] }, grep: /@mobile/ },
  ],
  webServer: {
    command: process.env.E2E_SKIP_BUILD ? 'node test/home/mock/dev.ts' : 'pnpm build && node test/home/mock/dev.ts',
    cwd: pkgDir,
    // A Home-only control route, so a different fake backend on this port is never reused.
    url: `http://127.0.0.1:${PORT}/__mock/home/state`,
    // The fixtures' wall-clock times (an event "today at 3pm") are computed in the server's zone.
    env: { MOCK_STATIC: '1', MOCK_PORT: String(PORT), MOCK_TOKEN_MS: '12', TZ: 'Europe/Lisbon' },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
  },
});
