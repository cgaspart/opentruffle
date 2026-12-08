import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';
import { E2E_CONTROL_PORT, E2E_PORT } from './packages/devworld/e2e/config.ts';

/**
 * Every Playwright suite in one run (§7.1 E2E UI): `pnpm test:e2e` builds the workspace, then
 * runs
 *
 *   e2e-*       cross-view journeys (tests/e2e) against the REAL server + mock-llm + built PWA,
 *               seeded with the devworld (packages/devworld/e2e/stack.ts)
 *   web-*       shell, Convo and login against the PWA's fake backend (packages/web/test/e2e)
 *   home-*      Home cards, stories and the card ask flow (packages/web/test/home)
 *   map-*       Map zoom, breadcrumb, constellation, ask highlight (packages/web/test/map)
 *   dream-*     Dream gallery, detail, rollback (packages/web/test/dream)
 *   settings-*  Settings sections and onboarding (packages/web/test/{settings,onboarding})
 *
 * Desktop Chromium runs every spec; WebKit with an iPhone 15 profile runs the specs tagged
 * `@mobile`. Each suite's backend holds state, so everything runs on one worker. Pick suites
 * with `--project`, e.g. `pnpm exec playwright test --project 'e2e-*'` (after `pnpm build`).
 */

const CI = !!process.env.CI;
const web = './packages/web';
const url = (port: number) => `http://127.0.0.1:${port}`;

const PORTS = {
  web: Number(process.env.E2E_WEB_PORT ?? 7391),
  settings: Number(process.env.E2E_SETTINGS_PORT ?? 7392),
  dream: Number(process.env.E2E_DREAM_PORT ?? 7393),
  map: Number(process.env.E2E_MAP_PORT ?? 7461),
  home: Number(process.env.E2E_HOME_PORT ?? 47613),
};

/** One `webServer` entry. */
type WebServer = Exclude<NonNullable<PlaywrightTestConfig['webServer']>, readonly unknown[]>;

/** The PWA fake backends (packages/web/test/**) serving `packages/web/dist/app`. */
const fakeBackend = (
  script: string,
  port: number,
  readyPath: string,
  extraEnv: Record<string, string> = {},
): WebServer => ({
  command: `node ${script}`,
  cwd: web,
  url: `${url(port)}${readyPath}`,
  env: { MOCK_STATIC: '1', MOCK_PORT: String(port), MOCK_TOKEN_MS: '12', ...extraEnv },
  reuseExistingServer: !CI,
  timeout: 60_000,
  stdout: 'pipe',
});

const common = { locale: 'en-US', timezoneId: 'Europe/Lisbon', trace: 'retain-on-failure' as const };
const phone = { ...devices['iPhone 15'] };
const desktop = { ...devices['Desktop Chrome'] };
/** Sigma draws with WebGL 2: SwiftShader in Chromium (no GPU on CI). */
const webgl = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
/** The journeys: the persona's zone; Home cards drift forever, which reads as "not stable". */
const journey = {
  ...common,
  timezoneId: 'America/New_York',
  baseURL: url(E2E_PORT),
  reducedMotion: 'reduce' as const,
  actionTimeout: 15_000,
};

