import { dialog, expect, requestsTo, test } from './fixtures';

/**
 * §1.7 device, privacy and ops in Settings: the LAN address and its CA (O1), turning remote
 * access on through a first Tailscale sign-in and a Headscale server (O2), checking, downloading
 * and installing updates and seeing a rollback (O6), device health and task speed on the System
 * page (O9), and deleting what a connection brought in separately from removing it (O10).
 */

const FAKE_CA_SHA256 = '3f8a0c5e9d1b7a2c4e6f8091a3b5c7d9e1f3a5b7c9d1e3f5a7b9c1d3e5f7a9b1';

test.describe('remote access and the home network', () => {
  test('shows the LAN address, the CA fingerprint and downloads the certificate', async ({ page, settings }) => {
    await settings('/settings/remote');
    const lan = page.getByTestId('lan');
    await expect(lan).toContainText('https://opentruffle.local:7443');
    await expect(lan.getByTestId('lan-ca-fingerprint')).toContainText(FAKE_CA_SHA256);
    const download = page.waitForEvent('download');
    await lan.getByRole('link', { name: 'Download certificate' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('opentruffle-ca.crt');
    const path = await file.path();
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(path, 'utf8')).toContain('-----BEGIN CERTIFICATE-----');
  });

  test('first-time remote access: sign in to Tailscale, then the address is ready', async ({
    page,
    fake,
    settings,
  }) => {
    await settings('/settings/remote');
    const panel = page.getByTestId('remote');
    await expect(panel).toContainText('Remote access is off');
    await page.getByRole('switch', { name: 'Remote access' }).click();
    const login = panel.getByTestId('remote-login');
    await expect(login).toBeVisible();
    await expect(login.getByRole('link', { name: 'Sign in to Tailscale' })).toHaveAttribute(
      'href',
      'https://login.tailscale.com/a/1f2e3d4c',
    );
    await expect(login.getByRole('img', { name: 'Tailscale sign-in link' })).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Remote access' })).toBeChecked();

    // The owner signs in on their phone; the page moves on by itself.
    await fake.remoteLogin();
    const ready = panel.getByTestId('remote-ready');
    await expect(ready).toBeVisible({ timeout: 10_000 });
    await expect(ready).toContainText('https://box.tail1234.ts.net');
    await expect(panel).toContainText('Connected');

    await page.getByRole('switch', { name: 'Remote access' }).click();
    await expect(panel).toContainText('Remote access is off');
    expect((await requestsTo(fake, 'POST', '/system/remote')).map((r) => r.body)).toEqual([
      { on: true },
      { on: false },
    ]);
    expect((await fake.state()).remote).toMatchObject({ on: false });
  });

  test('a Headscale login server is used for the sign-in', async ({ page, fake, settings }) => {
    await settings('/settings/remote');
    const panel = page.getByTestId('remote');
    await panel.getByText('Use your own control server (Headscale)').click();
    const field = panel.getByLabel('Login server');
    await field.fill('headscale.example.com');
    await expect(panel.getByText('Use a full https:// address.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Save and connect' })).toBeDisabled();
    await field.fill('https://headscale.example.com');
    await panel.getByRole('button', { name: 'Save and connect' }).click();
    await expect(panel.getByTestId('remote-login').getByRole('link', { name: 'Sign in to Tailscale' })).toHaveAttribute(
      'href',
      'https://headscale.example.com/a/1f2e3d4c',
    );
    expect((await requestsTo(fake, 'POST', '/system/remote')).at(-1)?.body).toEqual({
      on: true,
      login_server: 'https://headscale.example.com',
    });
    expect((await fake.state()).settings.remote).toEqual({
      enabled: true,
      login_server: 'https://headscale.example.com',
    });
  });
});

