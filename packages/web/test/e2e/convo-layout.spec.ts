import type { Page } from '@playwright/test';
import { composer, expect, lastAnswer, send, test } from './fixtures';

/**
 * Convo's layout on a phone: the list keeps the newest message above the composer when the
 * viewport shrinks (the on-screen keyboard), the empty composer is one line, the header's scrim
 * covers the top edge and Markdown tables keep short columns readable.
 */

const PHONE = { width: 393, height: 852 };

/** Pixels between the bottom of the list's content and the bottom of what is visible. */
const gapBelow = (page: Page) =>
  page.getByTestId('message-list').evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));

async function answered(page: Page, text: string) {
  await send(page, text);
  await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');
  await expect.poll(() => gapBelow(page)).toBeLessThan(2);
  // Let the rows finish measuring: a late re-measure re-pins the list by itself, which would
  // hide whether a resize does.
  const height = () => page.getByTestId('message-list').evaluate((el) => el.scrollHeight);
  let last = -1;
  await expect
    .poll(
      async () => {
        const now = await height();
        const stable = now === last;
        last = now;
        return stable;
      },
      { intervals: [400] },
    )
    .toBe(true);
  await expect.poll(() => gapBelow(page)).toBeLessThan(2);
}

test.describe('convo layout on a phone', () => {
  test.use({ viewport: PHONE });

  test('keeps the newest message in view when the viewport shrinks for the keyboard @mobile', async ({
    page,
    convo,
  }) => {
    await convo();
    await answered(page, 'hello there');
    const list = page.getByTestId('message-list');
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

    // Android (interactive-widget=resizes-content) and desktop windows: the layout viewport shrinks.
    await composer(page).focus();
    await page.setViewportSize({ width: PHONE.width, height: 520 });
    // Right away, from the resize itself: not whenever some row happens to be re-measured later.
    await expect.poll(() => gapBelow(page), { timeout: 250 }).toBeLessThan(2);
    const answer = await lastAnswer(page).boundingBox();
    const field = await composer(page).boundingBox();
    expect(answer!.y + answer!.height).toBeLessThanOrEqual(field!.y);
    await expect(page.getByRole('button', { name: /latest/i })).toHaveCount(0);

    await page.setViewportSize(PHONE);
    await expect.poll(() => gapBelow(page)).toBeLessThan(2);
  });

  test('lifts the composer and the list above an iOS-style keyboard @mobile', async ({ page, convo }) => {
    // iOS keeps the layout viewport and shrinks only the visual viewport: stand one in for it.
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
        vv.height = window.innerHeight - px;
        vv.dispatchEvent(new Event('resize'));
      };
    });
    await convo();
    await answered(page, 'hello there');
    await composer(page).focus();

    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(300));
    const keyboardTop = PHONE.height - 300;
    await expect
      .poll(async () => {
        const bar = await page.getByTestId('bottom-bar').boundingBox();
        return Math.round(bar!.y + bar!.height);
      })
      .toBe(keyboardTop);
    await expect
      .poll(async () => {
        const list = await page.getByTestId('message-list').boundingBox();
        return Math.round(list!.y + list!.height);
      })
      .toBe(keyboardTop);
    await expect.poll(() => gapBelow(page)).toBeLessThan(2);
    const answer = await lastAnswer(page).boundingBox();
    const field = await composer(page).boundingBox();
    expect(answer!.y + answer!.height).toBeLessThanOrEqual(field!.y);
    expect(field!.y + field!.height).toBeLessThanOrEqual(keyboardTop);

    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(0));
    await expect
      .poll(async () => {
        const bar = await page.getByTestId('bottom-bar').boundingBox();
        return Math.round(bar!.y + bar!.height);
      })
      .toBe(PHONE.height);
    await expect.poll(() => gapBelow(page)).toBeLessThan(2);
  });

  test('the empty composer is one line, whatever its placeholder says @mobile', async ({ page, convo }) => {
    // Settings arrive after the first paint (so the placeholder first says "Ask opentruffle"),
    // and name the assistant with more than fits on one line.
    const name = 'Juniper of the Remarkably Long Name';
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await new Promise((r) => setTimeout(r, 400));
      await route.fulfill({ response: res, json: { ...body, assistant_name: name } });
    });
    await convo();
    const field = composer(page);
    const height = () => field.evaluate((el) => Math.round(el.getBoundingClientRect().height));
    await expect(field).toHaveAttribute('placeholder', `Ask ${name}`);
    await expect.poll(height).toBe(40);

    await field.fill('a long message that wraps onto a few lines in this narrow composer on a phone');
    await expect.poll(height).toBeGreaterThan(40);
    await field.fill('');
    await expect.poll(height).toBe(40);
  });

  test('the header scrim starts at the top edge @mobile', async ({ page, convo }) => {
    await convo();
    const header = page.getByTestId('thread-header');
    const style = await header.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { top: el.getBoundingClientRect().top, image: cs.backgroundImage, padding: cs.paddingTop };
    });
    // The element that starts at y=0 paints the scrim; the safe-area padding sits inside it.
    expect(style.top).toBe(0);
    expect(style.padding).toBe('0px');
    expect(style.image).toContain('gradient');
    await expect(page.getByTestId('thread-title')).toBeVisible();
  });

  test('a Markdown table keeps short columns on one line @mobile', async ({ page, convo }) => {
    await convo();
    await answered(page, 'compare the two tiles');
    const table = lastAnswer(page).locator('table');
    await expect(table).toBeVisible();
    const lines = await table.locator('th, td').evaluateAll((cells) =>
      cells.map((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        return { text: cell.textContent?.trim() ?? '', lines: tops.size };
      }),
    );
    for (const short of ['Option', 'Price', 'Zellige', '$1,900', 'Subway', '$1,200']) {
      expect(
        lines.find((l) => l.text === short),
        short,
      ).toEqual({ text: short, lines: 1 });
    }
    // The long column wraps between words instead.
    const notes = lines.find((l) => l.text.startsWith('handmade'));
    expect(notes?.lines).toBeGreaterThan(1);
  });
});
