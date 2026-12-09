import type { Page } from '@playwright/test';
import { expect, test } from '../../e2e/fixtures.ts';

/**
 * M8 on the Map: the project confirmation card's "Review on Map" link (`/map?q=…&project=…`)
 * opens "Start a project" prefilled, Find lights up the matches and File files them (a mood board
 * follows); "Mood board" builds one from saved images; rich items (mood board collage, table with
 * tags, video) in the constellation and the peek.
 */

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

test.describe('Map: projects and mood boards', () => {
  test('"Review on Map" opens Start a project prefilled, and File files the matches', async ({ page, mock }) => {
    await openMap(page, mock, '/map?q=studio&project=Studio+refresh');
    const panel = page.getByTestId('map-create');
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute('data-mode', 'project');
    await expect(page.getByTestId('project-name')).toHaveValue('Studio refresh');
    await expect(page.getByTestId('project-query')).toHaveValue('studio');
    // The intent is applied once and dropped from the URL.
    await expect(page).not.toHaveURL(/project=/);

    await page.getByTestId('project-find').click();
    const proposal = page.getByTestId('project-proposal');
    await expect(proposal).toBeVisible();
    await expect(proposal).toHaveAttribute('data-candidates', '3');
    await expect(page.getByTestId('project-candidate')).toHaveCount(3);
    await expect(page.getByTestId('project-candidates')).toContainText('Studio lease renewal');
    // The matches light up on the canvas.
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-highlight', '3');

    await page.getByTestId('project-file').click();
    await expect(page.getByTestId('project-done')).toContainText('Filed 3 items into “Studio refresh”');
    await expect(page.getByTestId('map-view')).toHaveAttribute('data-highlight', '0');

    const reqs = await mock.requests();
    expect(reqs.find((r) => r.path === '/api/map/projects')?.body).toEqual({ name: 'Studio refresh', query: 'studio' });
    expect(reqs.find((r) => r.path === '/api/home/cards/card_proj_1/action')?.body).toEqual({ action_id: 'file' });
    // The filed image made the project's mood board.
    const boards = (await (await page.request.get('/api/map/moodboards')).json()) as {
      moodboards: { title: string }[];
    };
    expect(boards.moodboards.map((b) => b.title)).toContain('Studio refresh mood board');
  });

  test('a plain q link opens search with that text', async ({ page, mock }) => {
    await openMap(page, mock, '/map?q=billboard');
    await expect(page.getByTestId('map-search-input')).toHaveValue('billboard');
    await expect(page.getByTestId('map-search-result').first()).toContainText('Billboard mockup');
    await expect(page).not.toHaveURL(/q=/);
  });

  test('builds a mood board from saved images and shows it', async ({ page, mock }) => {
    await openMap(page, mock);
    await page.getByTestId('map-create-open').click();
    await page.getByRole('tab', { name: 'Mood board' }).click();
    await expect(page.getByTestId('map-create')).toHaveAttribute('data-mode', 'moodboard');

    // Nothing saved fits: say so.
    await page.getByTestId('moodboard-query').fill('peanuts allergy');
    await page.getByTestId('moodboard-build').click();
    await expect(page.getByTestId('moodboard-error')).toContainText('no saved images');

    await page.getByTestId('moodboard-query').fill('studio softbox');
    await page.getByTestId('moodboard-build').click();
    const done = page.getByTestId('moodboard-done');
    await expect(done).toBeVisible();
    await expect(page.getByTestId('moodboard-title')).toHaveText('studio softbox mood board');
    await expect(done.getByTestId('moodboard-tile')).toHaveCount(2);
    // Each image fills its tile (the collage once collapsed to 0px and showed nothing).
    const heights = await done
      .getByTestId('moodboard-image')
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    expect(heights).toHaveLength(2);
    for (const h of heights) expect(h).toBeGreaterThan(40);

    // Not on the map until the next redraw: the peek shows it from its own record.
    await page.getByTestId('moodboard-show').click();
    const peek = page.getByTestId('item-peek');
    await expect(peek).toHaveAttribute('data-rich', 'moodboard');
    await expect(page.getByTestId('item-peek-title')).toHaveText('studio softbox mood board');
    await expect(peek.getByTestId('moodboard-tile')).toHaveCount(2);

    await page.getByTestId('moodboard-remove').click();
    const confirm = page.getByRole('dialog', { name: 'Remove this mood board?' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Remove board' }).click();
    await expect(peek).toHaveCount(0);
    const reqs = await mock.requests();
    expect(reqs.some((r) => r.method === 'DELETE' && r.path === '/api/map/moodboards/board-2')).toBe(true);
  });

  test('a mood board link opens its collage', async ({ page, mock }) => {
    await openMap(page, mock, '/map?item=mb%3Aboard-fall');
    const peek = page.getByTestId('item-peek');
    await expect(peek).toHaveAttribute('data-rich', 'moodboard');
    await expect(page.getByTestId('item-peek-title')).toHaveText('Autumn coats mood board');
    await expect(peek.getByTestId('moodboard-collage')).toHaveAttribute('data-layout', 'collage');
    await expect(peek.getByTestId('moodboard-tile')).toHaveCount(4);
    await expect(page).not.toHaveURL(/item=/);
  });

  test('rich items: a collage, a table with tags and a playable video', async ({ page, mock }) => {
    await mock.signIn();
    await page.request.post('/__mock/map', { data: { rich: true } });
    await openMap(page, mock, '/map?c=fall');
    const constellation = page.getByTestId('constellation');
    await expect(constellation).toHaveAttribute('data-visible', 'true');
    const card = (title: string) => page.getByTestId('constellation-card').filter({ hasText: title });

    await expect(card('Autumn coats mood board').locator('[data-rich="moodboard"]')).toBeVisible();
    await expect(card('Autumn coats mood board').getByTestId('moodboard-tile')).toHaveCount(3);
    const table = card('Shot list, fall lookbook');
    await expect(table.getByTestId('item-table')).toBeVisible();
    await expect(table.getByTestId('table-tag')).toHaveText(['Select', 'Hero', 'Hold']);
    await expect(card('Lighthouse walk.mp4').locator('[data-rich="video"]')).toBeVisible();

    await table.click();
    const peekOf = (title: string) => page.getByTestId('item-peek').and(page.getByLabel(title, { exact: true }));
    const tablePeek = peekOf('Shot list, fall lookbook');
    await expect(tablePeek).toHaveAttribute('data-rich', 'table');
    await expect(tablePeek.getByTestId('table-tag')).toHaveText(['Select', 'Hero', 'Hold', 'Alt']);

    await card('Lighthouse walk.mp4').click();
    const videoPeek = peekOf('Lighthouse walk.mp4');
    await expect(videoPeek).toHaveAttribute('data-rich', 'video');
    await expect(videoPeek.getByTestId('item-video')).toBeVisible();
  });
});
