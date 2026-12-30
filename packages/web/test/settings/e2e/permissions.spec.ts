import { expect, requestsTo, test } from './fixtures';

test.describe('permissions', () => {
  test('changes the default and shows it on accounts that follow it', async ({ page, fake, settings }) => {
    await settings('/settings/permissions');
    const global = page.getByTestId('global-permission');
    await expect(global.getByRole('radio', { name: 'Read only' })).toBeChecked();

    const rows = page.getByTestId('permission-row');
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: 'running club' })).toContainText('Needs sign-in');

    const calendar = page.getByRole('combobox', { name: 'Google Calendar · personal' });
    await expect(calendar).toHaveValue('default');
    await expect(calendar.locator('option:checked')).toHaveText('Use default (Read only)');

    await global.getByRole('radio', { name: 'Read and write' }).click();
    await expect(global.getByRole('radio', { name: 'Read and write' })).toBeChecked();
    await expect(calendar.locator('option:checked')).toHaveText('Use default (Read and write)');
    await expect(rows.filter({ hasText: 'personal' })).toContainText('Now: Read and write');
    expect((await requestsTo(fake, 'PUT', '/permissions/global')).map((r) => r.body)).toEqual([
      { permission: 'read_write', auto_pay_under_usd: null },
    ]);
    expect((await fake.state()).settings.global_permission).toBe('read_write');
  });

  test('overrides one account', async ({ page, fake, settings }) => {
    await settings('/settings/permissions');
    const club = page.getByRole('combobox', { name: 'Slack · running club' });
    await club.selectOption('auto_review');
    await expect(club).toHaveValue('auto_review');
    await expect
      .poll(async () => (await fake.state()).connections.find((c) => c.id === 'con_slack_club')?.permission)
      .toBe('auto_review');
    const patches = await requestsTo(fake, 'PATCH', '/connections/con_slack_club');
    expect(patches.map((r) => r.body)).toEqual([{ permission: 'auto_review' }]);

    // It sticks across a reload, and other accounts are untouched.
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Slack · running club' })).toHaveValue('auto_review');
    await expect(page.getByRole('combobox', { name: 'Slack · work' })).toHaveValue('auto_review');
    await expect(page.getByRole('combobox', { name: 'Google Calendar · personal' })).toHaveValue('default');
  });

  test('sets a payment limit and rejects nonsense @mobile', async ({ page, fake, settings }) => {
    await settings('/settings/permissions');
    const pay = page.getByTestId('auto-pay');
    const amount = pay.getByLabel('Pay without asking when under (USD)');
    await amount.fill('lots');
    await expect(pay.getByRole('alert')).toContainText('Use an amount like 20');
    await expect(pay.getByRole('button', { name: 'Save' })).toBeDisabled();
    await amount.fill('$12.50');
    await pay.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Payments under $12.5 go through without asking')).toBeVisible();
    expect((await fake.state()).settings.auto_pay_under_usd).toBe(12.5);
    await amount.fill('');
    await pay.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Every payment will ask first')).toBeVisible();
    expect((await fake.state()).settings.auto_pay_under_usd).toBeNull();
  });

  test('edits an account from Apps, including review notes', async ({ page, fake, settings }) => {
    await settings('/settings/apps');
    const slack = page.getByTestId('installed-app').filter({ hasText: 'Slack' });
    await slack
      .getByTestId('connection-row')
      .filter({ hasText: 'work' })
      .getByRole('button', { name: 'Edit work' })
      .click();
    const editor = page.getByTestId('connection-editor');
    await expect(editor).toBeVisible();
    await editor.getByLabel('Name').fill('day job');
    await editor.getByRole('switch', { name: 'Act on its own initiative' }).click();
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor).toBeHidden();
    await expect(slack.getByTestId('connection-row').filter({ hasText: 'day job' })).toBeVisible();
    const con = (await fake.state()).connections.find((c) => c.id === 'con_slack_work');
    expect(con?.label).toBe('day job');
    const patches = await requestsTo(fake, 'PATCH', '/connections/con_slack_work');
    expect(patches.at(-1)?.body).toEqual({ label: 'day job', allow_proactive_writes: true });
  });

  test('configures server tasks policy, folders, remembered rules and emergency stop', async ({
    page,
    fake,
    settings,
  }) => {
    await settings('/settings/permissions');
    const panel = page.getByTestId('server-tasks-policy');
    await expect(panel).toBeVisible();
    const enable = panel.getByRole('switch', { name: 'Enable server tasks' });
    await expect(enable).toHaveAttribute('aria-checked', 'false');
    await enable.click();
    await expect(enable).toHaveAttribute('aria-checked', 'true');
    expect((await fake.state()).settings.server_tasks.enabled).toBe(true);

    // Add a project folder.
    await panel.getByLabel('Authorized project folders').fill('/home/sam/app');
    await panel.getByRole('button', { name: 'Add folder' }).click();
    await expect(panel.getByTestId('server-task-folders')).toContainText('/home/sam/app');

    // Revoke the remembered permission rule.
    const rules = panel.getByTestId('server-task-rules');
    await expect(rules).toContainText('ffmpeg');
    await rules.getByRole('button', { name: 'Revoke' }).click();
    await expect(rules).toBeHidden();

    // Emergency stop works.
    await panel.getByTestId('server-tasks-stop-all').click();
    await expect(page.getByText('No active server tasks were running')).toBeVisible();
  });
});
