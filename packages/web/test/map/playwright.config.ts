import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * Map end-to-end tests (§8.2 chunk 13c: zoom, breadcrumb, constellation, ask highlight) against
 * the fake backend extended with the Map routes (test/map/mock.ts). Sigma draws with WebGL 2, so
 * Chromium runs with SwiftShader (no GPU needed on CI). The `@mobile` specs also run on WebKit.
 */
const PORT = Number(process.env.E2E_MAP_PORT ?? 7461);
const pkgDir = fileURLToPath(new URL('../..', import.meta.url));

const webgl = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 40_000,
  expect: { timeout: 8_000 },
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    locale: 'en-US',
    timezoneId: 'Europe/Lisbon',
    viewport: { width: 1280, height: 800 },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: { args: webgl } } },
    { name: 'iphone', use: { ...devices['iPhone 15'] }, grep: /@mobile/ },
  ],
  webServer: {
    command: process.env.E2E_SKIP_BUILD ? 'node test/map/dev.ts' : 'pnpm build && node test/map/dev.ts',
    cwd: pkgDir,
    url: `http://127.0.0.1:${PORT}/__mock/state`,
    env: { MOCK_STATIC: '1', MOCK_PORT: String(PORT), MOCK_TOKEN_MS: '15' },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
  },
});
