import { dialog, expect, PASSPHRASE, requestsTo, test } from './fixtures';

const PORT = Number(process.env.E2E_SETTINGS_PORT ?? 7392);
const LOCALHOST_ORIGIN = `http://localhost:${PORT}`;

test.describe('passkeys, re-authentication, Dream check, and token speed', () => {
  test('warns about IP host on 127.0.0.1 and offers a direct link to localhost', async ({ page, settings }) => {
    await settings('/settings/account');
    const notice = page.getByTestId('passkey-unavailable');
    await expect(notice).toContainText('Passkeys cannot be used on an IP address');
    await expect(notice.getByRole('link', { name: 'Open on localhost' })).toHaveAttribute(
      'href',
      `${LOCALHOST_ORIGIN}/settings/account`,
    );
  });

  test('re-authenticates in place and preserves passkey name on stale sessions', async ({ page, fake }) => {
    // Sign in on http://localhost so WebAuthn is enabled for this origin.
    const loginRes = await page.request.post(`${LOCALHOST_ORIGIN}/api/auth/login`, {
      data: { passphrase: PASSPHRASE, device_name: 'Playwright' },
    });
    expect(loginRes.ok()).toBe(true);
    await page.addInitScript(() => {
      const makeCred = () => ({
        id: 'fake-cred-id-1',
        rawId: new Uint8Array([1, 2, 3]).buffer,
        type: 'public-key',
        getClientExtensionResults: () => ({}),
        toJSON: () => ({
          id: 'fake-cred-id-1',
          rawId: 'fake-cred-id-1',
          type: 'public-key',
          response: {
            clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0',
            attestationObject: 'o2NmbXRkbm9uZQ',
          },
          clientExtensionResults: {},
        }),
      });
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: { create: async () => makeCred(), get: async () => makeCred() },
      });
    });

    await page.goto(`${LOCALHOST_ORIGIN}/settings/account`);
    await expect(page.getByTestId('you-panel')).toBeVisible();
    await fake.reauth(true);

    await page.getByLabel('Passkey name').fill('iPhone 16 Pro');
    await page.getByRole('button', { name: 'Add a passkey' }).click();

    const reauth = dialog(page, 'Confirm it’s you');
    await expect(reauth).toBeVisible();

    // Wrong passphrase stays inline in the dialog without losing the typed passkey name.
    await reauth.getByLabel('Passphrase').fill('wrong passphrase');
    await reauth.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(reauth.getByText('That passphrase is not right.')).toBeVisible();

    // Right passphrase confirms, closes the dialog and completes passkey registration automatically.
    await reauth.getByLabel('Passphrase').fill(PASSPHRASE);
    await reauth.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(reauth).toBeHidden();
    await expect(page.getByTestId('passkey-list')).toContainText('iPhone 16 Pro');
    expect((await fake.state()).passkeys).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'iPhone 16 Pro' })]),
    );
  });

  test('offers a one-tap passkey continuation when browser drops gesture after re-auth', async ({ page, fake }) => {
    const loginRes = await page.request.post(`${LOCALHOST_ORIGIN}/api/auth/login`, {
      data: { passphrase: PASSPHRASE, device_name: 'Playwright' },
    });
    expect(loginRes.ok()).toBe(true);
    await page.addInitScript(() => {
      let calls = 0;
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: {
          create: async () => {
            calls += 1;
            if (calls === 1) throw new DOMException('Not allowed after async await', 'NotAllowedError');
            return {
              id: 'safari-cred-1',
              rawId: new Uint8Array([4, 5, 6]).buffer,
              type: 'public-key',
              getClientExtensionResults: () => ({}),
              toJSON: () => ({
                id: 'safari-cred-1',
                rawId: 'safari-cred-1',
                type: 'public-key',
                response: {
                  clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0',
                  attestationObject: 'o2NmbXRkbm9uZQ',
                },
                clientExtensionResults: {},
              }),
            };
          },
        },
      });
    });

    await page.goto(`${LOCALHOST_ORIGIN}/settings/account`);
    await fake.reauth(true);
    await page.getByLabel('Passkey name').fill('Safari iPhone');
    await page.getByRole('button', { name: 'Add a passkey' }).click();

    const reauth = dialog(page, 'Confirm it’s you');
    await reauth.getByLabel('Passphrase').fill(PASSPHRASE);
    await reauth.getByRole('button', { name: 'Confirm', exact: true }).click();

    const cont = dialog(page, 'Finish adding your passkey');
    await expect(cont).toBeVisible();
    await cont.getByRole('button', { name: 'Continue with passkey' }).click();
    await expect(cont).toBeHidden();
    await expect(page.getByTestId('passkey-list')).toContainText('Safari iPhone');
  });

  test('re-authenticates in place for recovery codes and API keys', async ({ page, fake, settings }) => {
    await settings('/settings/account');
    await fake.reauth(true);

    // Recovery codes
    await page.getByRole('button', { name: 'Make new codes' }).click();
    await dialog(page, 'Replace your recovery codes?').getByRole('button', { name: 'Make new codes' }).click();
    const reauth = dialog(page, 'Confirm it’s you');
    await expect(reauth).toBeVisible();
    await reauth.getByLabel('Passphrase').fill(PASSPHRASE);
    await reauth.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(dialog(page, 'Your new recovery codes')).toBeVisible();
    await dialog(page, 'Your new recovery codes').getByRole('button', { name: 'I saved them' }).click();

    // API keys
    await fake.reauth(true);
    await page.getByRole('button', { name: 'New key' }).click();
    const create = dialog(page, 'New API key');
    await create.getByLabel('Name').fill('CI helper');
    await create.getByRole('button', { name: 'Create key' }).click();
    await expect(reauth).toBeVisible();
    await reauth.getByLabel('Passphrase').fill(PASSPHRASE);
    await reauth.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(dialog(page, 'Copy your new key')).toBeVisible();
    await dialog(page, 'Copy your new key').getByRole('button', { name: 'Done' }).click();
    await expect(page.getByTestId('api-key-list')).toContainText('CI helper');
  });

  test('shows — before first token measurement and displays measured throughput', async ({ page, fake, settings }) => {
    await fake.tokS({ prefill: null, decode: null });
    await settings('/settings/models');
    const stats = page.getByTestId('model-stats');
    await expect(stats).toContainText('Reading prompts');
    await expect(stats.locator('dd').nth(0)).toHaveText('—');
    await expect(stats.locator('dd').nth(1)).toHaveText('—');

    await fake.tokS({ prefill: 907.63, decode: 57.21 });
    await page.reload();
    await expect(stats.locator('dd').nth(0)).toHaveText('908 tok/s');
    await expect(stats.locator('dd').nth(1)).toHaveText('57.2 tok/s');
  });

  test('runs Dream check from Settings → Dream and clears insights-only warning', async ({ page, fake, settings }) => {
    await fake.dream({
      mode: 'insights_only',
      mode_reason: 'The Dream eval pack is missing. Repair Dream with: ./install.sh dream',
    });
    await settings('/settings/dream');
    const banner = page.getByTestId('dream-mode');
    await expect(banner).toContainText('./install.sh dream');
    await banner.getByRole('button', { name: 'Run Dream check' }).click();
    const confirm = dialog(page, 'Run Dream check?');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Run check' }).click();
    await expect(banner).toBeHidden();
    expect((await requestsTo(fake, 'POST', '/dreams/doctor')).length).toBe(1);
  });
});