export default defineConfig({
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  retries: CI ? 1 : 0,
  forbidOnly: CI,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  outputDir: './test-results',
  webServer: [
    {
      // The real stack: building and seeding the devworld box takes ~20 s.
      command: 'node packages/devworld/e2e/stack.ts',
      url: `${url(E2E_CONTROL_PORT)}/state`,
      env: { E2E_PORT: String(E2E_PORT), E2E_CONTROL_PORT: String(E2E_CONTROL_PORT) },
      reuseExistingServer: !CI,
      timeout: 240_000,
      stdout: 'pipe',
    },
    fakeBackend('test/mock/dev.ts', PORTS.web, '/__mock/state'),
    fakeBackend('test/settings/dev.ts', PORTS.settings, '/__mock/state'),
    fakeBackend('test/dream/dev.ts', PORTS.dream, '/__mock/state'),
    fakeBackend('test/map/dev.ts', PORTS.map, '/__mock/state', { MOCK_TOKEN_MS: '15' }),
    // A Home-only control route, so a different fake backend on this port is never reused. The
    // fixtures' wall-clock times ("today at 3pm") are computed in the server's zone.
    fakeBackend('test/home/mock/dev.ts', PORTS.home, '/__mock/home/state', { TZ: 'Europe/Lisbon' }),
  ],
  projects: [
    // ---- cross-view journeys against the real stack -------------------------------------------
    {
      name: 'e2e-chromium',
      testDir: './tests/e2e',
      testMatch: '**/*.spec.ts',
      timeout: 60_000,
      expect: { timeout: 10_000 },
      // Full Chromium (new headless): the headless shell has no notification permission (push spec).
      use: { ...desktop, ...journey, channel: 'chromium', launchOptions: { args: webgl } },
    },
    {
      name: 'e2e-iphone',
      testDir: './tests/e2e',
      testMatch: '**/*.spec.ts',
      grep: /@mobile/,
      timeout: 60_000,
      expect: { timeout: 10_000 },
      use: { ...phone, ...journey },
    },

    // ---- the PWA against its fake backends --------------------------------------------------------
    {
      name: 'web-chromium',
      testDir: `${web}/test/e2e`,
      testMatch: '**/*.spec.ts',
      use: { ...desktop, ...common, baseURL: url(PORTS.web), serviceWorkers: 'block' },
    },
    {
      name: 'web-iphone',
      testDir: `${web}/test/e2e`,
      testMatch: '**/*.spec.ts',
      grep: /@mobile/,
      use: { ...phone, ...common, baseURL: url(PORTS.web), serviceWorkers: 'block' },
    },
    ...(['chromium', 'iphone'] as const).map((d) => ({
      name: `home-${d}`,
      testDir: `${web}/test/home/e2e`,
      testMatch: '**/*.spec.ts',
      ...(d === 'iphone' ? { grep: /@mobile/ } : {}),
      // Baselines are per platform (font rasterisation differs between macOS and Linux); a
      // platform without baselines records them on its first run.
      snapshotPathTemplate: `{testDir}/__screenshots__/{testFileName}/{arg}-${d}-{platform}{ext}`,
      expect: {
        toHaveScreenshot: {
          animations: 'disabled' as const,
          caret: 'hide' as const,
          scale: 'css' as const,
          maxDiffPixelRatio: 0.01,
        },
      },
      use: {
        ...(d === 'chromium' ? { ...desktop, viewport: { width: 1280, height: 900 } } : phone),
        ...common,
        baseURL: url(PORTS.home),
        serviceWorkers: 'block' as const,
        // Cards drift forever, which Playwright's actionability check reads as "not stable"; the
        // drift itself is covered by a test that turns motion back on.
        reducedMotion: 'reduce' as const,
      },
    })),
    {
      name: 'map-chromium',
      testDir: `${web}/test/map/e2e`,
      testMatch: '**/*.spec.ts',
      timeout: 40_000,
      expect: { timeout: 8_000 },
      use: {
        ...desktop,
        ...common,
        viewport: { width: 1280, height: 800 },
        baseURL: url(PORTS.map),
        serviceWorkers: 'block',
        launchOptions: { args: webgl },
      },
    },
    {
      name: 'map-iphone',
      testDir: `${web}/test/map/e2e`,
      testMatch: '**/*.spec.ts',
      grep: /@mobile/,
      timeout: 40_000,
      expect: { timeout: 8_000 },
      use: { ...phone, ...common, baseURL: url(PORTS.map), serviceWorkers: 'block' },
    },
    {
      name: 'dream-chromium',
      testDir: `${web}/test/dream`,
      testMatch: '**/*.spec.ts',
      use: { ...desktop, ...common, baseURL: url(PORTS.dream), serviceWorkers: 'block' },
    },
    {
      name: 'dream-iphone',
      testDir: `${web}/test/dream`,
      testMatch: '**/*.spec.ts',
      grep: /@mobile/,
      use: { ...phone, ...common, baseURL: url(PORTS.dream), serviceWorkers: 'block' },
    },
    ...(['chromium', 'iphone'] as const).map((d) => ({
      name: `settings-${d}`,
      testDir: `${web}/test`,
      testMatch: ['settings/e2e/**/*.spec.ts', 'onboarding/**/*.spec.ts'],
      ...(d === 'iphone' ? { grep: /@mobile/ } : {}),
      timeout: 45_000,
      expect: { timeout: 8_000 },
      use: {
        ...(d === 'chromium' ? desktop : phone),
        ...common,
        baseURL: url(PORTS.settings),
        serviceWorkers: 'block' as const,
      },
    })),
  ],
});
