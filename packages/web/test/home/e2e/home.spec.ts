import type { Page } from '@playwright/test';
import { canvasCard, expect, focusLayer, NOW, test } from './fixtures';

/** A card as `GET /home/cards` returns it now. */
async function cardJson(page: Page, id: string): Promise<Record<string, unknown>> {
  const res = await page.request.get('/api/home/cards');
  const { cards } = (await res.json()) as { cards: { id: string }[] };
  const c = cards.find((x) => x.id === id);
  expect(c, id).toBeTruthy();
  return c as Record<string, unknown>;
}

test.describe('home feed', () => {
  test('Chats lists the conversations and opens one @mobile', async ({ page, home }) => {
    await home({ cards: 'empty' });
    await page.getByRole('button', { name: 'Chats' }).click();
    const drawer = page.getByRole('dialog', { name: 'Conversations' });
    await expect(drawer.getByTestId('thread-row').first()).toBeVisible();
    await drawer.locator('[data-thread-id="0"] a').click();
    await expect(page).toHaveURL(/\/convo\/0$/);
    await expect(drawer).toBeHidden();
  });

  test('empty Home says what will turn up and where to connect an app, until a card arrives @mobile', async ({
    page,
    home,
    mock,
  }) => {
    await home({ cards: 'empty' });
    await expect(page.getByTestId('home')).toHaveAttribute('data-state', 'empty');
    await expect(page.getByTestId('home-card')).toHaveCount(0);
    await expect(page.getByTestId('card-canvas')).toHaveCount(0);
    // The greeting is the page's heading, as on a full Home; the note sits where cards will.
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/Good (morning|afternoon|evening)|Hello/);
    const note = page.getByTestId('home-empty');
    await expect(note.getByRole('heading', { name: 'Nothing needs you right now' })).toBeVisible();
    await expect(note).toContainText('connected apps and schedules');
    await expect(page.locator('#ask-input')).toBeVisible();
    // Whole on the screen, clear of the Ask bar.
    const [box, bar] = await Promise.all([note.boundingBox(), page.locator('#ask-input').boundingBox()]);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(box!.y + box!.height).toBeLessThan(bar!.y);
    await expect(note.getByRole('link', { name: 'Connect an app in Settings' })).toHaveAttribute(
      'href',
      '/settings/apps',
    );

    // The first card takes its place.
    await mock.upsert({
      id: 'card_first',
      kind: 'text',
      app_id: null,
      connection_id: null,
      title: 'Ada replied about Saturday',
      body: null,
      data: { markdown: 'She can do **8pm**.' },
      actions: [],
      live: null,
      priority: 95,
      score: 99,
      dedupe_key: 'ada-saturday',
      thread_id: null,
      source_context_ids: [],
      state: 'active',
      engaged_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      expires_at: null,
    });
    await expect(page.getByTestId('home-card')).toHaveCount(1);
    await expect(note).toHaveCount(0);
    await expect(page.getByTestId('home')).toHaveAttribute('data-state', 'ready');
  });

  test('two cards sit side by side, and the glass surface shows its marks', async ({ page, home }) => {
    await home({ only: ['card_briefing', 'card_invoice'] });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '3');
    // The first two columns, not the first and the last with a hole between them.
    const filled = await page
      .getByTestId('canvas-column')
      .evaluateAll((cols) => cols.map((c) => c.querySelectorAll('[data-testid="home-card"]').length));
    expect(filled).toEqual([1, 1, 0]);
    // `.glass` sets `background` and `box-shadow` itself, as a component under the utilities
    // (theme.css): the hover surface and the amber edge of a card waiting for a decision win.
    const style = (id: string, prop: 'backgroundColor' | 'boxShadow') =>
      canvasCard(page, id).evaluate((el, p) => getComputedStyle(el)[p], prop);
    expect(await style('card_invoice', 'boxShadow')).not.toBe(await style('card_briefing', 'boxShadow'));
    const resting = await style('card_briefing', 'backgroundColor');
    await canvasCard(page, 'card_briefing').hover();
    await expect.poll(() => style('card_briefing', 'backgroundColor')).not.toBe(resting);
  });

  test('cards drift while idle, and hold still under reduced motion', async ({ page, home }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await home({ only: ['card_money', 'card_briefing'] });
    const drift = page.getByTestId('card-canvas').locator('.ot-drift').first();
    await expect.poll(() => drift.evaluate((el) => getComputedStyle(el).animationName)).toBe('ot-card-drift');
    const durations = await page
      .locator('.ot-drift')
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).animationDuration));
    expect(new Set(durations).size).toBe(2);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(() => drift.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  });

  test('cards arrive, update live and leave over the event stream', async ({ page, home, mock }) => {
    await home({ only: ['card_delivery', 'card_money'] });
    const tracker = canvasCard(page, 'card_delivery');
    await expect(tracker.getByTestId('live-badge')).toBeVisible();
    const bar = tracker.getByRole('progressbar');
    await expect(bar).toHaveAttribute('aria-valuenow', '62');
    await mock.tick();
    await expect(bar).toHaveAttribute('aria-valuenow', '74');

    await mock.upsert({
      id: 'card_new',
      kind: 'text',
      app_id: null,
      connection_id: null,
      title: 'Ada replied about Saturday',
      body: null,
      data: { markdown: 'She can do **8pm**.' },
      actions: [],
      live: null,
      priority: 95,
      score: 99,
      dedupe_key: 'ada-saturday',
      thread_id: null,
      source_context_ids: [],
      state: 'active',
      engaged_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      expires_at: null,
    });
    await expect(canvasCard(page, 'card_new')).toContainText('She can do 8pm.');
    // Highest score sits in the top row: first in its column (the other cards keep their columns).
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll('[data-testid="canvas-column"]')].map(
            (col) => col.querySelector('[data-testid="home-card"]')?.getAttribute('data-card-id') ?? null,
          ),
        ),
      )
      .toContain('card_new');

    await mock.remove('card_money', 'expired');
    await expect(canvasCard(page, 'card_money')).toHaveCount(0);
  });

  test('a card keeps its column and what you were doing in it when another card arrives', async ({
    page,
    home,
    mock,
  }) => {
    await home({ only: ['card_briefing', 'card_coffee', 'card_money'] });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '3');
    const columnOf = (id: string) =>
      canvasCard(page, id).evaluate((el) =>
        [...document.querySelectorAll('[data-testid="canvas-column"]')].findIndex((c) => c.contains(el)),
      );
    const before = {
      briefing: await columnOf('card_briefing'),
      coffee: await columnOf('card_coffee'),
      money: await columnOf('card_money'),
    };
    // Halfway through a two-step confirm…
    const coffee = canvasCard(page, 'card_coffee');
    await coffee.getByRole('button', { name: 'Order it' }).click();
    await expect(coffee.getByTestId('action-confirm')).toBeVisible();
    const node = await coffee.elementHandle();

    // …a new top card arrives over the event stream (re-dealing every card would move the others).
    await mock.upsert({
      id: 'card_arrival',
      kind: 'text',
      app_id: null,
      connection_id: null,
      title: 'Ada replied about Saturday',
      body: null,
      data: { markdown: 'She can do **8pm**.' },
      actions: [],
      live: null,
      priority: 95,
      score: 99,
      dedupe_key: 'ada-saturday',
      thread_id: null,
      source_context_ids: [],
      state: 'active',
      engaged_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      expires_at: null,
    });
    await expect(canvasCard(page, 'card_arrival')).toBeVisible();
    expect({
      briefing: await columnOf('card_briefing'),
      coffee: await columnOf('card_coffee'),
      money: await columnOf('card_money'),
    }).toEqual(before);
    // The same card, not a fresh copy: the confirm is still open.
    expect(await node!.evaluate((el) => el.isConnected)).toBe(true);
    await expect(coffee.getByTestId('action-confirm')).toBeVisible();

    // A card leaving does not move the rest either.
    await mock.remove('card_briefing', 'expired');
    await expect(canvasCard(page, 'card_briefing')).toHaveCount(0);
    expect(await columnOf('card_coffee')).toBe(before.coffee);
    await expect(coffee.getByTestId('action-confirm')).toBeVisible();
  });

  test('shows times in the configured time zone, not the browser’s', async ({ page, home }) => {
    // The browser runs in Lisbon (playwright.config.ts); the user set New York.
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const settings = (await res.json()) as Record<string, unknown>;
      await route.fulfill({ response: res, json: { ...settings, timezone: 'America/New_York' } });
    });
    await home({ only: ['card_review'], frozen: true });
    // 14:40 in Lisbon is 9:40 in New York; the review at 15:00 Lisbon time is 10:00 there.
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Good morning');
    await expect(canvasCard(page, 'card_review').getByTestId('event-card')).toContainText('Today 10:00 AM – 10:45 AM');
  });

  test('dismisses a card', async ({ page, home, mock }) => {
    await home({ only: ['card_money', 'card_briefing'] });
    const card = canvasCard(page, 'card_money');
    await card.hover();
    await card.getByTestId('card-dismiss').click();
    await expect(card).toHaveCount(0);
    expect((await mock.state()).cards.find((c) => c.id === 'card_money')?.state).toBe('dismissed');
    await page.reload();
    await expect(canvasCard(page, 'card_briefing')).toBeVisible();
    await expect(canvasCard(page, 'card_money')).toHaveCount(0);
  });

  test('shows an error with a retry', async ({ page, mock }) => {
    await mock.reset();
    await mock.fail(true);
    await mock.signIn();
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Home did not load' })).toBeVisible();
    await mock.fail(false);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('home-card')).toHaveCount(11);
  });

  test('outside images load only when asked', async ({ page, home }) => {
    await page.route('https://i.scdn.co/**', (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#f08cb4"/></svg>',
      }),
    );
    const outside: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith('http://127.0.0.1')) outside.push(r.url());
    });
    await home({ only: ['card_player', 'card_restaurant'] });
    const player = canvasCard(page, 'card_player');
    await expect(player.locator('img')).toHaveCount(0);
    expect(outside).toEqual([]);
    await player.getByTestId('show-image').click();
    await expect(player.locator('img')).toHaveAttribute('src', /i\.scdn\.co/);
    await expect.poll(() => outside.some((u) => u.includes('i.scdn.co'))).toBe(true);
    // Other hosts still wait.
    await expect(canvasCard(page, 'card_restaurant').getByTestId('show-image')).toBeVisible();
  });
});

