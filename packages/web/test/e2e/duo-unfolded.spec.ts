import type { Page } from '@playwright/test';
import { composer, expect, lastAnswer, send, test } from './fixtures';

/**
 * Unfolded iPhone Duo layouts:
 * - Unfolded landscape (book posture, Safari SVH): 951 × 585 px (native 890 × 626 px)
 * - Unfolded portrait: 669 × 867 px (native 626 × 890 px)
 *
 * Short height in unfolded landscape (~585px, shrinking further when the iOS keyboard opens) and
 * tablet-like width with touch input (`pointer: coarse`) exposed clipping in QuickMenu, Dialogs,
 * SearchOverlay, Composer and Settings' sidebar.
 */

const DUO_LANDSCAPE = { width: 951, height: 585 };
const DUO_PORTRAIT = { width: 669, height: 867 };

/** Simulates iOS Safari's visualViewport shrinking when the on-screen keyboard appears. */
async function installKeyboardMock(page: Page) {
  await page.addInitScript(() => {
    const vv = Object.assign(new EventTarget(), {
      width: window.innerWidth,
      height: window.innerHeight,
      offsetTop: 0,
      offsetLeft: 0,
      pageTop: 0,
      pageLeft: 0,
      scale: 1,
    });
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vv });
    (window as unknown as { keyboard(px: number): void }).keyboard = (px) => {
      vv.width = window.innerWidth;
      vv.height = window.innerHeight - px;
      vv.dispatchEvent(new Event('resize'));
    };
  });
}

test.describe('iPhone Duo unfolded landscape (951x585)', () => {
  test.use({ viewport: DUO_LANDSCAPE, hasTouch: true });

  test('QuickMenu stays completely inside the viewport in a 2-column grid', async ({ page, convo }) => {
    await convo();
    await page.getByRole('button', { name: 'Quick actions' }).click();
    const menu = page.getByRole('menu', { name: 'Quick actions' });
    await expect(menu).toBeVisible();

    // Wait for spring animation to settle.
    await expect
      .poll(async () => {
        const box = await menu.boundingBox();
        return box ? box.y >= 0 && box.y + box.height <= DUO_LANDSCAPE.height : false;
      })
      .toBe(true);

    const first = menu.getByRole('menuitem').first();
    const last = menu.getByRole('menuitem').last();
    const [firstBox, lastBox, menuBox] = await Promise.all([
      first.boundingBox(),
      last.boundingBox(),
      menu.boundingBox(),
    ]);
    expect(menuBox!.y).toBeGreaterThanOrEqual(4);
    expect(firstBox!.y).toBeGreaterThanOrEqual(0);
    expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(DUO_LANDSCAPE.height);
    // Uses 2 columns on wide short viewports so all 11 Convo actions fit without vertical clipping.
    const cols = await menu
      .getByRole('menuitem')
      .evaluateAll((els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().left))).size);
    expect(cols).toBe(2);
  });

  test('Dialogs stay inside the short viewport with keyboard open and keep their Close button', async ({
    page,
    convo,
  }) => {
    await installKeyboardMock(page);
    await convo();
    await page.getByRole('button', { name: 'Quick actions' }).click();
    await page.getByRole('menuitem', { name: 'Create memory' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create memory' });
    await expect(dialog).toBeVisible();

    // Even above 640px width, unfolded landscape keeps the dialog Close button visible.
    const close = dialog.getByTestId('dialog-close');
    await expect(close).toBeVisible();

    // With an iOS keyboard covering 260px of the 585px viewport, the dialog fits above it.
    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(260));
    const keyboardTop = DUO_LANDSCAPE.height - 260;
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox();
        return box ? box.y >= 0 && Math.round(box.y + box.height) <= keyboardTop : false;
      })
      .toBe(true);

    await close.click();
    await expect(dialog).toBeHidden();
  });

  test('SearchOverlay stays above the keyboard on unfolded landscape', async ({ page, convo }) => {
    await installKeyboardMock(page);
    await convo();
    await page.getByRole('button', { name: 'Search conversations' }).click();
    const dialog = page.getByRole('dialog', { name: 'Search conversations' });
    await expect(dialog).toBeVisible();

    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(260));
    const keyboardTop = DUO_LANDSCAPE.height - 260;
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox();
        return box ? box.y >= 0 && Math.round(box.y + box.height) <= keyboardTop : false;
      })
      .toBe(true);
  });

  test('long draft in Composer clamps to visualViewport height so messages stay visible', async ({ page, convo }) => {
    await installKeyboardMock(page);
    await convo();
    await send(page, 'hello there');
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');

    const field = composer(page);
    await field.focus();
    await field.fill(Array.from({ length: 14 }, (_, i) => `Line ${i + 1} of a long message`).join('\n'));
    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(280));

    const keyboardTop = DUO_LANDSCAPE.height - 280;
    await expect
      .poll(async () => {
        const box = await field.boundingBox();
        return box ? Math.round(box.height) : 999;
      })
      .toBeLessThanOrEqual(104);

    const bar = await page.getByTestId('bottom-bar').boundingBox();
    expect(Math.round(bar!.y + bar!.height)).toBe(keyboardTop);
    // Conversation list still has readable height above the composer.
    expect(Math.round(bar!.y)).toBeGreaterThanOrEqual(120);
  });

  test('Settings sidebar stays clear above the floating bottom bar', async ({ page, convo }) => {
    await convo();
    await page.goto('/settings/audio');
    const sidebar = page.getByTestId('settings-sidebar');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(sidebar).toBeVisible();
    const [sb, bottomNav] = await Promise.all([sidebar.boundingBox(), nav.boundingBox()]);
    expect(sb!.y + sb!.height).toBeLessThanOrEqual(bottomNav!.y);
  });
});

