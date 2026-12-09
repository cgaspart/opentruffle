import { expect, test } from './fixtures';

/** Settings → Apps → Update (§1.6 D9): preview, redeploy in place, or reinstall when it cannot. */
test.describe('app update', () => {
  test('previews and redeploys an app in place, keeping its accounts', async ({ page, settings }) => {
    await settings('/settings/apps');
    await expect(
      page
        .getByTestId('installed-app')
        .filter({ hasText: 'Google Calendar' })
        .getByRole('button', { name: /Update/ }),
    ).toHaveCount(0);
    const slack = page.getByTestId('installed-app').filter({ hasText: 'Slack' });
    await slack.getByRole('button', { name: 'Update Slack' }).click();

    const dialog = page.getByRole('dialog', { name: 'Update Slack' });
    await expect(dialog.getByLabel('New version from')).toHaveValue('ghcr.io/example/com.slack:latest');
    const preview = page.waitForRequest((r) => r.url().endsWith('/api/apps/update') && r.method() === 'POST');
    await dialog.getByRole('button', { name: 'Check' }).click();
    expect((await preview).postDataJSON()).toEqual({
      app_id: 'com.slack',
      source: 'ghcr.io/example/com.slack:latest',
      kind: 'oci',
      dry_run: true,
    });
    await expect(dialog.getByTestId('update-preview')).toContainText('Update v1.2.0 → v1.3.0');
    await expect(dialog.getByTestId('update-preview')).toContainText('Keeps its 2 accounts');

    await dialog.getByRole('button', { name: 'Update', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(slack).toContainText('v1.3.0');
    await expect(slack.getByTestId('connection-row')).toHaveCount(2);
  });

  test('offers a reinstall when the new version needs setup again', async ({ page, fake, settings }) => {
    await settings('/settings/apps');
    const slack = page.getByTestId('installed-app').filter({ hasText: 'Slack' });
    await slack.getByRole('button', { name: 'Update Slack' }).click();
    const dialog = page.getByRole('dialog', { name: 'Update Slack' });
    await dialog.getByLabel('New version from').fill('ghcr.io/example/slack:needs-setup');
    await dialog.getByRole('button', { name: 'Check' }).click();
    await expect(dialog.getByTestId('update-blockers')).toContainText('needs input');
    await expect(dialog.getByTestId('update-preview')).toContainText('Needs a reinstall');
    await expect(dialog.getByRole('button', { name: 'Update', exact: true })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Reinstall' }).click();
    const confirm = page.getByRole('dialog', { name: 'Reinstall Slack?' });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('saved accounts and credentials');
    await confirm.getByRole('button', { name: 'Reinstall' }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await fake.state()).connections.filter((c) => c.app_id === 'com.slack')).toEqual([]);
    // The fresh install starts with the new source.
    await expect(page.getByRole('dialog')).toBeVisible();
  });
});