test.describe('card actions', () => {
  test('asks to confirm before acting for you', async ({ page, home, mock }) => {
    await home({ only: ['card_coffee', 'card_money'] });
    const card = canvasCard(page, 'card_coffee');
    await card.getByRole('button', { name: 'Order it' }).click();
    const confirm = card.getByTestId('action-confirm');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toBeHidden();
    expect((await mock.requests()).some((r) => r.path.endsWith('/action'))).toBe(false);

    await card.getByRole('button', { name: 'Order it' }).click();
    await card.getByTestId('action-confirm-yes').click();
    await expect(page.getByText('Order it: done')).toBeVisible();
    // The server retires the card once the order is placed.
    await expect(card).toHaveCount(0);
    const req = (await mock.requests()).find((r) => r.path === '/api/home/cards/card_coffee/action');
    expect(req?.body).toEqual({ action_id: 'order' });
  });

  test('controls the player', async ({ page, home }) => {
    await home({ only: ['card_player'] });
    const card = canvasCard(page, 'card_player');
    await expect(card.getByTestId('player-card')).toHaveAttribute('data-playing', 'true');
    await card.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(card.getByTestId('player-card')).toHaveAttribute('data-playing', 'false');
    await expect(card.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    await card.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(card).toContainText('Ivy');
    await expect(card.getByTestId('player-card')).toHaveAttribute('data-playing', 'true');
    // Non-transport actions stay ordinary buttons.
    await expect(card.getByRole('button', { name: 'Save to Liked' })).toBeVisible();
  });

  test('says when an action waits for approval', async ({ page, home }) => {
    await home({ only: ['card_review'] });
    await canvasCard(page, 'card_review').getByRole('button', { name: 'Join to take notes' }).click();
    await expect(page.getByText('Waiting for your approval')).toBeVisible();
  });

  test('opens outside links in a new tab', async ({ page, home, context }) => {
    await context.route('https://www.tabernadaruadasflores.example/**', (r) => r.fulfill({ body: 'ok' }));
    await home({ only: ['card_restaurant'] });
    const popup = page.waitForEvent('popup');
    await canvasCard(page, 'card_restaurant')
      .getByRole('button', { name: /Open site/ })
      .click();
    expect((await popup).url()).toBe('https://www.tabernadaruadasflores.example/');
  });

  test('approves a proactive write from its card', async ({ page, home, mock }) => {
    await home({ only: ['card_invoice'] });
    const card = canvasCard(page, 'card_invoice');
    // Without the approval's details there is nothing to approve blind.
    await expect(card.getByTestId('approval-card-blind')).toBeVisible();
    await expect(card.getByTestId('approval-card-approve')).toHaveCount(0);
    await mock.announceApprovals();
    await expect(card).toContainText('Send email');
    await expect(card).toContainText('ada@studio.example');
    await card.getByTestId('approval-card-approve').click();
    await expect(card.getByTestId('approval-card-decided')).toHaveText('Approved');
    await expect(card).toHaveCount(0);
    expect((await mock.state()).approval[0]?.state).toBe('approved');
  });

  test('an approval card with no approval event to replay says so and offers a way out', async ({
    page,
    home,
    mock,
  }) => {
    const replays: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/events?since=0')) replays.push(new URL(r.url()).search);
    });
    // Nothing was announced, so there is nothing to recover: the card cannot be approved blind.
    await home({ only: ['card_invoice'] });
    const card = canvasCard(page, 'card_invoice');
    await expect(card.getByTestId('approval-card-blind')).toBeVisible();
    await expect(card.getByTestId('approval-card-approve')).toHaveCount(0);
    await expect(card.getByTestId('approval-card-retry')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Reject' })).toBeVisible();
    // It looked for the details in the server's persisted approval events first.
    expect(replays).toEqual(['?since=0&types=approval.created%2Capproval.decided']);

    // With a thread to go to, the card links to it for review.
    const threadId = 4242;
    await mock.upsert({ ...(await cardJson(page, 'card_invoice')), thread_id: threadId, updated_at: NOW });
    await card.getByTestId('approval-card-review').click();
    await expect(page).toHaveURL(new RegExp(`/convo/${threadId}$`));
  });

  test('recovers an approval’s details after a reload and approves it', async ({ page, mock }) => {
    await mock.reset({ only: ['card_invoice'] });
    // Announced before this page ever connected: only the server's persisted log has it.
    await mock.announceApprovals();
    await mock.signIn();
    await page.goto('/');
    const card = canvasCard(page, 'card_invoice');
    await expect(card).toContainText('ada@studio.example');
    await expect(card.getByTestId('approval-card-blind')).toHaveCount(0);
    await card.getByTestId('approval-card-approve').click();
    await expect(card.getByTestId('approval-card-decided')).toHaveText('Approved');
    expect((await mock.state()).approval[0]?.state).toBe('approved');
    await expect(card).toHaveCount(0);
  });

  test('tells the result of an action that finishes after the card closed', async ({ page, home, mock }) => {
    await home({ only: ['card_review', 'card_money'] });
    await mock.delayActions(800);
    await canvasCard(page, 'card_review').getByTestId('card-open').click();
    await focusLayer(page).getByRole('button', { name: 'Join to take notes' }).click();
    await page.keyboard.press('Escape');
    await expect(focusLayer(page)).toHaveCount(0);
    await expect(page.getByText('Waiting for your approval')).toBeVisible();
  });

  test('rejects with a note', async ({ page, home, mock }) => {
    await home({ only: ['card_invoice'] });
    const card = canvasCard(page, 'card_invoice');
    await card.getByRole('button', { name: 'Reject' }).click();
    await card.getByPlaceholder('Tell it why (optional)').fill('wait for the PO number');
    await card.getByRole('button', { name: 'Reject' }).click();
    await expect
      .poll(async () => (await mock.state()).approval[0])
      .toMatchObject({
        state: 'rejected',
        note: 'wait for the PO number',
      });
  });
});

