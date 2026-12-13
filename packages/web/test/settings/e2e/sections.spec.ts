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
