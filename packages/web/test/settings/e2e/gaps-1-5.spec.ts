import { dialog, expect, requestsTo, test } from './fixtures';

/** §1.5 gaps in the PWA: A5 reconnect deep link, A13 Tools, A16 + MISSING-1 Browser, MISSING-2. */

test.describe('A5: the sign-in card reconnect link', () => {
  test('asks for confirmation before reconnecting and tidies the URL', async ({ page, fake, settings }) => {
    await settings('/settings/apps?id=com.slack&reconnect=con_slack_club');
    const confirm = dialog(page, 'Reconnect Slack?');
    await expect(confirm).toBeVisible();
    await expect(page).not.toHaveURL(/reconnect=/);
    await expect(page).toHaveURL(/\/settings\/apps\?id=com\.slack$/);
    await expect(page.locator('[data-testid="installed-app"][data-focused="true"]')).toContainText('Slack');
    // Visiting the link never auto-fires the POST mutation.
    expect(await requestsTo(fake, 'POST', '/connections/con_slack_club/reconnect')).toHaveLength(0);

    await confirm.getByRole('button', { name: 'Reconnect' }).click();
    await expect(dialog(page, 'Connect Slack')).toBeVisible();
    expect(await requestsTo(fake, 'POST', '/connections/con_slack_club/reconnect')).toHaveLength(1);

    // A reload after the flow does not prompt or start it again.
    await page.reload();
    await expect(page.getByTestId('installed-apps')).toBeVisible();
    await expect(dialog(page, 'Reconnect Slack?')).toHaveCount(0);
    expect(await requestsTo(fake, 'POST', '/connections/con_slack_club/reconnect')).toHaveLength(1);
  });

  test('the older /settings/apps/<app> link still lands on the app and prompts to reconnect', async ({
    page,
    fake,
    settings,
  }) => {
    await settings('/settings/apps/com.slack?reconnect=con_slack_club');
    const confirm = dialog(page, 'Reconnect Slack?');
    await expect(confirm).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/apps\?id=com\.slack$/);
    expect(await requestsTo(fake, 'POST', '/connections/con_slack_club/reconnect')).toHaveLength(0);
    await confirm.getByRole('button', { name: 'Reconnect' }).click();
    await expect(dialog(page, 'Connect Slack')).toBeVisible();
    expect(await requestsTo(fake, 'POST', '/connections/con_slack_club/reconnect')).toHaveLength(1);
  });
});

test.describe('A13: Settings → Tools', () => {
  test('lists self-authored tools and skills, turns a tool off and deletes one', async ({ page, fake, settings }) => {
    await settings('/settings/tools');
    const tools = page.getByTestId('user-tool');
    await expect(tools).toHaveCount(2);
    const gate = page.locator('[data-testid="user-tool"][data-tool="prs_waiting"]');
    await expect(gate).toContainText('Gate: wake when GitHub PRs wait for my review');
    await expect(gate).toContainText('No arguments');

    await gate.getByRole('button', { name: 'Code' }).click();
    await expect(page.getByTestId('tool-code')).toContainText('list_review_requests');
    await page.keyboard.press('Escape');

    await gate.getByRole('switch', { name: 'Turn off prs_waiting' }).click();
    await expect(gate.getByRole('switch', { name: 'Turn on prs_waiting' })).toBeVisible();
    const patches = await requestsTo(fake, 'PATCH', '/sandbox/tools/prs_waiting');
    expect(patches.map((r) => r.body)).toEqual([{ enabled: false }]);

    await page.getByRole('button', { name: 'Delete weekly_digest' }).click();
    await dialog(page, 'Delete weekly_digest?').getByRole('button', { name: 'Delete' }).click();
    await expect(tools).toHaveCount(1);
    await expect.poll(async () => (await fake.state()).userTools.map((t) => t.name)).toEqual(['prs_waiting']);

    const skills = page.getByTestId('skill');
    await expect(skills).toHaveCount(2);
    await expect(page.locator('[data-testid="skill"][data-skill="amc-tickets"]')).toContainText('Unofficial');
    await expect(page.locator('[data-testid="skill"][data-skill="led-effects"]')).not.toContainText('Unofficial');
  });
});

test.describe('A16 + MISSING-1: Settings → Browser', () => {
  test('allows and stops allowing sites per profile, and deletes a profile', async ({ page, fake, settings }) => {
    await settings('/settings/browser');
    await expect(page.getByTestId('browser-profile')).toHaveCount(3);
    const amc = page.locator('[data-testid="browser-profile"][data-profile="amc"]');
    await expect(amc.getByTestId('allowed-site')).toHaveText(['amctheatres.com']);

    const robinhood = page.locator('[data-testid="browser-profile"][data-profile="robinhood"]');
    await expect(robinhood).toContainText('It may not browse any site with this sign-in yet.');
    await robinhood.getByLabel('Site to allow for robinhood').fill('https://www.Robinhood.com/account');
    await robinhood.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(robinhood.getByTestId('allowed-site')).toHaveText(['robinhood.com']);
    expect((await requestsTo(fake, 'PUT', '/browser/profiles/robinhood/sites')).map((r) => r.body)).toEqual([
      { site: 'robinhood.com' },
    ]);

    await robinhood.getByLabel('Site to allow for robinhood').fill('not a site');
    await robinhood.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(robinhood.getByRole('alert')).toHaveText('Enter a site such as amctheatres.com');

    await amc.getByRole('button', { name: 'Stop allowing amctheatres.com for amc' }).click();
    await expect(amc.getByTestId('allowed-site')).toHaveCount(0);
    await expect
      .poll(async () => (await fake.state()).browserProfiles.find((p) => p.profile === 'amc')?.sites)
      .toEqual([]);

    await amc.getByRole('button', { name: 'Delete' }).click();
    await dialog(page, 'Delete the amc profile?').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByTestId('browser-profile')).toHaveCount(2);
    expect(await requestsTo(fake, 'DELETE', '/browser/profiles/amc')).toHaveLength(1);
  });

  test('Sign in opens the box sign-in page for that profile', async ({ page, settings }) => {
    await settings('/settings/browser');
    const amc = page.locator('[data-testid="browser-profile"][data-profile="amc"]');
    const opened = page.context().waitForEvent('page');
    await amc.getByRole('button', { name: 'Sign in' }).click();
    const popup = await opened;
    await popup.waitForURL(/\/api\/browser\/vnc/);
    const url = new URL(popup.url());
    expect(url.pathname).toBe('/api/browser/vnc');
    expect(url.searchParams.get('profile')).toBe('amc');
    expect(url.searchParams.get('url')).toBe('https://amctheatres.com/');
  });
});

test.describe('MISSING-2: unofficial integrations', () => {
  test('the catalog marks an unofficial app', async ({ page, settings }) => {
    await settings('/settings/apps');
    const entry = page.getByTestId('catalog-entry').filter({ hasText: 'Whoop (community)' });
    await expect(entry.getByTestId('unofficial-badge')).toBeVisible();
    await expect(
      page.getByTestId('catalog-entry').filter({ hasText: 'Slack' }).getByTestId('unofficial-badge'),
    ).toHaveCount(0);
  });
});