/** A fake microphone: getUserMedia returns an oscillator stream (no device, no prompt). */
async function fakeMic(page: Page) {
  await page.addInitScript(() => {
    const md = navigator.mediaDevices ?? ({} as MediaDevices);
    Object.defineProperty(navigator, 'mediaDevices', { value: md, configurable: true });
    md.getUserMedia = async () => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const dest = ctx.createMediaStreamDestination();
      osc.connect(dest);
      osc.start();
      void ctx.resume();
      return dest.stream;
    };
  });
}

test.describe('meeting prep: join to take notes (§4.8)', () => {
  const JOIN = '/?meeting=start&mode=in_person&title=Studio+design+review&calendar_event_id=gcal%3Ac1%3Areview';

  test('the card link asks once, then records notes tied to the calendar event', async ({ page, home, mock }) => {
    await fakeMic(page);
    await home({ only: ['card_review'] });
    const review = await cardJson(page, 'card_review');
    await mock.upsert({
      ...review,
      actions: [
        { type: 'navigate', id: 'join', label: 'Join to take notes', style: 'primary', icon: 'microphone', href: JOIN },
      ],
    });
    await canvasCard(page, 'card_review').getByRole('button', { name: 'Join to take notes' }).click();
    const dialog = page.getByTestId('meeting-start');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Studio design review');
    // Nothing is created before the click that grants capture.
    expect((await mock.requests()).some((r) => r.path === '/api/meetings')).toBe(false);
    await dialog.getByRole('button', { name: 'Start notes' }).click();
    await expect(page).toHaveURL(/\/convo\/\d+$/);
    await expect(page.getByTestId('meeting-bar')).toContainText('Recording meeting notes');
    const req = (await mock.requests()).find((r) => r.path === '/api/meetings' && r.method === 'POST');
    expect(req?.body).toEqual({
      mode: 'in_person',
      title: 'Studio design review',
      calendar_event_id: 'gcal:c1:review',
    });
    await page.getByTestId('meeting-bar').getByRole('button', { name: 'End' }).click();
    await expect(page.getByText('Meeting ended')).toBeVisible();
  });

  test('Not now leaves Home as it was', async ({ page, home, mock }) => {
    await home({ only: ['card_review'], path: JOIN });
    const dialog = page.getByTestId('meeting-start');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Not now' }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/$/);
    await expect(canvasCard(page, 'card_review')).toBeVisible();
    expect((await mock.requests()).some((r) => r.path === '/api/meetings')).toBe(false);
  });
});

