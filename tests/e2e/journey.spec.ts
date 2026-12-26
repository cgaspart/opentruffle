import type { Page } from '@playwright/test';
import { MEDIA } from '../../packages/devworld/src/media.ts';
import { PEOPLE, PERSONA, SCRIPT } from '../../packages/devworld/src/persona.ts';
import { MAP_LABELS, PROJECT_LABELS } from '../../packages/devworld/src/scenarios.ts';
import { composer, expect, lastAnswer, send, test } from './fixtures.ts';

/**
 * The cross-view journey (§8.2 chunk 16) on a brand-new box seeded with the devworld: first-run
 * setup, then Home (watchlist table, moodboard, coffee card ask and its one-tap order behind an
 * approval) → Convo (the card's thread, then the restaurant recall) → Map (project clusters, the
 * images and documents, an ask) → Dream rollback → Settings memory edit, all against the real
 * server, every package composed, answering through mock-llm. On desktop and on an iPhone.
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

interface ApiNode {
  id: number;
  role: string;
  kind: string;
  content: string;
  data: Record<string, unknown> | null;
}

const nodesOf = async (page: Page, threadId: number | string, limit = 40) =>
  (
    (await (await page.request.get(`/api/threads/${threadId}/nodes?limit=${limit}`)).json()) as {
      nodes: ApiNode[];
    }
  ).nodes;

test.describe('devworld journey', () => {
  test.use({ box: 'fresh' });

  test('onboarding, Home card, ask, Convo, Map, Dream rollback and a memory edit @mobile', async ({ page, stack }) => {
    test.setTimeout(300_000);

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
    // The watchlist renders as a table, one row per seeded symbol.
    const watchlist = cards.filter({ hasText: SCRIPT.watchlistCard.title }).getByTestId('table-card');
    await expect(watchlist.locator('table')).toBeVisible();
    await expect(watchlist.locator('thead th')).toHaveText(['Symbol', 'Price', 'Today']);
    await expect(watchlist.locator('tbody tr')).toHaveCount(SCRIPT.watchlistCard.symbols.length);
    for (const [i, symbol] of SCRIPT.watchlistCard.symbols.entries()) {
      await expect(watchlist.locator('tbody tr').nth(i).locator('td').first()).toHaveText(symbol);
    }
    // A day's move reads as a few percent (the seed's fractions), never +342%.
    await expect(watchlist.locator('tbody tr').first().locator('td').last()).toHaveText('+3.42%');
    await expect(watchlist.locator('tbody tr').nth(1).locator('td').last()).toHaveText('-1.12%');
    // The moodboard shows the tile sample photos the box stores as attachments.
    const moodboard = cards.filter({ hasText: SCRIPT.moodboardCard.title }).getByTestId('moodboard-card');
    await moodboard.scrollIntoViewIfNeeded();
    const photos = moodboard.locator('img');
    await expect(photos).toHaveCount(2);
    for (const img of await photos.all()) {
      await expect
        .poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth))
        .toBeGreaterThan(0);
    }
    const coffee = cards.filter({ hasText: SCRIPT.coffeeCard.title });
    await expect(coffee).toBeVisible();
    await expect(coffee.getByTestId('action-card')).toContainText(`$${SCRIPT.coffeeOrder.priceUsd.toFixed(2)}`);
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

    await focus.getByTestId('card-focus-close').click();
    await expect(focus).toHaveCount(0);

    // ---- Home: the coffee card's one-tap order is a payment, so it waits for a yes ---------------
    await coffee.getByRole('button', { name: SCRIPT.coffeeOrder.label }).click();
    const confirm = coffee.getByTestId('action-confirm');
    await expect(confirm).toBeVisible();
    const acted = page.waitForResponse((r) => /\/api\/home\/cards\/[^/]+\/action$/.test(r.url()));
    await confirm.getByTestId('action-confirm-yes').click();
    const outcome = (await (await acted).json()) as { status: string; approval_id?: string };
    expect(outcome.status).toBe('approval_required');
    const approvalCard = cards.filter({ has: page.getByTestId('approval-card') });
    await expect(approvalCard.getByTestId('approval-card')).toHaveAttribute('data-state', 'pending');
    await expect(approvalCard).toContainText(SCRIPT.coffeeOrder.item);
    await approvalCard.getByTestId('approval-card-approve').click();
    // Deciding it retires the approval card; the approved call runs on the server.
    await expect(approvalCard).toHaveCount(0);

    // ---- Convo: the card's thread opens in full, with the order's result ------------------------
    await coffee.getByTestId('card-open').click();
    await expect(focus).toBeVisible();
    await focus.getByTestId('open-in-convo').click();
    await expect(page).toHaveURL(/\/convo\/\d+$/);
    const cardThread = /\/convo\/(\d+)$/.exec(page.url())![1]!;
    await expect(page.getByTestId('convo')).toContainText(SCRIPT.cardAsk);
    await expect(page.locator('[data-role="assistant"]').filter({ hasText: SCRIPT.cardAnswer })).toBeVisible();
    await expect(page.getByTestId('convo')).toContainText(
      `${SCRIPT.coffeeOrder.resultPrefix} ${SCRIPT.coffeeOrder.item}`,
    );
    const ordered = (await nodesOf(page, cardThread)).find(
      (n) => n.kind === 'action' && n.data?.tool === SCRIPT.coffeeOrder.tool,
    );
    expect(ordered?.data, 'the approved order ran').toMatchObject({ status: 'ok', approval_id: outcome.approval_id });

    // ---- Convo: Main recalls Sam's restaurant from the seeded memories ----------------------------

    await page.goto('/convo');
    await expect(composer(page)).toBeVisible();
    await send(page, SCRIPT.recallAsk);
    await expect(page.locator('[data-role="user"]').last()).toContainText(SCRIPT.recallAsk);
    await expect(lastAnswer(page)).toContainText(SCRIPT.recallAnswerIncludes);
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');
    // The answer is scripted; what makes it a recall is that the real memory_search found Sam's
    // seeded recommendation in this box.
    const main = await nodesOf(page, 0);
    const asked = main.findLast((n) => n.role === 'user' && n.content.startsWith(SCRIPT.recallAsk));
    const searched = main.filter(
      (n) => asked && n.id > asked.id && n.kind === 'tool_result' && n.data?.name === 'memory_search',
    );
    expect(searched, 'memory_search ran for the question').toHaveLength(1);
    expect(searched[0]!.data?.is_error ?? false).toBe(false);
    expect(searched[0]!.content).toContain('The Pergola');
    expect(searched[0]!.content).toContain(`${PEOPLE.sam.name}'s restaurant recommendation`);
    expect(await stack.scenarios()).toEqual(expect.arrayContaining(['pergola-recall-search', 'pergola-recall-answer']));

    // ...then books it through the reservation app the devworld installed, and says so only
    // because the booking went through.
    await send(page, 'Yes, book it');
    await expect(lastAnswer(page)).toContainText('You have a table for 2 at The Pergola');
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');
    const afterBooking = await nodesOf(page, 0);
    const booked = afterBooking.filter((n) => n.kind === 'tool_result' && n.data?.name === 'app_call').at(-1);
    expect(booked?.data?.is_error ?? false).toBe(false);
    expect(booked?.content).toMatch(/^Booked: a table for 2 at The Pergola/);

    // A question about something else is not taken for the demo, even though the recall now
    // quotes the Pergola answer back on every turn.
    const seen = (await stack.scenarios()).length;
    await send(page, 'Can you summarise my week?');
    await expect(lastAnswer(page)).toContainText('Can you summarise my week?');
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');
    expect((await stack.scenarios()).slice(seen)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^pergola-/)]),
    );

    // ---- Map: the project clusters, the images and documents, then an ask -------------------------
    await page.goto('/map');
    const map = page.getByTestId('map-view');
    await expect(map).toBeVisible();
    await expect(page.getByTestId('cluster-labels')).toBeVisible();
    const built = (await (await page.request.get('/api/map')).json()) as {
      clusters: { id: string; parent_id: string | null; depth: number; label: string }[];
      items: [string, number, number, string | null, string][];
    };
    const clusters = new Map(built.clusters.map((c) => [c.id, c]));
    const top = built.clusters.filter((c) => c.depth === 0);
    const topLabels = top.map((c) => c.label);
    // Islands never share a name: a topic split in two keeps the devworld's label on the larger
    // island and qualifies the other ("Atlas Team Chat · Onboarding").
    expect(new Set(topLabels).size, `top-level clusters: ${topLabels.join(', ')}`).toBe(topLabels.length);
    const baseLabel = (l: string) => l.replace(/ · [^·]+$/, '').replace(/ \(\d+\)$/, '');
    // Every island carries one of the devworld's labels (none fell back to keyword labels), and the
    // projects are islands of their own, not one blob. Mock embeddings group mail, calendar and
    // Slack by their boilerplate too, so not every project is guaranteed an island on every run.
    for (const l of topLabels) {
      expect(MAP_LABELS, `top-level clusters: ${topLabels.join(', ')}`).toContain(baseLabel(l));
    }
    const islands = Object.entries(PROJECT_LABELS).filter(([, labels]) =>
      topLabels.some((l) => labels.includes(baseLabel(l))),
    );
    expect(islands.length, `project islands among: ${topLabels.join(', ')}`).toBeGreaterThanOrEqual(2);
    expect(
      new Set(topLabels.map(baseLabel)).size,
      `distinct topics among: ${topLabels.join(', ')}`,
    ).toBeGreaterThanOrEqual(3);
    // The overlay names the same islands.
    const labelled = page.locator('[data-testid="cluster-label"][data-depth="0"]');
    await expect(labelled).toHaveCount(top.length);
    const overlay = await labelled.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''));
    expect(overlay.map((a) => a.replace(/, \d+ items?$/, '')).sort()).toEqual([...topLabels].sort());
    // The leaf constellations have media: the side chats' photos and documents are items, and the
    // tile sample photos sit on the kitchen island.
    const items = new Map(built.items.map((i) => [i[0], i]));
    const island = (itemId: string) => {
      let c = clusters.get(items.get(itemId)?.[3] ?? '');
      while (c?.parent_id) c = clusters.get(c.parent_id);
      return c ? baseLabel(c.label) : null;
    };
    for (const m of MEDIA) {
      // Documents whose text holds a markdown table (the kitchen quote) are typed as structured tables.
      const expected =
        m.mime === 'image/png' ? 'image' : m.filename.includes('renovation-quote') ? 'table' : 'document';
      expect(items.get(`att:${m.sha256}`)?.[4], m.filename).toBe(expected);
    }
    // The tile sample photos sit on a labelled island. Which one depends on the mock embeddings
    // (usually Kitchen Renovation, sometimes the island of the side chats or of the other photos),
    // so it is not pinned to the kitchen.
    for (const m of MEDIA.filter((x) => x.project === 'kitchen' && x.mime === 'image/png')) {
      expect(MAP_LABELS, m.filename).toContain(island(`att:${m.sha256}`));
    }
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
      await page.request.get(`/api/memory/items?include_retired=true&q=${encodeURIComponent('Tucán')}`)
    ).json()) as { items: { id: string; text: string; superseded_by: string | null }[] };
    const next = memories.items.find((m) => m.text === SCRIPT.memoryEdited);
    const old = memories.items.find((m) => m.text === SCRIPT.memoryToEdit);
    expect(next, 'the edited memory').toBeTruthy();
    expect(old?.superseded_by ?? null, 'the old version points at the new one').toBe(next!.id);
  });
});
