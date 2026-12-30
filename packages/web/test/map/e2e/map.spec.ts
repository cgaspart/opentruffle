import type { Page } from '@playwright/test';
import { expect, test } from '../../e2e/fixtures.ts';

/** Chunk 13c (§5.3 Map): zoom, breadcrumb, constellation, ask highlight, All time / Now, search. */

const label = (page: Page, text: string) =>
  page.locator('[data-testid="cluster-label"][data-shown="true"]').filter({ hasText: text });
const breadcrumb = (page: Page) => page.getByTestId('map-breadcrumb');
const current = (page: Page) => page.getByTestId('crumb-current');

async function openMap(
  page: Page,
  mock: { signIn(): Promise<void>; state(): Promise<{ sse: number }> },
  path = '/map',
) {
  await mock.signIn();
  await page.goto(path);
  await expect(page.getByTestId('map-view')).toBeVisible();
  await expect(page.locator('.sigma-container canvas').first()).toBeVisible();
  await expect.poll(async () => (await mock.state()).sse).toBeGreaterThan(0);
}

test.describe('Map', () => {
  test('shows the clusters with labels and a Home button', async ({ page, mock }) => {
    await openMap(page, mock);
    await expect(label(page, 'Spring launch')).toBeVisible();
    await expect(label(page, 'Home and family')).toBeVisible();
    await expect(label(page, 'Studio')).toBeVisible();
    await expect(current(page)).toHaveText('All');
    await expect(page.getByRole('link', { name: 'Home' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'All time' })).toBeChecked();
  });

  test('clicking labels zooms in, pushes breadcrumbs and opens the constellation', async ({ page, mock }) => {
    await openMap(page, mock);
    await label(page, 'Spring launch').click();
    await expect(page).toHaveURL(/c=launch/);
    await expect(current(page)).toHaveText('Spring launch');
    await expect(breadcrumb(page)).toContainText('All');
    // Sub-clusters take over the labels once zoomed in.
    await expect(label(page, 'Press')).toBeVisible();
    await expect(label(page, 'Campaign assets')).toBeVisible();
    await expect(label(page, 'Spring launch')).toHaveCount(0);

    await label(page, 'Press').click();
    await expect(page).toHaveURL(/c=press/);
    await expect(current(page)).toHaveText('Press');
    const constellation = page.getByTestId('constellation');
    await expect(constellation).toHaveAttribute('data-visible', 'true');
    const cards = page.getByTestId('constellation-card');
    await expect(cards).toHaveCount(5);
    // People get their own strip ("People on this shoot").
    const people = page.getByTestId('constellation-people');
    await expect(people.getByRole('button', { name: 'Marguerite Duval' })).toBeVisible();
    await expect(people.getByRole('button', { name: 'Tomás Reyes' })).toBeVisible();

    // Cards do not overlap.
    const boxes = await cards.evaluateAll((els) =>
      els.map((e) => {
        const r = e.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }),
    );
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        expect(ox <= 12 || oy <= 12, `cards ${i} and ${j} overlap`).toBe(true);
      }
    }

    // Hover enlarges a card; clicking opens the peek.
    const card = cards.filter({ hasText: 'Press release draft v3' });
    const before = await card.boundingBox();
    await card.hover();
    await expect.poll(async () => (await card.boundingBox())!.width).toBeGreaterThan(before!.width * 1.05);
    await card.click();
    await expect(page.getByTestId('item-peek-title')).toHaveText('Press release draft v3');
    await expect(page.getByTestId('item-peek')).toContainText('Embargoed until March 3.');

    // Back walks up the breadcrumb; the root crumb returns to All.
    await page.goBack();
    await expect(current(page)).toHaveText('Spring launch');
    await expect(page.getByTestId('constellation')).toHaveCount(0);
    await breadcrumb(page).getByRole('button', { name: 'All' }).click();
    await expect(current(page)).toHaveText('All');
    await expect(label(page, 'Studio')).toBeVisible();
  });

  test('zooming out by hand pops the breadcrumb', async ({ page, mock }) => {
    await openMap(page, mock, '/map?c=press');
    await expect(current(page)).toHaveText('Press');
    const canvas = page.locator('.sigma-container');
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect
      .poll(
        async () => {
          await page.mouse.wheel(0, 600);
          await page.waitForTimeout(120);
          return current(page).textContent();
        },
        { timeout: 15_000 },
      )
      .toBe('All');
    await expect(page).not.toHaveURL(/c=/);
  });

  test('All time / Now switches to the recent map', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByText('Now', { exact: true }).click();
    await expect(page).toHaveURL(/view=now/);
    await expect(page.getByRole('radio', { name: 'Now' })).toBeChecked();
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-view', 'now');
    await expect(label(page, 'This week')).toBeVisible();
    await expect(label(page, 'Spring launch')).toHaveCount(0);
    const reqs = await mock.requests();
    expect(reqs.some((r) => r.path === '/api/map' && (r.body as { view?: string }).view === 'now')).toBe(true);
    await page.getByText('All time', { exact: true }).click();
    await expect(label(page, 'Spring launch')).toBeVisible();
  });

  test('asking highlights matches, flies to the focus cluster and streams a cited answer', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByTestId('map-ask-input').fill('what about the press release embargo?');
    await page.getByTestId('map-ask-send').click();

    const sheet = page.getByTestId('map-answer');
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId('map-view')).not.toHaveAttribute('data-highlight', '0');
    await expect(current(page)).toHaveText('Press');
    await expect(page).toHaveURL(/c=press/);
    await expect(page.getByTestId('map-answer-text')).toContainText('You were working on the spring launch');
    await expect(sheet).toHaveAttribute('data-phase', 'done');
    await expect(sheet.getByRole('button', { name: /Sources/ })).toBeVisible();
    await expect(page.getByTestId('map-answer-continue')).toHaveAttribute('href', /\/convo\/\d+/);

    const reqs = await mock.requests();
    const q = reqs.find((r) => r.path === '/api/map/query');
    expect(q?.body).toEqual({ q: 'what about the press release embargo?', view: 'all' });

    await page.getByTestId('map-answer-close').click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-highlight', '0');
  });

  test('an ask with no matches says so', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByTestId('map-ask-input').fill('zebras quantum');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('map-answer')).toHaveAttribute('data-phase', 'no_answer');
    await expect(page.getByTestId('map-answer')).toContainText('Nothing on the map matched that.');
  });

  test('search stays usable over a live answer and landscape keyboard on Duo @mobile', async ({ page, mock }) => {
    await page.setViewportSize({ width: 951, height: 585 });
    await openMap(page, mock);
    await page.getByTestId('map-ask-input').fill('what about the press release embargo?');
    await page.getByTestId('map-ask-send').click();
    const sheet = page.getByTestId('map-answer');
    await expect(sheet).toHaveAttribute('data-phase', 'done');
    await page.getByTestId('map-search-open').click();
    // The shell publishes these when the keyboard covers 260px of the visual viewport.
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-keyboard-open', '');
      document.documentElement.style.setProperty('--keyboard-inset', '260px');
    });
    await page.getByTestId('map-search-input').fill('billboard');
    const first = page.getByTestId('map-search-result').first();
    await expect(first).toBeInViewport({ ratio: 0.99 });
    const box = (await first.boundingBox())!;
    expect(box.y + box.height).toBeLessThan(325);
    await page.getByRole('button', { name: 'Close search' }).click();
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText('You were working on the spring launch');
  });

  test('search lists matches across everything and zooms to a pick', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.keyboard.press('/');
    const panel = page.getByTestId('map-search');
    await expect(panel).toBeVisible();
    await page.getByTestId('map-search-input').fill('studio');
    const results = page.getByTestId('map-search-result');
    await expect(results.first()).toBeVisible();
    await expect(page.getByTestId('map-view')).not.toHaveAttribute('data-highlight', '0');
    await results.filter({ hasText: 'Studio lease renewal' }).click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId('item-peek-title')).toHaveText('Studio lease renewal');
    await expect(current(page)).toHaveText('Studio');
    await expect(page.getByTestId('constellation-card').filter({ hasText: 'Studio lease renewal' })).toBeVisible();
  });

  test('keyboard search can revisit a match and never opens a stale result', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.keyboard.press('/');
    const input = page.getByTestId('map-search-input');
    const results = page.getByTestId('map-search-result');
    await input.fill('studio');
    await expect(results.nth(1)).toBeVisible();
    const id = await results.nth(1).getAttribute('data-item-id');
    await input.press('ArrowDown');
    await expect(results.first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(results.nth(1)).toBeFocused();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Back to results' }).click();
    await expect(input).toHaveValue('studio');
    await expect(results.nth(1)).toHaveAttribute('data-item-id', id!);
    await expect(results.nth(1)).toBeFocused();
    await input.fill('billboard');
    await input.press('Enter');
    await expect(results.first()).toContainText('Billboard mockup');
    await input.press('Enter');
    await expect(page.getByTestId('item-peek-title')).toHaveText('Billboard mockup');
  });

  test('a dense topic is browsable without zoom or a keyboard across phone and Duo sizes @mobile', async ({
    page,
    mock,
  }) => {
    await page.setViewportSize({ width: 382, height: 812 });
    await page.request.post('/__mock/map', { data: { crowded: true } });
    await openMap(page, mock, '/map?c=chat');
    await breadcrumb(page).getByRole('button', { name: 'List items in Team chat' }).click();
    const rows = page.getByTestId('map-search-result');
    const panel = page.getByTestId('map-search');
    await expect(rows).toHaveCount(19);
    await expect(rows.first()).toBeFocused();
    for (const viewport of [
      { width: 382, height: 812 },
      { width: 626, height: 890 },
      { width: 669, height: 867 },
      { width: 951, height: 585 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(panel).toBeInViewport({ ratio: 0.99 });
      await expect(page.getByTestId('map-search-input')).not.toBeFocused();
      const box = (await panel.boundingBox())!;
      const ask = (await page.getByTestId('map-ask-input').boundingBox())!;
      expect(box.y + box.height).toBeLessThan(ask.y);
      expect((await rows.first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await rows.last().click();
    await expect(page.getByTestId('item-peek-title')).toBeVisible();
    await page.getByRole('button', { name: 'Back to results' }).click();
    await expect(rows.last()).toBeFocused();
    await expect(rows.last()).toBeInViewport({ ratio: 0.99 });
    await panel.getByRole('button', { name: 'Close search' }).click();
    await expect(panel).toHaveCount(0);
    await expect(current(page)).toHaveText('Team chat');
  });

  test('a rebuild refreshes the map', async ({ page, mock }) => {
    await openMap(page, mock);
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-epoch', '1');
    const res = await page.request.post('/__mock/map', { data: { epoch: 2 } });
    expect(res.ok()).toBe(true);
    await mock.emit('map.updated', { view: 'all', epoch: 2, full: true });
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-epoch', '2');
  });

  test('an empty map explains itself', async ({ page, mock }) => {
    await mock.signIn();
    await page.request.post('/__mock/map', { data: { empty: true } });
    await page.goto('/map');
    await expect(page.getByTestId('map-empty')).toContainText('Your map is still being drawn.');
  });

  test('zooming in by hand hands the breadcrumb to sub-clusters and opens the constellation', async ({
    page,
    mock,
  }) => {
    await openMap(page, mock);
    const entries = await page.evaluate(() => history.length);
    const zoomInto = async (name: string) => {
      await expect
        .poll(
          async () => {
            const box = await label(page, name).boundingBox();
            if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.wheel(0, -400);
            await page.waitForTimeout(250);
            return current(page).textContent();
          },
          { timeout: 20_000, intervals: [50] },
        )
        .toBe(name);
    };
    await zoomInto('Spring launch');
    await expect(page).toHaveURL(/c=launch/);
    await expect(label(page, 'Press')).toBeVisible();
    await zoomInto('Press');
    await expect(page).toHaveURL(/c=press/);
    await expect(page.getByTestId('constellation')).toHaveAttribute('data-visible', 'true');
    await expect(page.getByTestId('constellation-card').first()).toBeVisible();
    // The manual zoom replaced history entries rather than pushing them.
    expect(await page.evaluate(() => history.length)).toBe(entries);
  });

  test('switching the view drops a live question', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByTestId('map-ask-input').fill('what about the press release embargo?');
    await page.getByTestId('map-ask-send').click();
    await expect(page).toHaveURL(/c=press/);
    await page.getByText('Now', { exact: true }).click();
    await expect(page).toHaveURL(/view=now/);
    // Let the old run stream to the end: nothing of it comes back.
    await expect.poll(async () => (await mock.state()).activeRuns.length, { timeout: 10_000 }).toBe(0);
    await page.waitForTimeout(300);
    await expect(page.getByTestId('map-answer')).toHaveCount(0);
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-highlight', '0');
    await expect(page).not.toHaveURL(/c=/);
    await expect(current(page)).toHaveText('All');
  });

  test('the constellation stays up and takes the freed band when the answer sheet closes', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByTestId('map-ask-input').fill('what about the press release embargo?');
    await page.getByTestId('map-ask-send').click();
    await expect(page.getByTestId('map-answer')).toHaveAttribute('data-phase', 'done');
    const constellation = page.getByTestId('constellation');
    await expect(constellation).toHaveAttribute('data-visible', 'true');
    const card = page.getByTestId('constellation-card').filter({ hasText: 'Press release draft v3' });
    // Middle of the whole group of cards, top to bottom.
    const groupMiddle = () =>
      page.getByTestId('constellation-card').evaluateAll((els) => {
        const rects = els.map((e) => e.getBoundingClientRect());
        return (Math.min(...rects.map((r) => r.top)) + Math.max(...rects.map((r) => r.bottom))) / 2;
      });
    await page.waitForTimeout(700);
    const before = (await card.boundingBox())!;
    const middleBefore = await groupMiddle();
    await page.getByTestId('map-answer-close').click();
    await expect(page.getByTestId('map-answer')).toHaveCount(0);
    // The cards were laid out in the strip above the sheet. Once it is gone they move down into
    // the band it freed, and are never left smaller than they were.
    await expect.poll(groupMiddle, { timeout: 5000 }).toBeGreaterThan(middleBefore + 30);
    await expect(constellation).toHaveAttribute('data-visible', 'true');
    const after = (await card.boundingBox())!;
    expect(after.width).toBeGreaterThan(before.width - 2);
  });

  test('a large leaf pages its items on demand', async ({ page, mock }) => {
    await mock.signIn();
    await page.request.post('/__mock/map', { data: { pageSize: 3 } });
    await openMap(page, mock, '/map?c=press');
    const cards = page.getByTestId('constellation-card');
    await expect(cards).toHaveCount(2);
    const more = page.getByTestId('constellation-more');
    await expect(more).toContainText('Showing 3 of 7');
    await page.getByTestId('constellation-show-more').click();
    await expect(cards).toHaveCount(4);
    await page.getByTestId('constellation-show-more').click();
    await expect(cards).toHaveCount(5);
    await expect(more).toHaveCount(0);
    const reqs = await mock.requests();
    const pages = reqs.filter((r) => r.path === '/api/map/clusters/press/items');
    expect(pages.map((r) => (r.body as { cursor?: string }).cursor)).toEqual([undefined, '3', '6']);
  });

  test('a rebuild moves the dots on the same canvas', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.evaluate(() => {
      (window as unknown as { __mapCanvas: Element | null }).__mapCanvas =
        document.querySelector('.sigma-container canvas');
    });
    await page.request.post('/__mock/map', { data: { epoch: 2 } });
    await mock.emit('map.updated', { view: 'all', epoch: 2, full: true });
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-epoch', '2');
    const same = await page.evaluate(
      () =>
        (window as unknown as { __mapCanvas: Element | null }).__mapCanvas ===
        document.querySelector('.sigma-container canvas'),
    );
    expect(same).toBe(true);
    await expect(label(page, 'Spring launch')).toBeVisible();
  });

  test('works on a phone @mobile', async ({ page, mock }) => {
    await openMap(page, mock);
    await label(page, 'Spring launch').click();
    await expect(current(page)).toHaveText('Spring launch');
    await page.getByTestId('map-search-open').click();
    await page.getByTestId('map-search-input').fill('billboard');
    await page.getByTestId('map-search-result').first().click();
    await expect(page.getByTestId('item-peek-title')).toHaveText('Billboard mockup');
  });
});
