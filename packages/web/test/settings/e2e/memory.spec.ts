import { expect, requestsTo, test } from './fixtures';

test.describe('memory', () => {
  test('shows history: changes, corrections and what was true on a date', async ({ page, settings }) => {
    await settings('/settings/memory');
    const items = page.getByTestId('memory-item');
    await expect(items.filter({ hasText: 'Sam works at Northwind as design lead.' })).toBeVisible();
    // The superseded row is hidden until history is on.
    await expect(items.filter({ hasText: 'Fable Labs' })).toHaveCount(0);

    await page.getByRole('switch', { name: 'Show history' }).click();
    const employer = items.filter({ hasText: 'Sam works at Northwind' });
    await employer.getByRole('button', { name: '1 earlier version' }).click();
    const older = employer.getByTestId('memory-version');
    await expect(older).toContainText('Sam works at Fable Labs as a product designer.');
    await expect(older).toContainText('Replaced');

    const partner = items.filter({ hasText: 'Alix' });
    await partner.getByRole('button', { name: '1 earlier version' }).click();
    await expect(partner.getByTestId('memory-version')).toContainText('Corrected');

    // As of March 2025 the old employer was the truth.
    await page.getByLabel('True on').fill('2025-03-01');
    await expect(page.getByText(/What it held true on/)).toBeVisible();
    await expect(items.filter({ hasText: 'Fable Labs' })).toBeVisible();
    await expect(items.filter({ hasText: 'Fable Labs' })).toContainText('Older version');
    // The newer version is not shown as its "earlier" history.
    await expect(items.filter({ hasText: 'Fable Labs' }).getByRole('button', { name: /earlier version/ })).toHaveCount(
      0,
    );
    await expect(items.filter({ hasText: 'Sam works at Northwind' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Any time' }).click();
    await expect(items.filter({ hasText: 'Sam works at Northwind' })).toBeVisible();
  });

  test('searches by #tag and with the tag picker', async ({ page, fake, settings }) => {
    await settings('/settings/memory');
    const items = page.getByTestId('memory-item');
    await page.getByLabel('Search memories').fill('#family');
    await expect(items.first()).toBeVisible();
    for (const text of await items.allTextContents()) expect(text).toContain('family');
    await expect(page.getByRole('button', { name: 'Clear tag filter' })).toBeVisible();
    const tagged = await requestsTo(fake, 'GET', /^\/memory\/items/);
    expect(tagged.length).toBeGreaterThan(0);

    await page.getByRole('button', { name: 'Clear tag filter' }).click();
    await expect(page.getByLabel('Search memories')).toHaveValue('');
    const picker = page.getByRole('combobox', { name: 'Filter by tag' });
    await picker.fill('wor');
    await page.getByRole('option', { name: /work/ }).first().click();
    await expect(page.getByRole('button', { name: 'Clear tag filter' })).toBeVisible();
    await expect(items.filter({ hasText: 'Sam works at Northwind' })).toBeVisible();
    await expect(items.filter({ hasText: 'Alix' })).toHaveCount(0);
  });

  test('editing adds a new version instead of overwriting', async ({ page, fake, settings }) => {
    await settings('/settings/memory');
    const card = page.getByTestId('memory-item').filter({ hasText: 'Northwind' });
    await card.getByRole('button', { name: 'Edit' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit memory' });
    await editor.getByLabel('What should it remember?').fill('Sam works at Northwind as head of design.');
    await editor.getByRole('button', { name: 'Save changes' }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByTestId('memory-item').filter({ hasText: 'head of design' })).toBeVisible();

    const mems = (await fake.state()).memories;
    const old = mems.find((m) => m.id === 'mem_employer_2');
    const next = mems.find((m) => m.text === 'Sam works at Northwind as head of design.');
    expect(next).toBeTruthy();
    expect(old?.superseded_by).toBe(next?.id);

    await page.getByRole('switch', { name: 'Show history' }).click();
    const chain = page.getByTestId('memory-item').filter({ hasText: 'head of design' });
    await chain.getByRole('button', { name: '2 earlier versions' }).click();
    await expect(chain.getByTestId('memory-version')).toHaveCount(2);
  });
});
