import { expect, PASSPHRASE, requestsTo, test } from './fixtures';

test.describe('settings review fixes', () => {
  test('a wrong current passphrase keeps you signed in and says so next to the form', async ({
    page,
    fake,
    settings,
  }) => {
    await settings('/settings/account');
    await page.getByLabel('Current passphrase').fill('not the passphrase');
    await page.getByLabel('New passphrase', { exact: true }).fill('copper lantern quietly hums');
    await page.getByLabel('Repeat the new passphrase').fill('copper lantern quietly hums');
    await page.getByRole('button', { name: 'Change passphrase' }).click();

    await expect(page.getByText('The current passphrase is not right.')).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/account$/);
    // Still signed in: the session works and the passphrase did not change.
    expect((await page.request.get('/api/settings')).ok()).toBe(true);
    expect((await fake.state()).passphrase).toBe(PASSPHRASE);

    await page.getByLabel('Current passphrase').fill(PASSPHRASE);
    await page.getByRole('button', { name: 'Change passphrase' }).click();
    await expect.poll(async () => (await fake.state()).passphrase).toBe('copper lantern quietly hums');
  });

  test('the memory editor keeps what you typed when the list refreshes behind it', async ({ page, settings }) => {
    await settings('/settings/memory');
    await page.getByLabel('Search memories').fill('#family');
    await expect(page.getByRole('button', { name: 'Clear tag filter' })).toBeVisible();
    await page.getByRole('button', { name: 'New memory' }).click();
    const editor = page.getByRole('dialog', { name: 'New memory' });
    const text = editor.getByLabel('What should it remember?');
    await text.fill('Alix likes oolong tea.');

    // The reflector changes memory in the background: the list behind the dialog refetches.
    const refetched = page.waitForResponse(
      (r) => r.url().includes('/api/memory/items') && r.request().method() === 'GET',
    );
    const res = await page.request.post('/__mock/emit', {
      data: { type: 'memory.changed', payload: { entity: 'memory', op: 'create', id: null } },
    });
    expect(res.ok()).toBe(true);
    await refetched;
    // Let the refetched list render behind the dialog before checking the draft survived it.
    await page.waitForTimeout(300);
    await expect(text).toHaveValue('Alix likes oolong tea.');
  });

  test('air-gap turns off remote access and the app catalog outside Privacy too', async ({ page, fake, settings }) => {
    await settings('/settings/privacy');
    await page.getByRole('switch', { name: 'Air-gap mode' }).click();
    await page
      .getByRole('dialog', { name: 'Take the box offline?' })
      .getByRole('button', { name: 'Go offline' })
      .click();
    await expect(page.getByTestId('airgap-verify')).toBeVisible();

    await page.goto('/settings/remote');
    await expect(page.getByRole('switch', { name: 'Remote access' })).toBeDisabled();
    await expect(page.getByTestId('remote').getByTestId('airgap-note')).toBeVisible();

    await page.goto('/settings/apps');
    const catalog = page.getByTestId('app-catalog');
    await expect(catalog.getByTestId('airgap-note')).toContainText('The app catalog is off');
    await expect(catalog.getByTestId('catalog-entry')).toHaveCount(0);
    expect(await requestsTo(fake, 'GET', /^\/apps\/catalog/)).toHaveLength(0);

    await page.getByRole('button', { name: 'Add MCP' }).click();
    const add = page.getByRole('dialog', { name: 'Add an MCP server or app' });
    await add.getByLabel('Where is it?').fill('https://mcp.example.com/mcp');
    await expect(add.getByText(/needs the internet, which air-gap blocks/)).toBeVisible();
    await expect(add.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
    await add.getByLabel('Where is it?').fill('/srv/apps/weather');
    await expect(add.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
  });

  test('frontier models and hosted search say where their API key goes', async ({ page, settings }) => {
    await settings('/settings/privacy');
    await page.getByRole('switch', { name: 'Allow frontier models' }).click();
    await expect(page.getByTestId('frontier-key')).toContainText('frontier.anthropic.api_key');
    await page.getByLabel('Web search').selectOption('brave');
    await expect(page.getByTestId('web-search-key')).toContainText('brave_api_key');
    await expect(page.getByTestId('web-search-key')).toContainText('fall back to SearXNG');
  });
});
