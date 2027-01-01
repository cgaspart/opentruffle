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
  // The previous reply can still be the last one while the new turn starts.
  const previous = await lastAnswer(page).getAttribute('data-node-id');
  await send(page, text);
  await expect(lastAnswer(page)).not.toHaveAttribute('data-node-id', previous!);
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

async function installKeyboardMock(page: Page) {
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
}

test.describe('unfolded phone with the keyboard open', () => {
  test.use({ viewport: { width: 951, height: 585 }, hasTouch: true });

  test('reply, attachment and long draft leave room to read the conversation @mobile', async ({ page, convo }) => {
    await installKeyboardMock(page);
    await convo();
    await lastAnswer(page).getByRole('button', { name: 'Reply' }).click();
    await page.getByTestId('file-input').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('follow-up notes'),
    });
    await expect(page.getByTestId('upload')).toHaveAttribute('data-state', 'done');
    await composer(page).fill('Notes for tomorrow.\n'.repeat(12));
    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(280));
    const bar = page.getByTestId('bottom-bar');
    await expect.poll(async () => Math.round((await bar.boundingBox())!.y)).toBeGreaterThanOrEqual(110);
    const [barBox, reply, file] = await Promise.all([
      bar.boundingBox(),
      page.getByTestId('reply-preview').boundingBox(),
      page.getByTestId('upload').boundingBox(),
    ]);
    expect(Math.round(barBox!.y + barBox!.height)).toBe(305);
    expect(reply!.x + reply!.width).toBeLessThanOrEqual(file!.x);
    expect(file!.x + file!.width).toBeLessThanOrEqual(951);
    expect(reply!.y).toBeLessThan(file!.y + file!.height);
  });
});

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
    // Measure the first resized frame, before a later row measurement could re-pin the list.
    // WebKit can take several hundred milliseconds to deliver the resize on a busy machine.
    const firstResize = await list.evaluateHandle((el) => {
      const height = el.clientHeight;
      const gap = new Promise<number>((resolve) => {
        const observer = new ResizeObserver(() => {
          if (el.clientHeight >= height) return;
          observer.disconnect();
          resolve(Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
        });
        observer.observe(el);
      });
      return { gap };
    });
    await page.setViewportSize({ width: PHONE.width, height: 520 });
    expect(await firstResize.evaluate((frame) => frame.gap)).toBeLessThan(2);
    await firstResize.dispose();
    const answer = await lastAnswer(page).boundingBox();
    const field = await composer(page).boundingBox();
    expect(answer!.y + answer!.height).toBeLessThanOrEqual(field!.y);
    await expect(page.getByRole('button', { name: /latest/i })).toHaveCount(0);

    await page.setViewportSize(PHONE);
    await expect.poll(() => gapBelow(page)).toBeLessThan(2);
  });

  test('lifts the composer and the list above an iOS-style keyboard @mobile', async ({ page, convo }) => {
    await installKeyboardMock(page);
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
      const scrim = getComputedStyle(el, '::before');
      return {
        top: el.getBoundingClientRect().top,
        padding: cs.paddingTop,
        scrimTop: scrim.top,
        image: scrim.backgroundImage,
        blur: scrim.backdropFilter || scrim.getPropertyValue('-webkit-backdrop-filter'),
      };
    });
    // The element that starts at y=0 carries the scrim (its `::before`, pinned to its top edge);
    // the safe-area padding sits inside it.
    expect(style.top).toBe(0);
    expect(style.padding).toBe('0px');
    expect(style.scrimTop).toBe('0px');
    expect(style.image).toContain('gradient');
    // Messages scrolling under the title are frosted, not shown crisp behind it.
    expect(style.blur).toContain('blur');
    await expect(page.getByTestId('thread-title')).toBeVisible();
  });

  test('the reject note keeps its height when the card stacks @mobile', async ({ page, convo }) => {
    await convo();
    await send(page, 'Reserve the taberna for tonight');
    const card = page.getByTestId('approval');
    await card.getByRole('button', { name: 'Reject' }).click();
    const note = card.getByPlaceholder('Tell it why (optional)');
    await expect(note).toBeVisible();
    // In the stacked layout the field used to be squeezed to about half its height.
    expect((await note.boundingBox())!.height).toBe(40);
  });

  test('a draft written while a reply streams leaves room to read it @mobile', async ({ page, convo }) => {
    await convo();
    await send(page, 'tell me a long story');
    await expect(page.getByTestId('interrupt')).toBeVisible();
    const empty = (await composer(page).boundingBox())!.width;
    await composer(page).fill('make it shorter');
    await expect(page.getByTestId('send')).toBeVisible();
    await expect(page.getByTestId('interrupt')).toBeVisible();
    // Send takes the mic's place instead of squeezing the text further.
    await expect(page.getByTestId('mic')).toBeHidden();
    expect((await composer(page).boundingBox())!.width).toBeGreaterThanOrEqual(empty - 1);
    await composer(page).fill('');
    await expect(page.getByTestId('mic')).toBeVisible();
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
