import { defineConfig, devices } from '@playwright/test';
import { E2E_CONTROL_PORT, E2E_PORT } from './packages/devworld/e2e/config.ts';

/**
 * The cross-view journeys (§7.1 E2E UI, §8.2 chunk 16): tests/e2e against the REAL server, every
 * package composed, mock-llm and the built PWA, seeded with the devworld
 * (packages/devworld/e2e/stack.ts). `pnpm test:e2e` builds the workspace first; after a build,
 * `pnpm exec playwright test` runs them directly.
 *
 * Desktop Chromium runs every spec; WebKit with an iPhone 15 profile runs the specs tagged
 * `@mobile` (§7.4: macOS CI runs e2e WebKit). The stack holds one box, so everything runs on one
 * worker; each test resets the box from a seeded template through the stack's control server.
 *
 * The PWA's own suites (shell/Convo, Home, Map, Dream, Settings) run against their fake backends
 * with their own configs: `pnpm --filter @opentruffle/web test:e2e[:home|:map|:dream|:settings]`.
 */

const CI = !!process.env.CI;
const url = (port: number) => `http://127.0.0.1:${port}`;

/** Sigma draws with WebGL 2: SwiftShader in Chromium (no GPU on CI). */
const webgl = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

/** The persona's zone; Home cards drift forever, which Playwright reads as "not stable". */
const journey = {
  locale: 'en-US',
  timezoneId: 'America/New_York',
  baseURL: url(E2E_PORT),
  reducedMotion: 'reduce' as const,
  actionTimeout: 15_000,
  trace: 'retain-on-failure' as const,
};

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: CI ? 1 : 0,
  forbidOnly: CI,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  outputDir: './test-results',
  webServer: {
    // The real stack: building and seeding the devworld box takes ~20 s.
    command: 'node packages/devworld/e2e/stack.ts',
    url: `${url(E2E_CONTROL_PORT)}/state`,
    env: { E2E_PORT: String(E2E_PORT), E2E_CONTROL_PORT: String(E2E_CONTROL_PORT) },
    reuseExistingServer: !CI,
    timeout: 240_000,
    stdout: 'pipe',
    // Without this Playwright SIGKILLs the process group: the stack never removes its data root
    // (live box plus two templates) from the temp dir.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
  },
  projects: [
    {
      name: 'e2e-chromium',
      // Full Chromium (new headless): the headless shell has no notification permission (push spec).
      use: { ...devices['Desktop Chrome'], ...journey, channel: 'chromium', launchOptions: { args: webgl } },
    },
    {
      name: 'e2e-iphone',
      grep: /@mobile/,
      use: { ...devices['iPhone 15'], ...journey },
    },
  ],
});