test.describe('talking to a card', () => {
  test('asks about a card and streams the answer inline @mobile', async ({ page, home, mock, isMobile }) => {
    await home({ only: ['card_watchlist', 'card_money'] });
    await canvasCard(page, 'card_watchlist').getByTestId('card-open').click();
    await expect(page).toHaveURL(/\?card=card_watchlist/);
    const focus = focusLayer(page);
    await expect(focus).toBeVisible();
    await expect(focus.getByTestId(isMobile ? 'card-focus-close' : 'card-ask-input')).toBeFocused();
    await expect
      .poll(async () => (await mock.state()).cards.find((c) => c.id === 'card_watchlist')?.engaged_at)
      .toBe(NOW);

    await focus.getByTestId('card-ask-input').fill('why did AMD jump?');
    await focus.getByTestId('card-ask-input').press('Enter');
    const thread = focus.getByTestId('mini-thread');
    await expect(thread.locator('[data-role="user"]')).toContainText('why did AMD jump?');
    const answer = thread.locator('[data-role="assistant"]').last();
    await expect(answer).toContainText('Here is what I found about “why did AMD jump?”');
    await expect(answer).toHaveAttribute('data-status', 'ok');
    await expect(focus.getByTestId('card-ask-input')).toHaveValue('');

    // A follow-up continues the same thread.
    await focus.getByTestId('card-ask-input').fill('and NVDA?');
    await focus.getByTestId('card-ask-send').click();
    await expect(thread.locator('[data-role="user"]')).toHaveCount(2);
    const asks = (await mock.requests()).filter((r) => r.path === '/api/home/cards/card_watchlist/ask');
    expect(asks.map((r) => r.body)).toEqual([{ text: 'why did AMD jump?' }, { text: 'and NVDA?' }]);

    // Expand to the full conversation.
    const threadId = (await mock.state()).cards.find((c) => c.id === 'card_watchlist')?.thread_id;
    await focus.getByTestId('open-in-convo').click();
    await expect(page).toHaveURL(new RegExp(`/convo/${threadId}$`));
    await expect(page.getByTestId('convo')).toContainText('why did AMD jump?');
  });

  test('closes with Escape, the close button and Back', async ({ page, home }) => {
    await home({ only: ['card_money', 'card_briefing'] });
    const open = () => canvasCard(page, 'card_money').getByTestId('card-open').click();
    await open();
    await expect(focusLayer(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(focusLayer(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);

    await open();
    await focusLayer(page).getByTestId('card-focus-close').click();
    await expect(focusLayer(page)).toHaveCount(0);

    await open();
    await page.goBack();
    await expect(focusLayer(page)).toHaveCount(0);
    await expect(canvasCard(page, 'card_money')).toBeVisible();
  });

  test('returns focus to the card after closing it from the keyboard', async ({ page, home }) => {
    await home({ only: ['card_money', 'card_briefing'] });
    const button = canvasCard(page, 'card_money').getByTestId('card-open');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(focusLayer(page)).toBeVisible();
    await expect(focusLayer(page).getByTestId('card-ask-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(focusLayer(page)).toHaveCount(0);
    await expect(canvasCard(page, 'card_money').getByTestId('card-open')).toBeFocused();

    await canvasCard(page, 'card_money').getByTestId('card-open').press('Enter');
    await focusLayer(page).getByTestId('card-focus-close').press('Enter');
    await expect(focusLayer(page)).toHaveCount(0);
    await expect(canvasCard(page, 'card_money').getByTestId('card-open')).toBeFocused();
  });

  test('opens a card from a link and cleans up a stale one', async ({ page, home }) => {
    await home({ path: '/?card=card_money' });
    await expect(focusLayer(page)).toHaveAttribute('data-card-id', 'card_money');
    await page.keyboard.press('Escape');
    await expect(focusLayer(page)).toHaveCount(0);

    await page.goto('/?card=card_gone');
    await expect(page.getByText('That card is no longer on Home')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
  });

  test('keeps an open card readable after it leaves Home', async ({ page, home, mock }) => {
    await home({ only: ['card_money', 'card_briefing'] });
    await canvasCard(page, 'card_money').getByTestId('card-open').click();
    await mock.remove('card_money', 'expired');
    await expect(focusLayer(page).getByTestId('card-removed-note')).toHaveText('This card has expired.');
    await expect(focusLayer(page).getByTestId('card-ask-input')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(canvasCard(page, 'card_money')).toHaveCount(0);
  });

  test('dismissing from the focus layer closes it', async ({ page, home }) => {
    await home({ only: ['card_money', 'card_briefing'] });
    // On the canvas a card's dismiss is its small X.
    await expect(canvasCard(page, 'card_money').getByTestId('card-dismiss').locator('svg')).toHaveCount(1);
    await canvasCard(page, 'card_money').getByTestId('card-open').click();
    // In the focus view the X closes the view, so dismissing the card (which cannot be undone) is
    // spelled out: two X glyphs side by side used to mean two different things.
    await expect(focusLayer(page).getByTestId('card-focus-close').locator('svg')).toHaveCount(1);
    const dismiss = focusLayer(page).getByTestId('card-dismiss');
    await expect(dismiss).toHaveText('Dismiss');
    await expect(dismiss.locator('svg')).toHaveCount(0);
    await dismiss.click();
    await expect(focusLayer(page)).toHaveCount(0);
    await expect(canvasCard(page, 'card_money')).toHaveCount(0);
  });

  test('uses two columns on iPhone Duo unfolded portrait and landscape, and lifts CardFocus above the keyboard', async ({
    page,
    home,
  }) => {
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

    // Unfolded portrait (both Safari 669x867 and native 626x890) renders 2 balanced columns.
    await page.setViewportSize({ width: 626, height: 890 });
    await home({ only: ['card_money', 'card_briefing', 'card_event', 'card_action'] });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '2');

    await page.setViewportSize({ width: 669, height: 867 });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '2');

    // Folded outer display (382x580) collapses cleanly to 1 column.
    await page.setViewportSize({ width: 382, height: 580 });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '1');

    // Unfolded landscape (951x585) expands back to 2 columns.
    await page.setViewportSize({ width: 951, height: 585 });
    await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', '2');

    // Opening a card in unfolded landscape keeps CardAskBar above an iOS-style keyboard.
    await canvasCard(page, 'card_money').getByTestId('card-open').click();
    await expect(focusLayer(page)).toBeVisible();
    await page.evaluate(() => (window as unknown as { keyboard(px: number): void }).keyboard(260));
    const keyboardTop = 585 - 260;
    await expect
      .poll(async () => {
        const box = await focusLayer(page).getByTestId('card-focus-bar').boundingBox();
        return box ? Math.round(box.y + box.height) : 999;
      })
      .toBeLessThanOrEqual(keyboardTop);
  });
});

test.describe('Home on a folding phone', () => {
  test.use({ viewport: { width: 382, height: 580 }, hasTouch: true });

  test('Home shortcuts stay labelled and reach Dream and back @mobile', async ({ page, home }) => {
    await home({ cards: 'empty' });
    const links = page.getByRole('navigation', { name: 'Shortcuts' });
    await expect(links.getByRole('button', { name: /Chats/ })).toBeInViewport();
    await links.getByRole('link', { name: 'Dream' }).tap();
    await expect(page).toHaveURL(/\/dream$/);
    await page.getByRole('link', { name: 'Home', exact: true }).tap();
    await expect(page.getByTestId('home-empty')).toBeVisible();
  });

  test('the feed keeps a rejection note and a confirmation across folds @mobile', async ({ page, home, mock }) => {
    await home({ only: ['card_invoice', 'card_coffee', 'card_delivery'] });
    await mock.announceApprovals();
    const coffee = canvasCard(page, 'card_coffee');
    await coffee.getByRole('button', { name: 'Order it' }).click();
    const approval = canvasCard(page, 'card_invoice');
    await approval.getByRole('button', { name: 'Reject' }).click();
    const note = approval.getByRole('textbox');
    await note.fill('Wait until Friday');
    for (const [width, height, count] of [
      [669, 867, 2],
      [951, 585, 2],
      [385, 571, 1],
      [626, 890, 2],
      [382, 580, 1],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(page.getByTestId('card-canvas')).toHaveAttribute('data-columns', String(count));
      await expect(note).toHaveValue('Wait until Friday');
      await expect(note).toBeFocused();
      await expect(coffee.getByTestId('action-confirm')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    const tops = await Promise.all(
      ['card_delivery', 'card_invoice', 'card_coffee'].map(async (id) => (await canvasCard(page, id).boundingBox())!.y),
    );
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
  });

  test('a card and its replies share the landscape screen without losing a follow-up @mobile', async ({
    page,
    home,
  }) => {
    await home({ only: ['card_watchlist'] });
    await canvasCard(page, 'card_watchlist').getByTestId('card-open').tap();
    const focus = focusLayer(page);
    const field = focus.getByTestId('card-ask-input');
    await expect(focus.getByTestId('card-focus-close')).toBeFocused();
    await field.fill('What changed?');
    await page.setViewportSize({ width: 951, height: 585 });
    await expect(field).toHaveValue('What changed?');
    const card = focus.getByTestId('home-card');
    const delayed = Promise.withResolvers<void>();
    await page.route('**/api/home/cards/card_watchlist/ask', async (route) => {
      await delayed.promise;
      await route.continue();
    });
    await focus.getByTestId('card-ask-send').tap();
    await expect(field).toHaveValue('');
    await field.fill('And tomorrow?');
    delayed.resolve();
    const reply = focus.getByTestId('mini-thread');
    await expect(reply.locator('[data-role="assistant"]').last()).toHaveAttribute('data-status', 'ok');
    const [left, right] = await Promise.all([card.boundingBox(), reply.boundingBox()]);
    expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x);
    expect(await field.inputValue()).toBe('And tomorrow?');
    await page.setViewportSize({ width: 382, height: 580 });
    await expect(field).toHaveValue('And tomorrow?');
    await expect(field).toBeInViewport();
    await expect(focus.getByTestId('card-focus-close')).toBeInViewport();
    await expect(reply.locator('[data-role="assistant"]').last()).toBeInViewport();
  });
});
