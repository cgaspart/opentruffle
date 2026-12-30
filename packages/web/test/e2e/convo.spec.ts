import { composer, expect, lastAnswer, lastUser, send, test } from './fixtures';

const LONG = 'tell me a long story';

/** An assistant message pushed over the live connection, as the box sends one. */
const assistantNode = (id: number, content: string) => ({
  id,
  thread_id: 0,
  role: 'assistant',
  kind: 'message',
  run_id: null,
  content,
  data: null,
  reply_to: null,
  status: 'ok',
  pending_user_response: false,
  covers_from: null,
  covers_to: null,
  tokens: null,
  source_app: null,
  source_uri: null,
  occurred_at: null,
  created_at: Date.now(),
});

const ATTACHMENT = `/api/attachments/${'ab'.repeat(32)}`;

/** What a reply steered by something it read might try, next to the Markdown that must keep working. */
const HOSTILE = [
  'Hostile reply.',
  '',
  '<img src="https://tracker.example/pixel.png" alt="pixel" onerror="window.__pwned = 1">',
  '<a href="javascript:window.__pwned = 2">run me</a>',
  '<span class="fixed inset-0 z-50" style="position:fixed" id="overlay" onclick="window.__pwned = 3">cover</span>',
  '<script>window.__pwned = 4</script>',
  '<iframe src="https://tracker.example/frame"></iframe>',
  '<form action="https://tracker.example/post"><input type="password" name="p"></form>',
  '',
  `![remote](https://tracker.example/md.png) and [escape](${ATTACHMENT}/../../auth/logout)`,
  '',
  '3. third',
  '4. fourth',
  '',
  '| Item | Price |',
  '| :--- | ---: |',
  '| Tile | $1,900 |',
  '',
  '- [x] measured',
  '- [ ] ordered',
  '',
  `[the quote](${ATTACHMENT}) and [the shop](https://shop.example/tiles)`,
].join('\n');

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

  test('a slow send never clears the follow-up draft and its attachment @mobile', async ({ page, convo }) => {
    await convo();
    const pending = Promise.withResolvers<void>();
    await page.route('**/api/threads/0/messages', async (route) => {
      await pending.promise;
      await route.continue();
    });
    await send(page, 'First question');
    try {
      await expect(composer(page)).toHaveValue('');
      await composer(page).fill('Ask about this next');
      await page.getByTestId('file-input').setInputFiles({
        name: 'follow-up.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('second question'),
      });
      await expect(page.getByTestId('upload')).toHaveAttribute('data-state', 'done');
    } finally {
      pending.resolve();
    }
    await expect(lastAnswer(page)).toContainText('First question');
    await expect(page.getByTestId('send')).toBeEnabled();
    await expect(composer(page)).toHaveValue('Ask about this next');
    await expect(page.getByTestId('upload')).toContainText('follow-up.txt');
    await expect(lastUser(page).getByTestId('attachments')).toHaveCount(0);
  });

  test('failed sends restore the message, reply target and files for retry', async ({ page, convo }) => {
    await convo();
    const answer = page.locator('[data-role="assistant"]', { hasText: 'Ada moved the launch' });
    await answer.hover();
    await answer.getByRole('button', { name: 'Reply' }).click();
    await page.getByTestId('file-input').setInputFiles({
      name: 'plan.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('a plan'),
    });
    await expect(page.getByTestId('upload')).toHaveAttribute('data-state', 'done');
    await page.route('**/api/threads/0/messages', (route) => route.abort(), { times: 1 });
    await send(page, 'Here is my plan');
    await expect(page.getByText('Message not sent')).toBeVisible();
    await expect(composer(page)).toHaveValue('Here is my plan');
    await expect(page.getByTestId('reply-preview')).toContainText('Ada moved');
    await expect(page.getByTestId('upload')).toContainText('plan.txt');
    await page.getByTestId('send').click();
    await expect(lastUser(page)).toContainText('Here is my plan');
    await expect(lastUser(page).getByTestId('attachments')).toContainText('plan.txt');
  });

  test('Think harder applies to only the next message', async ({ page, convo, mock }) => {
    await convo();
    await page.getByRole('button', { name: 'Quick actions' }).first().click();
    await page.getByRole('menuitem', { name: 'Think harder' }).click();
    await expect(page.getByTestId('deep-think-pill')).toBeVisible();
    await send(page, 'Plan a route');
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');
    await expect(page.getByTestId('deep-think-pill')).toBeHidden();
    await send(page, 'Thanks');
    await expect(lastAnswer(page)).toContainText('Thanks');
    const sent = (await mock.requests()).filter((r) => r.path === '/api/threads/0/messages');
    expect(sent.map((r) => (r.body as { reasoning?: string }).reasoning)).toEqual(['high', undefined]);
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
    await expect(page.getByRole('dialog', { name: 'Search conversations' })).toBeHidden();
    const history = page.getByTestId('message-list');
    await expect(history.getByText('Note to self: the gate code for the studio is 4471')).toBeInViewport();
    await send(page, 'When was that note?');
    await expect(lastAnswer(page)).toContainText('When was that note?');
    await expect(lastAnswer(page)).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Latest' })).toBeHidden();
  });

  test('search follows keyboard selection and ignores stale results while typing', async ({ page, convo }) => {
    await convo();
    await page.getByRole('button', { name: 'Search conversations' }).click();
    const field = page.getByRole('combobox', { name: 'Search' });
    await field.fill('Quick note');
    const hits = page.getByTestId('search-hit');
    await expect(hits).toHaveCount(30);
    for (let i = 0; i < 12; i++) await field.press('ArrowDown');
    await expect(hits.nth(12)).toHaveAttribute('aria-selected', 'true');
    await expect(hits.nth(12)).toBeInViewport({ ratio: 0.95 });
    await field.fill('nothing-here');
    await field.press('Enter');
    await expect(page.getByText('Nothing matches “nothing-here”.')).toBeVisible();
    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('');
    await expect(hits).toHaveCount(0);
  });

  test('opening the drawer leaves focus in a filter already being edited @mobile', async ({ page, convo }) => {
    await convo();
    const now = new Date('2026-12-01T10:00:00Z');
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(now.getTime() + 1000));
    await page.getByRole('button', { name: 'Conversations', exact: true }).click();
    const filter = page.getByRole('searchbox', { name: 'Filter by title' });
    await filter.fill('Lisbon');
    await page.clock.runFor(100);
    await expect(filter).toBeFocused();
    await page.clock.resume();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('thread-title')).toHaveText('Lisbon weekend');
  });

  test('filters conversations by title without exposing hidden threads @mobile', async ({ page, convo }) => {
    await convo();
    const open = page.getByRole('button', { name: 'Conversations', exact: true });
    await open.click();
    const filter = page.getByRole('searchbox', { name: 'Filter by title' });
    await filter.fill('printer');
    await expect(page.getByText('No matching conversations')).toBeVisible();
    await expect(page.getByTestId('thread-row')).toHaveCount(0);
    await page.getByLabel('Show hidden conversations').check();
    await expect(page.getByTestId('thread-row')).toContainText('Printer setup');
    await page.getByRole('button', { name: 'Close conversations' }).click();
    await expect(filter).toBeHidden();
    await open.click();
    await expect(filter).toHaveValue('');
    await filter.fill('LISBON');
    await expect(page.getByTestId('thread-row')).toHaveCount(1);
    await filter.press('Enter');
    await expect(page.getByTestId('thread-title')).toHaveText('Lisbon weekend');
    await expect(filter).toBeHidden();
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

  test('renders an untrusted reply without scripts, remote loads or styling hooks', async ({ page, convo, mock }) => {
    await convo();
    const offsite: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).hostname.endsWith('.example')) offsite.push(r.url());
    });
    await mock.emit('node.created', { node: assistantNode(9001, HOSTILE) });
    const reply = page.locator('[data-node-id="9001"] .prose-ot');
    await expect(reply).toContainText('Hostile reply.');
    await expect(reply.locator('script, iframe, form, [style], [id], [onclick], [onerror]')).toHaveCount(0);
    await expect(reply.locator('[class*="fixed"], [class*="inset-0"]')).toHaveCount(0);
    // A remote image is a link to click, never something that loads by itself.
    await expect(reply.locator('img[src]')).toHaveCount(0);
    await expect(reply.getByRole('link', { name: 'Image: remote' })).toHaveAttribute(
      'href',
      'https://tracker.example/md.png',
    );
    const hrefs = await reply.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
    expect(hrefs.filter((h) => h !== null).sort()).toEqual(
      [ATTACHMENT, 'https://shop.example/tiles', 'https://tracker.example/md.png'].sort(),
    );
    // An input is only ever a checkbox that cannot be typed into or ticked: the two of the task
    // list, and what is left of the password field.
    const boxes = reply.locator('input');
    await expect(boxes).toHaveCount(3);
    for (const box of await boxes.all()) {
      await expect(box).toHaveAttribute('type', 'checkbox');
      await expect(box).toBeDisabled();
    }
    // What Markdown itself produces survives: list numbering and column alignment.
    await expect(reply.locator('ol')).toHaveAttribute('start', '3');
    await expect(reply.locator('td', { hasText: '$1,900' })).toHaveAttribute('align', 'right');
    // Links that leave the app open in a new tab, the box's own files included.
    for (const name of ['the quote', 'the shop']) {
      await expect(reply.getByRole('link', { name })).toHaveAttribute('target', '_blank');
      await expect(reply.getByRole('link', { name })).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(offsite).toEqual([]);
  });

  test('quotes a reply as plain text, without its Markdown', async ({ page, convo, mock }) => {
    await convo();
    await mock.emit('node.created', {
      node: assistantNode(9002, '## Plan\n\n**Tile** arrives on `Friday`, see [the quote](https://shop.example/q).'),
    });
    const reply = page.locator('[data-node-id="9002"]');
    await expect(reply).toContainText('Tile arrives on Friday');
    await reply.hover();
    await reply.getByRole('button', { name: 'Reply' }).click();
    await expect(page.getByTestId('reply-preview')).toContainText('Plan Tile arrives on Friday, see the quote.');
  });

  test('shows notifications from the box', async ({ page, convo, mock }) => {
    await convo();
    await mock.emit('notification', { title: 'Laundry is done', body: 'The dryer finished.', urgency: 'normal' });
    await expect(page.getByText('Laundry is done')).toBeVisible();
    await expect(page.getByText('The dryer finished.')).toBeVisible();
  });
});

