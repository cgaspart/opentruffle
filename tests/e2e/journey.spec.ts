import type { Page } from '@playwright/test';
import { PERSONA, SCRIPT } from '../../packages/devworld/src/persona.ts';
import { composer, expect, lastAnswer, send, test } from './fixtures.ts';

/**
 * The cross-view journey (§8.2 chunk 16) on a brand-new box seeded with the devworld: first-run
 * setup, then Home → card ask → Convo → Map ask → Dream rollback → Settings memory edit, all
 * against the real server, every package composed, answering through mock-llm.
 */

const NEW_PASSPHRASE = 'copper lantern quietly hums';
const step = (page: Page, name: string) => page.getByTestId(`onboarding-${name}`);

async function onboard(page: Page): Promise<void> {
  // A box that was never set up sends visitors to setup.
  await page.goto('/login');
  await page.getByRole('link', { name: 'Set up this box' }).click();
  await expect(step(page, 'welcome')).toBeVisible();
  await page.getByRole('button', { name: 'Get started' }).click();

  await expect(step(page, 'passphrase')).toBeVisible();
  await page.getByLabel('Passphrase', { exact: true }).fill(NEW_PASSPHRASE);
  await page.getByLabel('Repeat it').fill(NEW_PASSPHRASE);
  await page.getByRole('button', { name: 'Create passphrase' }).click();

  await expect(step(page, 'passkey')).toBeVisible();
  await step(page, 'passkey')
    .getByRole('button', { name: /Skip for now|Continue/ })
    .click();

  // Recovery codes: confirm the one it asks for, from the list the real server issued.
  await expect(step(page, 'recovery')).toBeVisible();
  const list = page.getByTestId('recovery-code-list');
  await expect(list.locator('li')).toHaveCount(10);
  const codes = (await list.locator('li > span:last-child').allTextContents()).map((c) => c.trim());
  await page.getByRole('button', { name: 'I saved them' }).click();
  const field = page.getByLabel(/^Code \d+$/);
  await expect(field).toBeVisible();
  const id = await field.getAttribute('id');
  const label =
    (await field.getAttribute('aria-label')) ?? (await page.locator(`label[for="${id}"]`).textContent()) ?? '';
  const n = Number(/(\d+)/.exec(label)?.[1] ?? Number.NaN);
  expect(codes[n - 1], `code ${n}`).toBeTruthy();
  await field.fill(codes[n - 1]!);
  await page.getByRole('button', { name: 'Confirm' }).click();

  await expect(step(page, 'you')).toBeVisible();
  // The step seeds its fields from the box's settings once they load (the assistant defaults to
  // "opentruffle"); typing before that would be overwritten.
  const assistantField = page.getByLabel('Your assistant’s name');
  await expect(assistantField).not.toHaveValue('');
  await page.getByLabel('Your name').fill(PERSONA.first_name);
  await assistantField.fill(PERSONA.assistant_name);
  await expect(assistantField).toHaveValue(PERSONA.assistant_name);
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(step(page, 'apps')).toBeVisible();
  await expect(page.getByTestId('onboarding-app-list').locator('li').first()).toBeVisible();
  await step(page, 'apps')
    .getByRole('button', { name: /Skip for now|Continue/ })
    .click();

  await expect(step(page, 'remote')).toBeVisible();
  await step(page, 'remote')
    .getByRole('button', { name: /Skip for now|Finish later|Continue/ })
    .first()
    .click();

  await expect(step(page, 'install')).toBeVisible();
  await step(page, 'install')
    .getByRole('button', { name: /Continue|Skip for now|Done/ })
    .first()
    .click();

  await expect(step(page, 'notifications')).toBeVisible();
  await step(page, 'notifications')
    .getByRole('button', { name: /Skip for now|Continue/ })
    .click();

  await expect(step(page, 'dream')).toBeVisible();
  await step(page, 'dream').getByRole('button', { name: 'Continue' }).click();

  await expect(step(page, 'meet')).toBeVisible();
  await expect(page.getByRole('heading', { name: `All set, ${PERSONA.first_name}.` })).toBeVisible();
  await page.getByRole('button', { name: `Say hello to ${PERSONA.assistant_name}` }).click();
  await expect(page).toHaveURL(/\/convo/);
}

