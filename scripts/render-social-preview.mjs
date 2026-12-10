#!/usr/bin/env node
/**
 * Renders the 1280x640 GitHub social preview PNG (`assets/social-preview.png`)
 * using the app's dusk-glass visual tokens, bundled variable fonts, and real
 * UI screenshots from `docs/screenshots/`.
 *
 *   node scripts/render-social-preview.mjs
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const { chromium } = require('@playwright/test');

const dataUrl = (relPath, mime) => `data:${mime};base64,${readFileSync(join(root, relPath)).toString('base64')}`;

const fontPkgDir = (pkg) => dirname(require.resolve(`${pkg}/package.json`, { paths: [join(root, 'packages/web')] }));

const newsreaderNormal = dataUrl(
  join(
    fontPkgDir('@fontsource-variable/newsreader').replace(`${root}/`, ''),
    'files/newsreader-latin-opsz-normal.woff2',
  ),
  'font/woff2',
);
const newsreaderItalic = dataUrl(
  join(
    fontPkgDir('@fontsource-variable/newsreader').replace(`${root}/`, ''),
    'files/newsreader-latin-opsz-italic.woff2',
  ),
  'font/woff2',
);
const instrumentSans = dataUrl(
  join(
    fontPkgDir('@fontsource-variable/instrument-sans').replace(`${root}/`, ''),
    'files/instrument-sans-latin-wdth-normal.woff2',
  ),
  'font/woff2',
);

const iconSvg = dataUrl('assets/icon.svg', 'image/svg+xml');
const dreamShot = dataUrl('docs/screenshots/dream-dark.webp', 'image/webp');
const homeShot = dataUrl('docs/screenshots/home-dark.webp', 'image/webp');
const mapShot = dataUrl('docs/screenshots/map-dark.webp', 'image/webp');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @font-face {
    font-family: "Newsreader Variable";
    src: url("${newsreaderNormal}") format("woff2");
    font-weight: 200 800;
    font-style: normal;
  }
  @font-face {
    font-family: "Newsreader Variable";
    src: url("${newsreaderItalic}") format("woff2");
    font-weight: 200 800;
    font-style: italic;
  }
  @font-face {
    font-family: "Instrument Sans Variable";
    src: url("${instrumentSans}") format("woff2");
    font-weight: 400 700;
    font-style: normal;
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }

  html, body {
    width: 1280px;
    height: 640px;
    overflow: hidden;
    background: #13101d;
    color: #ece8f7;
    font-family: "Instrument Sans Variable", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  .canvas {
    position: relative;
    width: 1280px;
    height: 640px;
    padding: 58px 64px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    background:
      radial-gradient(640px 460px at 14% 12%, rgba(184, 97, 63, 0.34), transparent 68%),
      radial-gradient(620px 520px at 86% 84%, rgba(90, 69, 201, 0.44), transparent 68%),
      radial-gradient(500px 400px at 56% 102%, rgba(163, 63, 114, 0.28), transparent 68%),
      linear-gradient(155deg, #191527 0%, #13101d 55%, #0e0b16 100%);
  }

  .canvas::after {
    content: "";
    position: absolute;
    inset: 0;
    background-image: radial-gradient(rgba(236, 232, 247, 0.06) 1px, transparent 1px);
    background-size: 28px 28px;
    mask-image: linear-gradient(180deg, rgba(0, 0, 0, 0.45), transparent 85%);
    pointer-events: none;
  }

  .left {
    position: relative;
    z-index: 2;
    width: 615px;
    display: flex;
    flex-direction: column;
    gap: 24px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 16px;
  }

  .logo {
    width: 52px;
    height: 52px;
    filter: drop-shadow(0 8px 20px rgba(143, 125, 242, 0.35));
  }

  .wordmark {
    font-family: "Newsreader Variable", Georgia, serif;
    font-size: 30px;
    font-weight: 500;
    letter-spacing: -0.02em;
    color: #f4f1fc;
  }

  .badge {
    margin-left: 6px;
    padding: 5px 12px;
    border-radius: 999px;
    background: rgba(171, 157, 255, 0.14);
    border: 1px solid rgba(171, 157, 255, 0.28);
    color: #cfc6ff;
    font-size: 13px;
    font-weight: 500;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .headline {
    font-family: "Newsreader Variable", Georgia, serif;
    font-size: 62px;
    font-weight: 450;
    line-height: 1.05;
    letter-spacing: -0.028em;
    color: #f6f3fd;
  }

  .headline .accent {
    font-style: italic;
    background: linear-gradient(96deg, #ffc8a8 0%, #f596b8 48%, #b3a4ff 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  .sub {
    font-size: 21px;
    line-height: 1.48;
    color: #c3bdd8;
    max-width: 550px;
    font-weight: 400;
  }

  .pills {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, max-content));
    gap: 12px 14px;
    margin-top: 4px;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 10px 16px;
    border-radius: 14px;
    background: rgba(36, 31, 52, 0.72);
    border: 1px solid rgba(236, 232, 247, 0.13);
    box-shadow: 0 1px 0 rgba(255, 255, 255, 0.06) inset, 0 10px 26px -14px rgba(0, 0, 0, 0.7);
    color: #ece8f7;
    font-size: 15.5px;
    font-weight: 500;
    white-space: nowrap;
  }

  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex: none;
  }

  .dot-dream { background: #f08cb4; box-shadow: 0 0 10px #f08cb4; }
  .dot-memory { background: #ffb48c; box-shadow: 0 0 10px #ffb48c; }
  .dot-agent { background: #ab9dff; box-shadow: 0 0 10px #ab9dff; }
  .dot-local { background: #6fd1b3; box-shadow: 0 0 10px #6fd1b3; }

  .right {
    position: relative;
    z-index: 2;
    width: 540px;
    height: 540px;
  }

  .shot {
    position: absolute;
    border-radius: 18px;
    overflow: hidden;
    background: #181326;
    border: 1px solid rgba(236, 232, 247, 0.16);
    box-shadow:
      0 1px 0 rgba(255, 255, 255, 0.12) inset,
      0 26px 60px -16px rgba(4, 2, 12, 0.85),
      0 0 0 1px rgba(15, 13, 23, 0.6);
  }

  .shot img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .shot-label {
    position: absolute;
    padding: 5px 12px;
    border-radius: 999px;
    background: rgba(18, 14, 30, 0.86);
    border: 1px solid rgba(236, 232, 247, 0.18);
    color: #f3effc;
    font-size: 12.5px;
    font-weight: 500;
    letter-spacing: 0.02em;
    backdrop-filter: blur(8px);
  }

  /* Back-top-left: Home feed */
  .shot-home {
    top: 4px;
    left: 0;
    width: 348px;
    height: 220px;
    transform: rotate(-1.8deg);
    opacity: 0.96;
  }
  .shot-home .shot-label {
    top: 12px;
    right: 12px;
  }

  /* Back-bottom-right: Context Map */
  .shot-map {
    bottom: 6px;
    right: 0;
    width: 356px;
    height: 224px;
    transform: rotate(1.6deg);
    opacity: 0.97;
  }
  .shot-map img {
    object-position: center 44%;
  }
  .shot-map .shot-label {
    bottom: 12px;
    right: 12px;
  }

  /* Front-center hero: Dream view */
  .shot-dream {
    top: 132px;
    left: 62px;
    width: 422px;
    height: 264px;
    z-index: 3;
    border-color: rgba(240, 140, 180, 0.42);
    box-shadow:
      0 1px 0 rgba(255, 255, 255, 0.18) inset,
      0 32px 72px -12px rgba(4, 2, 12, 0.94),
      0 0 46px -12px rgba(240, 140, 180, 0.42);
  }
  .shot-dream img {
    object-position: center 16%;
  }
  .shot-dream .shot-label {
    bottom: 12px;
    left: 12px;
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="left">
      <div class="brand">
        <img class="logo" src="${iconSvg}" alt="" />
        <span class="wordmark">opentruffle</span>
        <span class="badge">Open Source</span>
      </div>

      <h1 class="headline">
        Your private AI<br />
        that learns <span class="accent">while<br />you sleep.</span>
      </h1>

      <p class="sub">
        Always-on personal AI running on hardware you own. No cloud inference. No subscriptions.
      </p>

      <div class="pills">
        <div class="pill"><span class="dot dot-dream"></span>Nightly QLoRA Dream</div>
        <div class="pill"><span class="dot dot-memory"></span>Local Memory &amp; Map</div>
        <div class="pill"><span class="dot dot-agent"></span>Autonomous MCP Agents</div>
        <div class="pill"><span class="dot dot-local"></span>100% Local · Air-Gap Ready</div>
      </div>
    </div>

    <div class="right">
      <div class="shot shot-home">
        <img src="${homeShot}" alt="" />
        <span class="shot-label">Proactive Home</span>
      </div>
      <div class="shot shot-map">
        <img src="${mapShot}" alt="" />
        <span class="shot-label">Context Map</span>
      </div>
      <div class="shot shot-dream">
        <img src="${dreamShot}" alt="" />
        <span class="shot-label">Dream · Nightly Fine-Tuning</span>
      </div>
    </div>
  </div>
</body>
</html>`;

const browser = await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const outPath = join(root, 'assets/social-preview.png');
  await page.screenshot({ path: outPath, type: 'png' });
  console.log(`wrote ${outPath}`);
} finally {
  await browser.close();
}