test('one server task card approves, answers, and undoes a file change @mobile', async ({ page, convo, mock }) => {
  const task = {
    id: 'st1',
    goal: 'Create a report',
    thread_id: 0,
    status: 'awaiting_approval',
    message: 'Waiting for approval',
    created_at: 10,
    updated_at: 10,
  };
  const question = {
    id: 'q1',
    tool: 'ask_user',
    label: 'What should the report be called?',
    output: '',
    failed: false,
    change: null,
  };
  const step = {
    id: 's2',
    tool: 'file_write',
    label: 'write /tmp/report.txt',
    output: 'created',
    failed: false,
    change: { action: 'created', path: '/tmp/report.txt', diff: '+ Hello', undone: false },
  };
  await page.route('**/api/server-tasks/st1**', async (route) => {
    const request = route.request();
    if (request.url().endsWith('/approve')) {
      task.status = 'awaiting_input';
      task.message = question.label;
    } else if (request.url().endsWith('/answer')) {
      expect(request.postDataJSON()).toEqual({ answer: 'report.txt', question_id: 'q1' });
      task.status = 'done';
      task.message = 'Report saved';
    } else if (request.url().endsWith('/undo')) {
      expect(request.postDataJSON()).toEqual({ step_id: 's2' });
      step.change.undone = true;
    }
    const steps = task.status === 'awaiting_input' ? [question] : task.status === 'done' ? [question, step] : [];
    await route.fulfill({ json: { task, steps } });
  });
  await convo();
  await mock.emit('node.created', {
    node: {
      ...assistantNode(9876, 'Server task'),
      role: 'context',
      kind: 'context_item',
      data: { purpose: 'server_task', server_task_id: 'st1' },
    },
  });
  const card = page.getByTestId('server-task');
  await card.getByRole('button', { name: 'Allow task' }).click();
  await card.getByRole('textbox', { name: 'Answer' }).fill('report.txt');
  await card.getByRole('button', { name: 'Resume' }).click();
  await expect(card).toContainText('Report saved');
  await card.locator('summary').click();
  await expect(card).toContainText('+ Hello');
  await card.getByRole('button', { name: 'Undo' }).click();
  await expect(card).toContainText('Undone');
  await expect(card).toHaveCount(1);
});
