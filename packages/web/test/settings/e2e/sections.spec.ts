import { expect, test } from './fixtures';

/** Every Settings section loads its data from the box without errors. */
const SECTIONS: [id: string, title: string, ready: string][] = [
  ['account', 'Account', 'you-panel'],
  ['memory', 'Memory', 'memories-tab'],
  ['instructions', 'Custom instructions', 'instructions'],
  ['notifications', 'Notifications', 'quiet-hours'],
  ['apps', 'Apps', 'installed-apps'],
  ['permissions', 'Permissions', 'permission-matrix'],
  ['schedules', 'Schedules', 'schedules'],
  ['tools', 'Tools', 'user-tools'],
  ['browser', 'Browser', 'browser-profiles'],
  ['dream', 'Dreaming', 'dream-settings'],
  ['audio', 'Audio', 'voice'],
  ['models', 'Models', 'model-profile'],
  ['remote', 'Remote access', 'remote'],
  ['privacy', 'Privacy', 'airgap'],
  ['ambient', 'Ambient light', 'ambient-light'],
  ['developers', 'Coding agents', 'agent-skills'],
  ['system', 'System', 'updates'],
];

test.describe('settings sections', () => {
  test('the index lists every section and links to it', async ({ page, settings }) => {
    await settings('/settings');
    for (const [id, title] of SECTIONS) {
      await expect(page.locator(`a[href="/settings/${id}"]`).first()).toContainText(title);
    }
  });

  test('search finds settings by control name and clears in place @mobile', async ({ page, settings }) => {
    await settings();
    const search = page.getByRole('searchbox', { name: 'Search settings' });
    const nav = page.getByRole('navigation', { name: 'Settings sections' });
    await search.fill('NO SUCH SETTING');
    await expect(nav.getByRole('status')).toContainText('No settings found');
    await expect(nav.getByRole('link')).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear settings search' }).click();
    await expect(search).toBeFocused();
    await expect(nav.getByRole('link')).toHaveCount(SECTIONS.length);

    await search.fill('mcp');
    await expect(nav.getByRole('link')).toHaveCount(2);
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await search.fill('  recovery   CODES ');
    await expect(nav.getByRole('link')).toHaveCount(1);
    await expect(nav.getByRole('link')).toHaveAttribute('href', '/settings/account');
    await expect(page).toHaveURL(/\/settings$/);
    await search.press('Enter');
    await expect(page).toHaveURL(/\/settings\/account$/);
    await expect(page.getByTestId('you-panel')).toBeVisible();
  });

  test('unfolding and rotating keeps unsaved settings and the section in view @mobile', async ({ page, settings }) => {
    await page.setViewportSize({ width: 382, height: 812 });
    await settings('/settings/instructions');
    const draft = page.getByRole('textbox', { name: 'What should it always keep in mind?' });
    await draft.fill('An unsaved instruction');
    const sidebar = page.getByTestId('settings-sidebar');
    for (const viewport of [
      { width: 626, height: 890 },
      { width: 951, height: 585 },
      { width: 669, height: 867 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(sidebar).toBeVisible({ visible: viewport.width === 951 });
      await expect(draft).toHaveValue('An unsaved instruction');
      await expect(page.getByRole('button', { name: 'Revert' })).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    }
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(page.getByRole('button', { name: 'Close settings' })).toBeInViewport();
    await expect(page.getByTestId('settings').getByRole('link', { name: 'Settings' })).toBeInViewport();
  });

  test('unfolded layouts give every settings link a clear touch target @mobile', async ({ page, settings }) => {
    await settings();
    const links = page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link');
    await expect(links).toHaveCount(SECTIONS.length);
    await page.evaluate(() => document.fonts.ready);
    for (const viewport of [
      { width: 626, height: 890 },
      { width: 669, height: 867 },
      { width: 951, height: 585 },
    ]) {
      await page.setViewportSize(viewport);
      await expect
        .poll(() =>
          links.evaluateAll((items) =>
            items.every((item) => {
              const r = item.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 1);
              return r.height >= 44 && r.left >= 0 && r.right <= innerWidth && item.contains(hit);
            }),
          ),
        )
        .toBe(true);
    }
  });

  test('the unfolded settings sidebar filters and keeps the selected link visible @mobile', async ({
    page,
    settings,
  }) => {
    await page.setViewportSize({ width: 951, height: 585 });
    await settings('/settings/system');
    const sidebar = page.getByTestId('settings-sidebar');
    const search = sidebar.getByRole('searchbox', { name: 'Search settings' });
    await search.fill('air gap');
    await sidebar.getByRole('link', { name: 'Privacy' }).click();
    await expect(page.getByTestId('airgap')).toBeVisible();
    await expect(search).toHaveValue('');
    await expect(sidebar.locator('[aria-current="page"]')).toHaveText('Privacy');
    await expect(sidebar.locator('[aria-current="page"]')).toBeInViewport({ ratio: 1 });
  });

  for (const [id, title, ready] of SECTIONS) {
    test(`${title} loads`, async ({ page, settings }) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await settings(`/settings/${id}`);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(page.getByTestId(ready)).toBeVisible();
      await expect(page.getByRole('alert').filter({ hasText: /failed|error|not found/i })).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }

  test('persists the default thinking depth for chats', async ({ page, settings }) => {
    await settings('/settings/models');
    const panel = page.getByTestId('reasoning-effort');
    await expect(panel.getByRole('radio', { name: /^Low/ })).toHaveAttribute('aria-checked', 'true');
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PUT');
    await panel.getByRole('radio', { name: /^High/ }).click();
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(panel.getByRole('radio', { name: /^High/ })).toHaveAttribute('aria-checked', 'true');
  });

  test('Close leaves settings for the view they were opened from @mobile', async ({ page, settings }) => {
    await settings('/convo');
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    await page.locator('a[href="/settings/audio"]').first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Audio' })).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page).toHaveURL(/\/convo$/);

    // Opened directly, there is nothing to go back to: Close goes Home.
    await settings('/settings');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test('factory reset erases the box and returns to setup', async ({ page, fake, settings }) => {
    await settings('/settings/system');
    await page.getByTestId('factory-reset').getByRole('button', { name: 'Factory reset' }).click();
    const confirm = page.getByRole('dialog', { name: 'Erase this box?' });
    const erase = confirm.getByRole('button', { name: 'Erase everything' });
    await expect(erase).toBeDisabled();
    await confirm.getByLabel('Type RESET to confirm').fill('RESET');
    const sent = page.waitForRequest((r) => r.url().endsWith('/api/system/factory-reset') && r.method() === 'POST');
    await erase.click();
    expect((await sent).postDataJSON()).toEqual({ keep_models: true, confirm: 'RESET' });
    await expect(page).toHaveURL(/\/onboarding/);
    await expect(page.getByTestId('onboarding-welcome')).toBeVisible();
    await expect.poll(async () => (await fake.state()).setupComplete).toBe(false);
  });
});
