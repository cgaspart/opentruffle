import { expect, requestsTo, test } from './fixtures';

test.describe('schedules', () => {
  test('lists schedules with owners and plain-language timing', async ({ page, settings }) => {
    await settings('/settings/schedules');
    const rows = page.getByTestId('schedule-row');
    await expect(rows).toHaveCount(4);
    await expect(rows.filter({ hasText: 'Weekly review' }).getByRole('switch')).toHaveAttribute(
      'aria-checked',
      'false',
    );
    // Only your own schedules can be deleted; app and system ones can be paused.
    await expect(page.getByRole('button', { name: 'Delete Morning inbox sweep' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete Slack sync' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete Map rebuild' })).toHaveCount(0);
  });

  test('creates a schedule with the builder', async ({ page, fake, settings }) => {
    await settings('/settings/schedules');
    await page.getByRole('button', { name: 'New schedule' }).click();
    const editor = page.getByTestId('schedule-editor');
    await expect(editor).toBeVisible();

    // Nothing is sent until the form is valid.
    await editor.getByRole('button', { name: 'Create' }).click();
    await expect(editor.getByText(/name/i).first()).toBeVisible();
    expect(await requestsTo(fake, 'POST', '/schedules')).toHaveLength(0);

    await editor.getByLabel('Name').fill('Evening wind-down');
    await editor.getByRole('radio', { name: 'Repeating' }).click();
    await editor.getByLabel('Every').fill('30');
    await editor.getByLabel('Unit').selectOption('m');
    await editor.getByRole('switch', { name: 'Only between set hours' }).click();
    await editor.getByLabel('Window start').fill('18:00');
    await editor.getByLabel('Window end').fill('22:00');
    await editor.getByRole('button', { name: 'Weekdays' }).click();
    await expect(editor.getByTestId('schedule-preview')).toContainText('Every 30 minutes, 18:00–22:00, on weekdays');
    await editor.getByLabel('What should it do?').fill('Remind me to stretch.');
    await editor.getByRole('button', { name: 'Create' }).click();
    await expect(editor).toBeHidden();

    const row = page.getByTestId('schedule-row').filter({ hasText: 'Evening wind-down' });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Every 30 minutes');
    const created = (await requestsTo(fake, 'POST', '/schedules'))[0]!.body;
    expect(created).toMatchObject({
      name: 'Evening wind-down',
      enabled: true,
      spec: {
        kind: 'interval',
        every: '30m',
        daily_window: ['18:00', '22:00'],
        allowed_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      },
      action: { type: 'prompt', prompt: 'Remind me to stretch.' },
    });
  });

  test('edits run times and days of an existing schedule', async ({ page, fake, settings }) => {
    await settings('/settings/schedules');
    await page.getByRole('button', { name: 'Edit Morning inbox sweep' }).click();
    const editor = page.getByTestId('schedule-editor');
    await expect(page.getByRole('dialog', { name: 'Edit schedule' })).toBeVisible();
    await expect(editor.getByLabel('Name')).toHaveValue('Morning inbox sweep');
    await editor.getByRole('radio', { name: 'At set times' }).click();
    await editor.getByLabel('Run time 1').fill('07:15');
    await editor.getByRole('button', { name: 'Add time' }).click();
    await editor.getByLabel('Run time 2').fill('12:30');
    await editor.getByRole('button', { name: 'Weekends' }).click();
    await expect(editor.getByTestId('schedule-preview')).toContainText('At 07:15 and 12:30 on weekends');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor).toBeHidden();

    const sweep = (await fake.state()).schedules.find((s) => s.name === 'Morning inbox sweep');
    expect(sweep?.spec).toEqual({ kind: 'times', run_times: ['07:15', '12:30'], allowed_days: ['sat', 'sun'] });
    await expect(page.getByTestId('schedule-row').filter({ hasText: 'Morning inbox sweep' })).toContainText(
      'At 07:15 and 12:30 on weekends',
    );
  });

  test('rejects a malformed cron expression', async ({ page, fake, settings }) => {
    await settings('/settings/schedules?new=1');
    const editor = page.getByTestId('schedule-editor');
    await expect(editor).toBeVisible();
    await editor.getByLabel('Name').fill('Odd timing');
    await editor.getByRole('radio', { name: 'Cron' }).click();
    await editor.getByLabel('Cron expression (box time zone)').fill('every tuesday');
    await editor.getByLabel('What should it do?').fill('Ping me.');
    await editor.getByRole('button', { name: 'Create' }).click();
    await expect(editor.getByLabel('Cron expression (box time zone)')).toHaveAttribute('aria-invalid', 'true');
    expect(await requestsTo(fake, 'POST', '/schedules')).toHaveLength(0);
    await editor.getByLabel('Cron expression (box time zone)').fill('0 9 * * 2');
    await editor.getByRole('button', { name: 'Create' }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByTestId('schedule-row').filter({ hasText: 'Odd timing' })).toBeVisible();
  });

  test('pauses, runs now and deletes @mobile', async ({ page, fake, settings }) => {
    await settings('/settings/schedules');
    const toggle = page.getByRole('switch', { name: 'Morning inbox sweep enabled' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect
      .poll(async () => (await fake.state()).schedules.find((s) => s.name === 'Morning inbox sweep')?.enabled)
      .toBe(false);

    await page.getByRole('button', { name: 'Run Morning inbox sweep now' }).click();
    await expect.poll(async () => (await requestsTo(fake, 'POST', /^\/schedules\/[^/]+\/run$/)).length).toBe(1);

    await page.getByRole('button', { name: 'Delete Morning inbox sweep' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete Morning inbox sweep?' });
    await confirm.getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByTestId('schedule-row').filter({ hasText: 'Morning inbox sweep' })).toHaveCount(0);
    expect((await fake.state()).schedules.some((s) => s.name === 'Morning inbox sweep')).toBe(false);
  });
  test('the morning briefing follows news feeds: add, list and remove', async ({ page, fake, settings }) => {
    await settings('/settings/schedules');
    const feeds = page.getByTestId('briefing-feeds');
    await expect(feeds).toContainText('No feeds yet');
    const input = feeds.getByLabel('Feed or website address');

    await input.fill('intranet');
    await feeds.getByRole('button', { name: 'Add feed' }).click();
    await expect(feeds.getByRole('alert')).toContainText('no domain');
    expect(await requestsTo(fake, 'POST', '/apps/install')).toHaveLength(0);

    // The first feed installs the built-in feeds app and answers its form.
    await input.fill('news.example.com/rss');
    await feeds.getByRole('button', { name: 'Add feed' }).click();
    await expect(feeds.getByTestId('briefing-feed')).toHaveText(['news.example.com/rssRemove']);
    const [install] = await requestsTo(fake, 'POST', '/apps/install');
    expect(install?.body).toMatchObject({
      source: 'dev.opentruffle.feeds',
      kind: 'catalog',
      label: 'news.example.com/rss',
    });
    const steps = await requestsTo(fake, 'POST', /^\/apps\/install\/[^/]+\/step$/);
    expect(steps.at(-1)?.body).toEqual({ answers: { feeds: 'https://news.example.com/rss' } });
    await expect(input).toHaveValue('');

    // The next one is another connection of the installed app.
    await input.fill('https://jo.example.org/atom.xml');
    await input.press('Enter');
    await expect(feeds.getByTestId('briefing-feed')).toHaveCount(2);
    expect(await requestsTo(fake, 'POST', '/apps/dev.opentruffle.feeds/connections')).toHaveLength(1);

    await feeds.getByRole('button', { name: 'Remove news.example.com/rss' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(feeds.getByTestId('briefing-feed')).toHaveCount(1);
    await expect(feeds.getByTestId('briefing-feed')).toContainText('jo.example.org/atom.xml');
  });
});