test.describe('devworld journey', () => {
  test.use({ box: 'fresh' });

  test('onboarding, Home card, ask, Convo, Map, Dream rollback and a memory edit', async ({ page, stack }) => {
    test.setTimeout(240_000);

    // ---- first run ------------------------------------------------------------------------------
    await onboard(page);
    // The seeded hello in Main gets the devworld's answer.
    await expect(page.getByTestId('convo')).toBeVisible();
    await expect(lastAnswer(page)).toContainText(`Hi ${PERSONA.first_name}! I am ${PERSONA.assistant_name}.`);
    expect(await stack.scenarios()).toContain('devworld-hello');

    // ---- Home: the seeded cards, and a question about one of them ---------------------------------
    await page.goto('/');
    await expect(page.getByTestId('home')).toBeVisible();
    const cards = page.getByTestId('card-canvas').getByTestId('home-card');
    await expect(cards.filter({ hasText: SCRIPT.watchlistCard.title })).toBeVisible();
    const coffee = cards.filter({ hasText: SCRIPT.coffeeCard.title });
    await expect(coffee).toBeVisible();
    await coffee.getByTestId('card-open').click();
    await expect(page).toHaveURL(/\?card=/);
    const focus = page.getByTestId('card-focus');
    await expect(focus).toBeVisible();
    await focus.getByTestId('card-ask-input').fill(SCRIPT.cardAsk);
    await focus.getByTestId('card-ask-send').click();
    const mini = focus.getByTestId('mini-thread');
    await expect(mini.locator('[data-role="user"]')).toContainText(SCRIPT.cardAsk);
    const cardAnswer = mini.locator('[data-role="assistant"]').last();
    await expect(cardAnswer).toContainText(SCRIPT.cardAnswer);
    await expect(cardAnswer).toHaveAttribute('data-status', 'ok');

    // ---- Convo: the card's thread opens in full, then Main recalls Sam's restaurant --------------
    await focus.getByTestId('open-in-convo').click();
    await expect(page).toHaveURL(/\/convo\/\d+$/);
    await expect(page.getByTestId('convo')).toContainText(SCRIPT.cardAsk);
    await expect(lastAnswer(page)).toContainText(SCRIPT.cardAnswer);

    await page.goto('/convo');
    await expect(composer(page)).toBeVisible();
    await send(page, SCRIPT.recallAsk);
    await expect(page.locator('[data-role="user"]').last()).toContainText(SCRIPT.recallAsk);
    await expect(lastAnswer(page)).toContainText(SCRIPT.recallAnswerIncludes);
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');

    // ---- Map: the seeded clusters, then a question that highlights Sam's email --------------------
    await page.goto('/map');
    const map = page.getByTestId('map-view');
    await expect(map).toBeVisible();
    await expect(page.getByTestId('cluster-labels')).toBeVisible();
    const queried = page.waitForResponse((r) => r.url().endsWith('/api/map/query'));
    await page.getByTestId('map-ask-input').fill(SCRIPT.mapAsk);
    await page.getByTestId('map-ask-send').click();
    const result = (await (await queried).json()) as { highlight_ids: string[] };
    // Sam's email thread is among the items the real search highlighted.
    const found = (await (
      await page.request.get(`/api/map/search?q=${encodeURIComponent(SCRIPT.mapHighlightTitle)}`)
    ).json()) as { items: { id: string; title: string }[] };
    const sams = found.items.filter((i) => i.title.includes(SCRIPT.mapHighlightTitle)).map((i) => i.id);
    expect(sams.length).toBeGreaterThan(0);
    expect(
      result.highlight_ids.some((id) => sams.includes(id)),
      result.highlight_ids.join(', '),
    ).toBe(true);
    const sheet = page.getByTestId('map-answer');
    await expect(sheet).toBeVisible();
    await expect(map).toHaveAttribute('data-highlight', String(result.highlight_ids.length));
    await expect(page.getByTestId('map-answer-text')).toContainText(SCRIPT.mapAnswer.replaceAll('**', ''));
    await expect(sheet).toHaveAttribute('data-phase', 'done');
    await expect(page.getByTestId('map-answer-continue')).toHaveAttribute('href', /\/convo\/\d+/);

    // ---- Dream: two kept dreams; roll back to the older one ---------------------------------------
    await page.goto('/dream');
    const gallery = page.getByTestId('orb-gallery');
    await expect(gallery).toBeVisible();
    const before = (await (await page.request.get('/api/dreams')).json()) as {
      status: { active_adapter_id: string | null; previous_adapter_id: string | null };
      dreams: { id: string; status: string; adapter_id: string | null }[];
    };
    const kept = before.dreams.filter((d) => d.status === 'promoted');
    expect(kept).toHaveLength(2);
    const older = kept.find((d) => d.adapter_id === before.status.previous_adapter_id);
    const newer = kept.find((d) => d.adapter_id === before.status.active_adapter_id);
    expect(older && newer, 'an active and a previous adapter').toBeTruthy();
    await expect(page.getByTestId(`dream-orb-${newer!.id}`)).toHaveAttribute('aria-current', 'true');
    await page.getByTestId(`dream-orb-${older!.id}`).click();
    const detail = page.getByRole('dialog');
    await detail.getByRole('button', { name: 'Roll back to this' }).click();
    await detail.getByRole('button', { name: 'Roll back', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Rolled back')).toBeVisible();
    await expect(page.getByTestId(`dream-orb-${older!.id}`)).toHaveAttribute('aria-current', 'true');
    await expect(page.getByTestId(`dream-orb-${newer!.id}`)).not.toHaveAttribute('aria-current', 'true');
    await expect
      .poll(async () => {
        const after = (await (await page.request.get('/api/dreams')).json()) as typeof before;
        return after.status.active_adapter_id;
      })
      .toBe(older!.adapter_id);

    // ---- Settings: correct a memory; the edit becomes a new version ------------------------------
    await page.goto('/settings/memory');
    const item = page.getByTestId('memory-item').filter({ hasText: SCRIPT.memoryToEdit });
    await expect(item).toBeVisible();
    await item.getByRole('button', { name: 'Edit' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit memory' });
    await editor.getByLabel('What should it remember?').fill(SCRIPT.memoryEdited);
    await editor.getByRole('button', { name: 'Save changes' }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByTestId('memory-item').filter({ hasText: SCRIPT.memoryEdited })).toBeVisible();
    await expect(page.getByTestId('memory-item').filter({ hasText: SCRIPT.memoryToEdit })).toHaveCount(0);

    const memories = (await (
      await page.request.get(`/api/memory/items?include_retired=true&q=${encodeURIComponent('Devoción')}`)
    ).json()) as { items: { id: string; text: string; superseded_by: string | null }[] };
    const next = memories.items.find((m) => m.text === SCRIPT.memoryEdited);
    const old = memories.items.find((m) => m.text === SCRIPT.memoryToEdit);
    expect(next, 'the edited memory').toBeTruthy();
    expect(old?.superseded_by ?? null, 'the old version points at the new one').toBe(next!.id);
  });
});
