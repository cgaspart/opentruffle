import type { Page } from '@playwright/test';
import { expect, test } from '../../e2e/fixtures.ts';

/**
 * Visual QA regressions on the Map: colliding cluster labels, constellation cards that clipped
 * their text or ran off the screen, highlights hidden under cards, and blank mood board collages.
 */

type Mock = { signIn(): Promise<void>; state(): Promise<{ sse: number }> };

async function openMap(page: Page, mock: Mock, path = '/map', world: Record<string, unknown> | null = null) {
  await mock.signIn();
  if (world) await page.request.post('/__mock/map', { data: world });
  await page.goto(path);
  await expect(page.getByTestId('map-view')).toBeVisible();
  await expect(page.locator('.sigma-container canvas').first()).toBeVisible();
  await expect.poll(async () => (await mock.state()).sse).toBeGreaterThan(0);
}

const shownLabels = (page: Page) => page.locator('[data-testid="cluster-label"][data-shown="true"]');

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const boxesOf = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }),
  );

const overlap = (a: Box, b: Box) =>
  Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0.5 &&
  Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0.5;

/** Labels settle a moment after the dots spread out. */
async function settledLabels(page: Page) {
  await expect(shownLabels(page).first()).toBeVisible();
  await page.waitForTimeout(1200);
}

async function expectLabelsApartAndTappable(page: Page) {
  const boxes = await boxesOf(page, '[data-testid="cluster-label"][data-shown="true"]');
  expect(boxes.length).toBeGreaterThan(2);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      expect(overlap(boxes[i]!, boxes[j]!), `labels ${i} and ${j} overlap`).toBe(false);
    }
  }
  // The centre of every visible label belongs to that label (a tap opens what it says).
  const hits = await shownLabels(page).evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return !!hit && e.contains(hit);
    }),
  );
  expect(hits.every(Boolean)).toBe(true);
}