test.describe('iPhone Duo unfolded portrait (669x867)', () => {
  test.use({ viewport: DUO_PORTRAIT, hasTouch: true });

  test('Convo and Settings render cleanly without horizontal overflow', async ({ page, convo }) => {
    await convo();
    await expect(page.getByTestId('thread-header')).toBeVisible();
    await expect(page.getByTestId('bottom-bar')).toBeVisible();
    // Header scrim must stay a soft frost across tall top safe areas (no opaque 88% top slab).
    const scrimBg = await page
      .getByTestId('thread-header')
      .evaluate((el) => getComputedStyle(el, '::before').backgroundImage);
    expect(scrimBg).toContain('linear-gradient');
    expect(scrimBg).not.toContain('0.88');
    const convoOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(convoOverflow).toBeLessThanOrEqual(0);

    await page.goto('/settings/models');
    await expect(page.getByRole('heading', { level: 1, name: 'Models' })).toBeVisible();
    const settingsOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(settingsOverflow).toBeLessThanOrEqual(0);

    // Canvas fills the full viewport flush at (0, 0) without blur filters or negative-inset hacks,
    // and stays flush across portrait ↔ landscape rotation.
    const canvasMetrics = () =>
      page.getByTestId('canvas').evaluate((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const pool = el.querySelector('.ot-pool');
        const poolFilter = pool ? getComputedStyle(pool).filter : '';
        return {
          top: Math.round(r.top),
          left: Math.round(r.left),
          width: Math.round(r.width),
          height: Math.round(r.height),
          overflow: cs.overflow,
          poolFilter,
        };
      });

    expect(await canvasMetrics()).toEqual({
      top: 0,
      left: 0,
      width: DUO_PORTRAIT.width,
      height: DUO_PORTRAIT.height,
      overflow: 'clip',
      poolFilter: 'none',
    });

    // Rotate unfolded portrait -> landscape -> portrait and verify canvas & layout stay aligned.
    await page.setViewportSize(DUO_LANDSCAPE);
    await page.evaluate(() => window.dispatchEvent(new Event('orientationchange')));
    await expect.poll(canvasMetrics).toEqual({
      top: 0,
      left: 0,
      width: DUO_LANDSCAPE.width,
      height: DUO_LANDSCAPE.height,
      overflow: 'clip',
      poolFilter: 'none',
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await expect(page.getByTestId('settings-sidebar')).toBeVisible();

    await page.setViewportSize(DUO_PORTRAIT);
    await page.evaluate(() => window.dispatchEvent(new Event('orientationchange')));
    await expect.poll(canvasMetrics).toEqual({
      top: 0,
      left: 0,
      width: DUO_PORTRAIT.width,
      height: DUO_PORTRAIT.height,
      overflow: 'clip',
      poolFilter: 'none',
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
});

test.describe('iPhone Duo outer display', () => {
  test.use({ viewport: { width: 382, height: 580 }, hasTouch: true });

  test('Quick actions fit around a draft and follow the keyboard and rotation @mobile', async ({ page, convo }) => {
    await installKeyboardMock(page);
    await convo();
    await composer(page).fill('One\nTwo\nThree\nFour');
    const trigger = page.getByRole('button', { name: 'Quick actions' });
    await trigger.tap();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const menu = page.getByRole('menu', { name: 'Quick actions' });
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    for (const [width, height, keyboard] of [
      [382, 580, 0],
      [594, 368, 0],
      [669, 867, 300],
      [951, 585, 260],
      [385, 571, 210],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate((px) => (window as unknown as { keyboard(px: number): void }).keyboard(px), keyboard);
      await expect
        .poll(async () => {
          const rect = await menu.boundingBox();
          return (
            !!rect &&
            rect.y >= 0 &&
            rect.x >= 0 &&
            rect.x + rect.width <= width + 1 &&
            rect.y + rect.height <= height - keyboard - 44
          );
        })
        .toBe(true);
      await page.keyboard.press('End');
      const last = menu.getByRole('menuitem').last();
      await expect(last).toBeFocused();
      await expect(last).toBeInViewport();
      await page.keyboard.press('Home');
      await expect(menu.getByRole('menuitem').first()).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(composer(page)).toHaveValue('One\nTwo\nThree\nFour');
  });

  test('the install prompt gives back its space while typing @mobile', async ({ page, convo, isMobile }) => {
    test.skip(!isMobile, 'iOS Safari only');
    await installKeyboardMock(page);
    await convo();
    const hint = page.getByTestId('install-hint');
    await expect(hint).toBeVisible();
    await composer(page).focus();
    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(250));
    await expect(hint).toBeHidden();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--bar-notice')))
      .toBe('0px');
    await composer(page).blur();
    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(0));
    await expect(hint).toBeVisible();
  });
});
