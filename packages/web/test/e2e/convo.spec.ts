import { composer, expect, lastAnswer, lastUser, send, test } from './fixtures';

const LONG = 'tell me a long story';

test.describe('convo', () => {
  test('shows history with sources, link previews and a tool trace', async ({ page, convo }) => {
    await convo();
    await expect(page.getByTestId('thread-title')).toHaveText('Main');
    await expect(page.getByText('Ada moved the launch to')).toBeVisible();
    await expect(page.getByTestId('trace').last()).toBeVisible();
    // Side chat replies count as unread elsewhere.
    await expect(page.getByTestId('unread-elsewhere')).toHaveText('2');
  });

  test('sends a message and streams the reply @mobile', async ({ page, convo }) => {
    await convo();
    await send(page, 'hello there');
    await expect(lastUser(page)).toContainText('hello there');
    await expect(composer(page)).toHaveValue('');
    await expect(lastAnswer(page)).toContainText('Here is what I found about “hello there”');
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');
    await expect(page.getByTestId('interrupt')).toBeHidden();
    await expect(page.getByTestId('canvas')).toHaveAttribute('data-mood', 'idle');
  });

  test('steers a reply in progress', async ({ page, convo, mock }) => {
    await convo();
    await send(page, LONG);
    await expect(page.getByTestId('interrupt')).toBeVisible();
    await expect(lastAnswer(page)).toContainText('Here is a longer answer');
    await expect(page.getByRole('radio', { name: 'Steer' })).toHaveAttribute('aria-checked', 'true');
    await composer(page).fill('make it about cats');
    await page.getByTestId('send').click();
    await expect(page.getByText('Understood, adjusting: make it about cats.')).toBeVisible();
    await expect(page.getByTestId('interrupt')).toBeHidden({ timeout: 15_000 });
    const sent = (await mock.requests()).filter((r) => r.path === '/api/threads/0/messages');
    expect(sent.map((r) => (r.body as { mode: string }).mode)).toEqual(['send', 'steer']);
  });

  test('queues a message until the reply finishes', async ({ page, convo }) => {
    await convo();
    await send(page, LONG);
    await expect(page.getByTestId('interrupt')).toBeVisible();
    await page.getByRole('radio', { name: 'Queue' }).click();
    await expect(composer(page)).toHaveAttribute('placeholder', 'Queue a message…');
    await composer(page).fill('and then a haiku');
    await page.getByTestId('send').click();
    await expect(page.getByText('That is the whole story.')).toBeVisible({ timeout: 15_000 });
    await expect(lastAnswer(page)).toContainText('Here is what I found about “and then a haiku”', { timeout: 15_000 });
  });

  test('interrupts a reply', async ({ page, convo, mock }) => {
    await convo();
    await send(page, LONG);
    await expect(lastAnswer(page)).toContainText('fig tree');
    await page.getByTestId('interrupt').click();
    await expect(page.getByText('Stopped.')).toBeVisible();
    await expect(page.getByTestId('interrupt')).toBeHidden();
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'interrupted');
    expect((await mock.state()).activeRuns).toEqual([]);
  });

  test('approves an action inline', async ({ page, convo }) => {
    await convo();
    await send(page, 'Book a table for two tonight');
    const card = page.getByTestId('approval');
    await expect(card).toHaveAttribute('data-state', 'pending');
    await expect(card.getByRole('heading', { name: 'Book table?' })).toBeVisible();
    await expect(card.getByText('Taberna da Rua das Flores')).toBeVisible();
    await expect(page.getByTestId('canvas')).toHaveAttribute('data-mood', 'attention');
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(card).toHaveAttribute('data-state', 'approved');
    await expect(lastAnswer(page)).toContainText('confirmation OT-5521');
    await expect(page.getByTestId('action-chip').last()).toContainText('Booked a table for 7pm');
  });

  test('rejects an action with a note', async ({ page, convo }) => {
    await convo();
    await send(page, 'Reserve the taberna for tonight');
    const card = page.getByTestId('approval');
    await card.getByRole('button', { name: 'Reject' }).click();
    await card.getByPlaceholder('Tell it why (optional)').fill('too late for dinner');
    await card.getByRole('button', { name: 'Reject' }).click();
    await expect(card).toHaveAttribute('data-state', 'rejected');
    await expect(card).toContainText('Rejected: too late for dinner');
    await expect(lastAnswer(page)).toContainText('Noted: too late for dinner.');
  });

  test('branches a message into a side chat and links back', async ({ page, convo }) => {
    await convo();
    const answer = page.locator('[data-role="assistant"]', { hasText: 'Ada moved the launch' });
    await answer.hover();
    await answer.getByRole('button', { name: 'Branch into a side chat' }).click();
    await expect(page).toHaveURL(/\/convo\/10$/);
    await expect(page.getByTestId('empty-thread')).toBeVisible();
    const back = page.getByRole('button', { name: /^Branched from “Ada moved the launch/ });
    await expect(back).toBeVisible();
    await back.click();
    // The jump target is consumed, so a reload does not jump again.
    await expect(page).toHaveURL(/\/convo\/0$/);
    await expect(page.getByText('Ada moved the launch to')).toBeInViewport();
  });

  test('replies to a specific message', async ({ page, convo, mock }) => {
    await convo();
    const answer = page.locator('[data-role="assistant"]', { hasText: 'Ada moved the launch' });
    await answer.hover();
    await answer.getByRole('button', { name: 'Reply' }).click();
    await expect(page.getByTestId('reply-preview')).toContainText('Ada moved the launch');
    await send(page, 'Remind me the day before');
    await expect(page.getByTestId('reply-preview')).toBeHidden();
    const sent = (await mock.requests()).find((r) => r.path === '/api/threads/0/messages');
    expect((sent!.body as { reply_to?: number }).reply_to).toEqual(expect.any(Number));
  });

  test('searches and jumps to an older message', async ({ page, convo }) => {
    await convo();
    // The note is older than the first page of Main.
    await expect(page.getByText('gate code for the studio')).toHaveCount(0);
    await page.getByRole('button', { name: 'Search conversations' }).click();
    await page.getByRole('combobox', { name: 'Search' }).fill('gate code');
    const hit = page.getByTestId('search-hit').filter({ hasText: 'Note to self' });
    await expect(hit).toBeVisible();
    await expect(hit.locator('mark')).toHaveText('gate code');
    await hit.click();
    await expect(page.getByText('Note to self: the gate code for the studio is 4471')).toBeInViewport();
  });

  test('keeps a draft across reloads and conversations @mobile', async ({ page, convo }) => {
    await convo();
    await composer(page).fill('half-written thought about the fig');
    await page.waitForTimeout(400);
    await page.reload();
    await expect(composer(page)).toHaveValue('half-written thought about the fig');
    await page.goto('/convo/1');
    await expect(composer(page)).toHaveValue('');
    await page.goto('/convo');
    await expect(composer(page)).toHaveValue('half-written thought about the fig');
  });

  test('uploads attachments and sends them with the message', async ({ page, convo, mock }) => {
    await convo();
    await page
      .getByTestId('file-input')
      .setInputFiles([
        { name: 'receipt.txt', mimeType: 'text/plain', buffer: Buffer.from('Taberna, 2 covers, 64 EUR') },
      ]);
    const upload = page.getByTestId('upload');
    await expect(upload).toHaveAttribute('data-state', 'done');
    await expect(upload).toContainText('receipt.txt');
    await send(page, 'Can you file this?');
    await expect(upload).toHaveCount(0);
    await expect(lastUser(page).getByTestId('attachments')).toContainText('receipt.txt');
    const sent = (await mock.requests()).find((r) => r.path === '/api/threads/0/messages');
    expect((sent!.body as { attachment_ids: string[] }).attachment_ids).toHaveLength(1);
  });

  test('manages conversations in the drawer', async ({ page, convo, mock }) => {
    await convo();
    await page.getByRole('button', { name: 'Conversations' }).first().click();
    const rows = page.getByTestId('thread-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText('Main');
    const lisbon = rows.filter({ hasText: 'Lisbon weekend' });
    await expect(lisbon.getByTestId('unread')).toHaveText('2');

    await page.getByLabel('Show hidden conversations').check();
    await expect(rows).toHaveCount(3);
    await page.getByRole('button', { name: 'Restore Printer setup' }).click();
    await expect(page.getByRole('button', { name: 'Hide Printer setup' })).toBeVisible();

    await lisbon.getByRole('link').click();
    await expect(page).toHaveURL(/\/convo\/1$/);
    await expect(page.getByText('two flights that land before noon')).toBeVisible();
    await expect.poll(async () => (await mock.requests()).some((r) => r.path === '/api/threads/1/read')).toBe(true);
    await expect(page.getByTestId('unread-elsewhere')).toBeHidden();

    await page.getByRole('button', { name: 'Rename Lisbon weekend' }).click();
    await page.getByLabel('Conversation title').fill('Lisbon in October');
    await page.getByLabel('Conversation title').press('Enter');
    await expect(page.getByTestId('thread-title')).toHaveText('Lisbon in October');

    await page.getByRole('button', { name: 'Conversations' }).first().click();
    await page.getByRole('button', { name: 'Hide Lisbon in October' }).click();
    await page.getByLabel('Show hidden conversations').uncheck();
    await expect(rows.filter({ hasText: 'Lisbon in October' })).toHaveCount(0);
  });

  test('catches up after the live connection drops', async ({ page, convo, mock }) => {
    await convo();
    await send(page, LONG);
    await expect(lastAnswer(page)).toContainText('fig tree');
    await mock.dropSse();
    await expect.poll(async () => (await mock.state()).sse, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(page.getByText('That is the whole story.')).toBeVisible({ timeout: 15_000 });
    // Deltas missed while disconnected come back from GET /nodes/:id, without duplicating text.
    const text = ((await lastAnswer(page).textContent()) ?? '').replace(/\s+/g, ' ');
    expect(text.match(/Here is a longer answer/g)).toHaveLength(1);
    expect(text.match(/fig tree/g)).toHaveLength(4);
  });

  test('shows notifications from the box', async ({ page, convo, mock }) => {
    await convo();
    await mock.emit('notification', { title: 'Laundry is done', body: 'The dryer finished.', urgency: 'normal' });
    await expect(page.getByText('Laundry is done')).toBeVisible();
    await expect(page.getByText('The dryer finished.')).toBeVisible();
  });
});
