import { canvasCard, expect, test } from './fixtures';

/**
 * Card renderer stories (§8.2 chunk 13b): every card kind in shared/cards.ts rendered from the
 * fake backend's fixtures with a frozen clock and reduced motion, compared against screenshots.
 */

const KINDS: [kind: string, id: string][] = [
  ['text', 'card_briefing'],
  ['media', 'card_sintra'],
  ['player', 'card_player'],
  ['tracker', 'card_delivery'],
  ['table', 'card_watchlist'],
  ['event', 'card_review'],
  ['tiles', 'card_money'],
  ['action', 'card_coffee'],
  ['approval', 'card_invoice'],
  ['link', 'card_restaurant'],
  ['moodboard', 'card_moodboard'],
];

test.describe('card stories', () => {
  test('renders every card kind', async ({ page, home, mock }) => {
    await home({ frozen: true });
    // The approval's details arrive as an event, as they would after `approval.created`.
    await mock.announceApprovals();
    await expect(page.getByTestId('approval-card')).toHaveAttribute('data-blind', 'false');
    await expect(page.getByTestId('home-card')).toHaveCount(KINDS.length);
    for (const [kind, id] of KINDS) {
      const card = canvasCard(page, id);
      await expect(card).toHaveAttribute('data-kind', kind);
      await expect(card.getByTestId('card-invalid')).toHaveCount(0);
      // Images inside the card have finished loading.
      await expect
        .poll(() => card.locator('img').evaluateAll((imgs) => imgs.every((i) => (i as HTMLImageElement).complete)))
        .toBe(true);
      await expect(card, kind).toHaveScreenshot(`card-${kind}.png`);
    }
  });

  test('lays the canvas out as staggered columns', async ({ page, home }) => {
    await home({ frozen: true });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '3');
    const tops = await page
      .getByTestId('canvas-column')
      .evaluateAll((cols) => cols.map((c) => (c.firstElementChild as HTMLElement).getBoundingClientRect().top));
    expect(new Set(tops).size).toBe(3);
    await expect(page).toHaveScreenshot('home-desktop.png', { fullPage: true });
  });

  test('dark canvas', async ({ page, home }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await home({
      frozen: true,
      only: ['card_delivery', 'card_player', 'card_watchlist', 'card_money', 'card_briefing'],
    });
    await expect(page).toHaveScreenshot('home-dark.png');
  });

  test('one column on a phone', async ({ page, home }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await home({ frozen: true, only: ['card_delivery', 'card_player', 'card_coffee'] });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '1');
    await expect(page).toHaveScreenshot('home-phone.png');
  });

  test('focused card with its mini-thread', async ({ page, home }) => {
    await home({ frozen: true, only: ['card_watchlist', 'card_money'] });
    await canvasCard(page, 'card_watchlist').getByTestId('card-open').click();
    const focus = page.getByTestId('card-focus');
    await focus.getByTestId('card-ask-input').fill('why did AMD jump?');
    await focus.getByTestId('card-ask-send').click();
    await expect(focus.locator('[data-role="assistant"]').last()).toHaveAttribute('data-status', 'ok');
    await expect(page).toHaveScreenshot('card-focus.png', { mask: [focus.locator('time')] });
  });
});