test.describe('Map visual QA', () => {
  test('cluster labels never pile up, and a tap opens the cluster it names @mobile', async ({ page, mock }) => {
    await openMap(page, mock, '/map', { crowded: true });
    await settledLabels(page);
    await expectLabelsApartAndTappable(page);
    // Some of the eight packed topics had to step aside.
    const all = await page.locator('[data-testid="cluster-label"]').count();
    expect(await shownLabels(page).count()).toBeLessThan(all);

    const first = shownLabels(page).filter({ hasText: /Kitchen|Lisbon|Brooklyn|Priya|Atlas|Food|Coffee|Appointments/ });
    const name = (await first.first().getAttribute('aria-label'))!.replace(/, \d+ items?$/, '');
    const box = (await first.first().boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByTestId('crumb-current')).toHaveText(name);
  });

  test('the Ask bar takes the whole row while it is in use @mobile', async ({ page, mock, isMobile }) => {
    await openMap(page, mock);
    const nav = page.getByRole('navigation', { name: 'Main' });
    const sides = nav.getByRole('link');
    const field = page.getByTestId('map-ask-input');
    const fieldWidth = async () => Math.round((await field.boundingBox())!.width);
    await expect(sides).toHaveCount(2);
    const idle = await fieldWidth();
    await field.fill('what was I working on last week?');
    if (!isMobile) {
      await expect(sides).toHaveCount(2);
      expect(await fieldWidth()).toBe(idle);
      return;
    }
    // Home and Settings step aside for the question, and stay aside while it is there.
    await expect(sides).toHaveCount(0);
    await expect.poll(fieldWidth).toBe(idle + 112);
    await field.blur();
    await expect(sides).toHaveCount(0);
    await field.fill('');
    await field.blur();
    await expect(sides).toHaveCount(2);
    await expect.poll(fieldWidth).toBe(idle);
  });

  test('a big leaf fits between the breadcrumb and the Ask bar @mobile', async ({ page, mock }) => {
    await openMap(page, mock, '/map?c=chat', { crowded: true });
    const cards = page.getByTestId('constellation-card');
    await expect(cards).toHaveCount(19);
    await expect(page.getByTestId('constellation')).toHaveAttribute('data-visible', 'true');
    await page.waitForTimeout(900);
    const vp = page.viewportSize()!;
    const crumb = (await page.getByTestId('map-breadcrumb').boundingBox())!;
    const ask = (await page.getByTestId('map-ask-input').boundingBox())!;
    const boxes = await boxesOf(page, '[data-testid="constellation-card"]');
    for (const [i, b] of boxes.entries()) {
      expect(b.x, `card ${i} left`).toBeGreaterThanOrEqual(0);
      expect(b.x + b.w, `card ${i} right`).toBeLessThanOrEqual(vp.width);
      expect(b.y, `card ${i} top`).toBeGreaterThanOrEqual(crumb.y + crumb.height);
      expect(b.y + b.h, `card ${i} bottom`).toBeLessThanOrEqual(ask.y);
    }
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        expect(overlap(boxes[i]!, boxes[j]!), `cards ${i} and ${j} overlap`).toBe(false);
      }
    }
  });

  test('the breadcrumb keeps where you are in view beside the time toggle @mobile', async ({ page, mock }) => {
    // Two levels down ("All › Spring launch › Press") the crumbs used to run on underneath the
    // toggle on a phone, with the current one hidden behind it.
    await openMap(page, mock, '/map?c=press');
    const current = page.getByTestId('crumb-current');
    await expect(current).toHaveText('Press');
    const [crumbs, toggle] = await Promise.all([
      page.getByTestId('map-breadcrumb').boundingBox(),
      page.getByTestId('time-toggle').boundingBox(),
    ]);
    expect(crumbs!.x + crumbs!.width).toBeLessThanOrEqual(toggle!.x);
    // The current crumb is whole and on top: nothing covers its middle or its right end.
    const shown = await current.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = (x: number) => el.contains(document.elementFromPoint(x, r.y + r.height / 2));
      return r.width > 20 && top(r.x + r.width / 2) && top(r.right - 3);
    });
    expect(shown).toBe(true);
    // The way back out stays one tap away.
    await page.getByTestId('map-breadcrumb').getByRole('button', { name: 'All' }).click();
    await expect(current).toHaveText('All');
  });

  test('cards show whole lines of text, never lines cut in half @mobile', async ({ page, mock }) => {
    await openMap(page, mock, '/map?c=chat', { crowded: true });
    await expect(page.getByTestId('constellation-card')).toHaveCount(19);
    const spans = await page
      .locator('[data-testid="constellation-card"] :is([data-testid="card-title"], [data-testid="card-preview"])')
      .evaluateAll((els) =>
        els.map((e) => {
          const el = e as HTMLElement;
          const lh = Number.parseFloat(getComputedStyle(el).lineHeight);
          const wrapper = el.closest('[data-testid="constellation-card"]')!.parentElement!;
          // Layout offsets (transforms do not apply), summed up to the card's wrapper.
          let top = 0;
          let n: HTMLElement | null = el;
          while (n && n !== wrapper) {
            top += n.offsetTop;
            n = n.offsetParent as HTMLElement | null;
          }
          return {
            lines: el.clientHeight / lh,
            parent: n === wrapper,
            bottom: top + el.offsetHeight,
            card: wrapper.offsetHeight,
          };
        }),
      );
    expect(spans.length).toBeGreaterThan(19);
    for (const s of spans) {
      // A whole number of lines, at least one, and inside the card.
      expect(s.lines).toBeGreaterThanOrEqual(0.98);
      expect(Math.abs(s.lines - Math.round(s.lines))).toBeLessThan(0.05);
      expect(s.parent).toBe(true);
      expect(s.bottom).toBeLessThanOrEqual(s.card + 0.5);
    }
    // Image cards keep their filename.
    const image = page.getByTestId('constellation-card').filter({ hasText: 'whiteboard-photo' }).first();
    const title = image.getByTestId('card-title');
    await expect(title).toBeVisible();
    expect(await title.evaluate((e) => (e as HTMLElement).clientHeight)).toBeGreaterThan(14);
  });

  test('ask highlights are marked on the constellation cards', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByTestId('map-ask-input').fill('what about the press release embargo?');
    await page.getByTestId('map-ask-send').click();
    await expect(page.getByTestId('crumb-current')).toHaveText('Press');
    const card = page.getByTestId('constellation-card').filter({ hasText: 'Press release draft v3' });
    await expect(card).toHaveAttribute('data-highlighted', 'true');
    // The mark is painted, not only an attribute: the glass surface's own shadow used to replace it.
    const plain = page.getByTestId('constellation-card').filter({ hasText: 'Prefers embargo dates' });
    await expect(plain).not.toHaveAttribute('data-highlighted', 'true');
    const shadow = (el: ReturnType<Page['getByTestId']>) => el.evaluate((e) => getComputedStyle(e).boxShadow);
    await expect.poll(async () => (await shadow(card)) !== (await shadow(plain))).toBe(true);
    await page.getByTestId('map-answer-close').click();
    await expect(card).not.toHaveAttribute('data-highlighted', 'true');
    await expect.poll(async () => (await shadow(card)) === (await shadow(plain))).toBe(true);
    // The open card is ringed too.
    await card.click();
    await expect(page.getByTestId('item-peek')).toBeVisible();
    await expect.poll(async () => (await shadow(card)) !== (await shadow(plain))).toBe(true);
  });

  test('mood board images fill their tiles in the peek and on cards @mobile', async ({ page, mock }) => {
    await openMap(page, mock, '/map?c=fall', { rich: true });
    const tileHeights = (scope: ReturnType<Page['getByTestId']>) =>
      scope.getByTestId('moodboard-tile').evaluateAll((els) =>
        els.map((e) => {
          const img = e.querySelector('[data-testid="moodboard-image"]') as HTMLElement;
          return { tile: e.getBoundingClientRect().height, image: img.getBoundingClientRect().height };
        }),
      );
    const card = page.getByTestId('constellation-card').filter({ hasText: 'Autumn coats mood board' });
    await expect(card.getByTestId('moodboard-tile')).toHaveCount(3);
    for (const t of await tileHeights(card)) {
      expect(t.tile).toBeGreaterThan(8);
      expect(Math.abs(t.image - t.tile)).toBeLessThan(1);
    }
    await card.click();
    const peek = page.getByTestId('item-peek');
    await expect(peek.getByTestId('moodboard-tile')).toHaveCount(4);
    for (const t of await tileHeights(peek)) {
      expect(t.tile).toBeGreaterThan(20);
      expect(Math.abs(t.image - t.tile)).toBeLessThan(1);
    }
  });

  test('the create panel shows each example whole, never cut mid-word @mobile', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByTestId('map-create-open').click();
    const panel = page.getByTestId('map-create');
    for (const mode of ['Project', 'Mood board']) {
      await panel.getByRole('tab', { name: mode }).click();
      // An example fits when the same text typed into the field would not scroll it.
      const cut = await panel.locator('input').evaluateAll((els) =>
        (els as HTMLInputElement[])
          .filter((el) => {
            el.value = el.placeholder;
            const over = el.scrollWidth > el.clientWidth;
            el.value = '';
            return over;
          })
          .map((el) => el.placeholder),
      );
      expect(cut, `${mode}: examples that do not fit`).toEqual([]);
    }
  });
});
