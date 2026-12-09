import { SCRIPT } from '../../packages/devworld/src/persona.ts';
import { expect, test } from './fixtures.ts';

/**
 * The seeded devworld as each view shows it, on desktop and phone: the cards on Home (and asking
 * one of them), the two kept dreams, and the memories in Settings.
 */

test.beforeEach(async ({ stack }) => {
  await stack.signIn();
});

test('Home shows the seeded cards and answers a question about one @mobile', async ({ page }) => {
  await page.goto('/');
  const cards = page.getByTestId('card-canvas').getByTestId('home-card');
  for (const title of [SCRIPT.coffeeCard.title, SCRIPT.watchlistCard.title]) {
    await expect(cards.filter({ hasText: title })).toBeVisible();
  }
  await cards.filter({ hasText: SCRIPT.coffeeCard.title }).getByTestId('card-open').click();
  const focus = page.getByTestId('card-focus');
  await focus.getByTestId('card-ask-input').fill(SCRIPT.cardAsk);
  await focus.getByTestId('card-ask-input').press('Enter');
  await expect(focus.getByTestId('mini-thread').locator('[data-role="assistant"]').last()).toContainText(
    SCRIPT.cardAnswer,
  );
});

test('Dream shows the two kept nights, the newer one active @mobile', async ({ page }) => {
  await page.goto('/dream');
  const gallery = page.getByTestId('orb-gallery');
  await expect(gallery).toBeVisible();
  await expect(gallery.getByRole('button', { name: /^Dream of .*, (kept|active)$/ })).toHaveCount(2);
  await expect(gallery.getByRole('button', { name: /^Dream of .*, active$/ })).toHaveCount(1);
});

test('Settings lists the seeded memories @mobile', async ({ page }) => {
  await page.goto('/settings/memory');
  await expect(page.getByTestId('memory-item').filter({ hasText: SCRIPT.memoryToEdit })).toBeVisible();
  await page.getByLabel('Search memories').fill('Pergola');
  await expect(page.getByTestId('memory-item').filter({ hasText: 'The Pergola' }).first()).toBeVisible();
  await expect(page.getByTestId('memory-item').filter({ hasText: SCRIPT.memoryToEdit })).toHaveCount(0);
});