test.describe('updates', () => {
  test('"Check now" answers at once and shows the download it started', async ({ page, fake, settings }) => {
    await settings('/settings/system');
    const panel = page.getByTestId('updates');
    await expect(panel).toContainText('Version 0.2.0 is available');
    await panel.getByRole('button', { name: 'Check now' }).click();
    await expect.poll(async () => (await requestsTo(fake, 'POST', '/system/updates/check')).length).toBe(1);
    await expect(panel.getByTestId('update-downloading')).toContainText('Downloading…');
    await expect(panel.getByRole('button', { name: 'Install and restart' })).toBeVisible({ timeout: 15_000 });
    expect((await fake.state()).updates).toMatchObject({ downloaded: true, applied: false });
  });

  test('"Download and install" downloads first', async ({ page, fake, settings }) => {
    await settings('/settings/system');
    const panel = page.getByTestId('updates');
    await expect(panel).toContainText('Version 0.2.0 is available');
    await panel.getByRole('button', { name: 'Download and install' }).click();
    await expect(panel.getByTestId('update-downloading')).toContainText('Downloading, then installing');
    // The panel polls while it downloads, then the update unit starts.
    await expect.poll(async () => (await fake.state()).updates.applied, { timeout: 15_000 }).toBe(true);
    await expect(panel.getByTestId('update-downloading')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Install and restart' })).toBeVisible();
  });

  test('"Download" stages the release without installing it', async ({ page, fake, settings }) => {
    await settings('/settings/system');
    const panel = page.getByTestId('updates');
    await panel.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(panel.getByTestId('update-downloading')).toContainText('Downloading…');
    await expect(panel.getByRole('button', { name: 'Install and restart' })).toBeVisible({ timeout: 15_000 });
    expect((await fake.state()).updates).toMatchObject({ downloaded: true, applied: false });
  });

  test('a rolled-back update is shown, and a box that cannot download says how to update', async ({
    page,
    fake,
    settings,
  }) => {
    await fake.updates({
      current: '0.1.0',
      latest: '0.2.0',
      available: true,
      downloaded: false,
      can_download: false,
      last_result: {
        ok: false,
        from: '0.1.0',
        to: '0.2.0',
        error: 'The health check failed after 90 s.',
        dream_doctor: null,
        finished_at: Date.now() - 3_600_000,
      },
    });
    await settings('/settings/system');
    const panel = page.getByTestId('updates');
    const last = panel.getByTestId('update-last-result');
    await expect(last).toContainText('Rolled back');
    await expect(last).toContainText('failed and the box went back to 0.1.0. The health check failed after 90 s.');
    await expect(panel.getByTestId('update-manual')).toContainText('install.sh update');
    await expect(panel.getByRole('button', { name: 'Download and install' })).toHaveCount(0);
  });
});

test.describe('device health and task speed on the System page', () => {
  test('shows free storage and task-completion percentiles per trigger', async ({ page, settings }) => {
    await settings('/settings/system');
    const storage = page.getByTestId('storage');
    await expect(storage).toContainText('1240 GB free of 1863 GB');
    await expect(storage).toContainText('Plenty of space');
    await expect(storage.getByRole('meter', { name: 'Disk used' })).toHaveAttribute('aria-valuenow', '33');

    const latency = page.getByTestId('latency');
    await expect(latency).toContainText('Time to finish');
    const user = latency.getByTestId('latency-user');
    await expect(user).toContainText('Your messages (412)');
    await expect(user).toContainText('2.4 s');
    await expect(user).toContainText('7.8 s');
    await expect(user).toContainText('21.0 s');
    await expect(latency.getByTestId('latency-schedule')).toContainText('Schedules (57)');
    await expect(latency.getByRole('columnheader', { name: 'Slowest (p99)' })).toBeVisible();
  });
});

test.describe('deleting what a connection brought in (O10)', () => {
  test('is its own action: the connection stays connected', async ({ page, fake, settings }) => {
    await settings('/settings/apps');
    const row = page.locator('[data-connection-id="con_cal"]');
    await expect(row).toContainText('34 items learned');
    await row.getByRole('button', { name: 'Delete data from personal' }).click();
    const confirm = dialog(page, 'Delete what Google Calendar · personal brought in?');
    await expect(confirm).toContainText('The account stays connected');
    await confirm.getByRole('button', { name: 'Delete data' }).click();
    await expect(page.getByText('Deleted 34 items')).toBeVisible();
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: 'Delete data from personal' })).toHaveCount(0);
    const state = await fake.state();
    expect(state.connections.some((c) => c.id === 'con_cal')).toBe(true);
    expect(state.context.some((x) => x.connection_id === 'con_cal')).toBe(false);
  });

  test('removing keeps the data unless asked; what is left can be deleted later', async ({ page, fake, settings }) => {
    await settings('/settings/apps');
    const leftover = page.getByTestId('leftover-data');
    await expect(leftover).toContainText('Gmail · removed account');
    await expect(leftover).toContainText('52 items');

    // Remove without deleting: the data stays and shows up under removed sources.
    await page.locator('[data-connection-id="con_slack_work"]').getByRole('button', { name: 'Remove work' }).click();
    const remove = dialog(page, 'Remove Slack · work?');
    await expect(remove.getByRole('checkbox', { name: /Also delete what it brought in/ })).not.toBeChecked();
    await remove.getByRole('button', { name: 'Remove' }).click();
    await expect(leftover.getByTestId('leftover-source')).toHaveCount(2);
    await expect(leftover).toContainText('128 items');
    expect((await requestsTo(fake, 'DELETE', '/connections/con_slack_work')).length).toBe(1);
    expect((await fake.state()).context.some((x) => x.connection_id === 'con_slack_work')).toBe(true);

    // Remove with the checkbox: nothing is left behind.
    await page
      .locator('[data-connection-id="con_slack_club"]')
      .getByRole('button', { name: 'Remove running club' })
      .click();
    const remove2 = dialog(page, 'Remove Slack · running club?');
    await remove2.getByRole('checkbox', { name: /Also delete what it brought in/ }).check();
    await remove2.getByRole('button', { name: 'Remove' }).click();
    await expect
      .poll(async () => (await fake.state()).context.some((x) => x.connection_id === 'con_slack_club'))
      .toBe(false);
    await expect(leftover.getByTestId('leftover-source')).toHaveCount(2);

    // Later, delete what the removed Gmail account left.
    await leftover.getByRole('button', { name: 'Delete data from Gmail · removed account' }).click();
    await dialog(page, 'Delete what Gmail · removed account brought in?')
      .getByRole('button', { name: 'Delete data' })
      .click();
    await expect(leftover.getByTestId('leftover-source')).toHaveCount(1);
    await leftover.getByRole('button', { name: 'Delete data from Slack · removed account' }).click();
    await dialog(page, 'Delete what Slack · removed account brought in?')
      .getByRole('button', { name: 'Delete data' })
      .click();
    await expect(page.getByTestId('leftover-data')).toHaveCount(0);
    expect((await fake.state()).context.map((x) => x.connection_id)).toEqual(['con_cal']);
  });
});
