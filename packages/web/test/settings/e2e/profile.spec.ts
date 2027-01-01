import { dialog, expect, test } from './fixtures';

test('Models follows a pending switch through rollback and reports the cause', async ({ page, settings }) => {
  let switching = false;
  let failed = false;
  await page.route('**/api/system/profile', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    switching = true;
    await route.fulfill({ status: 202, json: { profile: 'turbo' } });
  });
  await page.route('**/api/system/status', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (failed) json.profile_error = 'Missing ot-gufo.service';
    else if (switching) json.switching_to = 'turbo';
    await route.fulfill({ response, json });
  });
  await settings('/settings/models');
  const panel = page.getByTestId('model-profile');
  const standard = panel.getByRole('radio', { name: /^Standard/ });
  const turbo = panel.getByRole('radio', { name: /^Turbo/ });
  await expect(standard).toBeChecked();
  await turbo.click();
  await dialog(page, 'Switch to Turbo?').getByRole('button', { name: 'Switch', exact: true }).click();
  await expect(turbo).toContainText('Switching');
  await expect(standard).toBeDisabled();
  failed = true;
  await expect(panel.getByRole('alert')).toContainText('Missing ot-gufo.service');
  await expect(standard).toBeChecked();
  await expect(turbo).not.toBeChecked();
  await expect(turbo).toBeEnabled();
});
