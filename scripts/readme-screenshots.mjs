#!/usr/bin/env node
/**
 * Captures the README screenshots from a freshly started demo stack.
 *
 *   pnpm build
 *   pnpm --filter @opentruffle/devworld stack          # in another terminal
 *   node scripts/readme-screenshots.mjs [base-url]     # from the repository root
 *
 * Writes `docs/screenshots/*.webp` when `cwebp` is on the PATH, and leaves the PNG captures in
 * `test-results/readme-screenshots/` either way. Start from a fresh stack: the Convo capture adds
 * turns to the Main thread, so a second run against the same stack shows them twice.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const { chromium, devices } = require('@playwright/test');

const base = process.argv[2] ?? 'http://127.0.0.1:7480';
const pngDir = join(root, 'test-results', 'readme-screenshots');
const webpDir = join(root, 'docs', 'screenshots');
mkdirSync(pngDir, { recursive: true });
mkdirSync(webpDir, { recursive: true });

/** Software WebGL (SwiftShader) so the Map draws the same on every machine. */
const browser = await chromium.launch({
  channel: 'chromium',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});

/** A signed-in page: `device` is 'desktop' (1440×900 at 2x) or 'phone' (iPhone 15). */
async function open(theme, device) {
  const profile =
    device === 'phone'
      ? { ...devices['iPhone 15'], defaultBrowserType: undefined }
      : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 };
  const context = await browser.newContext({
    ...profile,
    baseURL: base,
    colorScheme: theme,
    locale: 'en-US',
    timezoneId: 'America/New_York',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error(`[pageerror] ${e.message}`));
  const res = await page.request.post('/api/auth/login', {
    data: { passphrase: 'devworld e2e passphrase', device_name: 'Screenshots' },
  });
  if (res.status() !== 200) throw new Error(`sign-in failed: ${res.status()} ${await res.text()}`);
  return { context, page };
}

async function settle(page, ms = 1800) {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(ms);
}

const captured = [];
async function shot(page, name) {
  const file = join(pngDir, `${name}.png`);
  await page.screenshot({ path: file });
  captured.push(name);
  console.log(file);
}

/** Where the cluster labels are on screen right now. */
const labelBoxes = (page) =>
  page.getByTestId('cluster-label').evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    }),
  );
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Pans the Map by dragging from a spot that no label covers. */
async function pan(page, boxes, dx, dy) {
  const { width, height } = page.viewportSize();
  const clear = (p) =>
    boxes.every((b) => p.x < b.x - 40 || p.x > b.x + b.w + 40 || p.y < b.y - 40 || p.y > b.y + b.h + 40);
  const start = [0.15, 0.85, 0.3, 0.7, 0.5]
    .flatMap((fx) => [0.3, 0.6, 0.45].map((fy) => ({ x: width * fx, y: height * fy })))
    .find(clear);
  if (!start) return;
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + dx, start.y + dy, { steps: 24 });
  await page.waitForTimeout(200);
  await page.mouse.up();
  await page.waitForTimeout(800);
}

/**
 * The Map opens zoomed out to fit every cluster, which leaves the dots small. Step in on the
 * densest part and centre it. The layout differs on every stack start, so this measures the
 * labels instead of using fixed coordinates.
 */
async function mapCloseUp(page) {
  await page.goto('/map');
  await settle(page, 9000); // software WebGL takes a few seconds to draw the first frame
  const { width, height } = page.viewportSize();
  const target = { x: width / 2, y: height * 0.46 };

  const home = await labelBoxes(page);
  await page.mouse.move(median(home.map((b) => b.cx)), median(home.map((b) => b.cy)));
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(1500);

  // First bring the dense part to the middle, then centre whatever labels ended up in view.
  const zoomed = await labelBoxes(page);
  await pan(page, zoomed, target.x - median(zoomed.map((b) => b.cx)), target.y - median(zoomed.map((b) => b.cy)));
  const near = await labelBoxes(page);
  const inView = near.filter((b) => b.cx > 0 && b.cx < width && b.cy > 0 && b.cy < height);
  if (inView.length > 1) {
    const mid = (vs) => (Math.min(...vs) + Math.max(...vs)) / 2;
    await pan(page, near, target.x - mid(inView.map((b) => b.cx)), target.y - mid(inView.map((b) => b.cy)));
  }
  await page.mouse.move(width / 2, height - 30);
  await page.waitForTimeout(2500);
}

/** Only the iPhone install hint: a broader "Dismiss" match would also close a Home card. */
async function dismissInstallHint(page) {
  const hint = page.getByTestId('install-hint');
  const button = hint.getByRole('button', { name: 'Dismiss' });
  if (await button.isVisible().catch(() => false)) {
    await button.click();
    await hint.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {});
  }
}

const composer = (page) => page.locator('textarea[id^="composer-"]');
async function send(page, text) {
  await composer(page).fill(text);
  await page.getByTestId('send').click();
}
async function answered(page, text) {
  await page.locator('[data-role="assistant"]').last().filter({ hasText: text }).waitFor({ timeout: 30000 });
  await page.waitForTimeout(600);
}

for (const theme of ['light', 'dark']) {
  const { context, page } = await open(theme, 'desktop');
  await page.goto('/');
  await settle(page, 2500);
  await shot(page, `home-${theme}`);

  await mapCloseUp(page);
  await shot(page, `map-${theme}`);

  await page.goto('/dream');
  await settle(page, 2000);
  await shot(page, `dream-${theme}`);

  await page.goto('/settings/memory');
  await settle(page, 2000);
  await shot(page, `memory-${theme}`);

  // Convo last: the first pass adds a recall, a booking and a pending approval to the Main thread.
  await page.goto('/convo');
  await composer(page).waitFor();
  if (theme === 'light') {
    await send(page, 'What was the restaurant Sam recommended?');
    await answered(page, 'The Pergola');
    await send(page, 'Yes, book it');
    await answered(page, 'You have a table for 2 at The Pergola');
    await send(page, 'Please uninstall the old weather app');
    await page.getByTestId('approval').last().waitFor({ timeout: 30000 });
    await page.waitForTimeout(1200);
    await page.mouse.move(720, 40);
  } else {
    await settle(page, 1500);
  }
  await shot(page, `convo-${theme}`);
  await context.close();
}

{
  const { context, page } = await open('dark', 'phone');
  for (const [route, name, wait] of [
    ['/', 'phone-home', 2500],
    ['/convo', 'phone-convo', 2000],
    ['/map', 'phone-map', 9000],
    ['/dream', 'phone-dream', 2000],
  ]) {
    await page.goto(route);
    await settle(page, wait);
    await dismissInstallHint(page);
    await page.waitForTimeout(400);
    await shot(page, name);
  }
  await context.close();
}

await browser.close();

if (spawnSync('cwebp', ['-version']).status === 0) {
  for (const name of captured) {
    const width = name.startsWith('phone-') ? '780' : '2000';
    const args = ['-quiet', '-q', '84', '-m', '6', '-sharp_yuv', '-resize', width, '0'];
    execFileSync('cwebp', [...args, join(pngDir, `${name}.png`), '-o', join(webpDir, `${name}.webp`)]);
  }
  console.log(`wrote ${captured.length} files to ${webpDir}`);
} else {
  console.log(`cwebp not found: PNG captures are in ${pngDir}; convert them to docs/screenshots/*.webp`);
}
