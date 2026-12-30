import { dialog, expect, PASSPHRASE, test } from './fixtures';

const origin = `http://localhost:${process.env.E2E_SETTINGS_PORT ?? 7392}`;

test('offers a localhost link for passkey setup on loopback IPs', async ({ page, settings }) => {
  await settings('/settings/account');
  await expect(page.getByRole('link', { name: 'Open on localhost' })).toHaveAttribute(
    'href',
    `${origin}/settings/account`,
  );
});

for (const stage of ['options', 'verify', 'gesture']) {
  test(`adds a passkey after reauthentication (${stage})`, async ({ page, fake }) => {
    await page.request.post(`${origin}/api/auth/login`, { data: { passphrase: PASSPHRASE } });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
      },
    });
    if (stage === 'gesture') {
      // Model a browser requiring a fresh tap after login. The retry uses the real browser API.
      await page.addInitScript(() => {
        const create = navigator.credentials.create.bind(navigator.credentials);
        navigator.credentials.create = async () => {
          navigator.credentials.create = create;
          throw new DOMException('Gesture expired', 'NotAllowedError');
        };
      });
    }
    await page.route(
      `**/api/auth/passkey/register/${stage === 'verify' ? 'verify' : 'options'}`,
      (route) => route.fulfill({ status: 403, json: { error: { code: 'reauth_required', message: 'sign in again' } } }),
      { times: 1 },
    );
    await page.goto(`${origin}/settings/account`);
    await page.getByLabel('Passkey name').fill('Test phone');
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    const reauth = dialog(page, 'Confirm it’s you');
    const confirm = reauth.getByRole('button', { name: 'Confirm', exact: true });
    if (stage === 'options') {
      await reauth.getByLabel('Passphrase').fill('wrong passphrase');
      await confirm.click();
      await expect(reauth.getByText('That passphrase is not right.')).toBeVisible();
    }
    await reauth.getByLabel('Passphrase').fill(PASSPHRASE);
    await confirm.click();
    if (stage === 'gesture') await page.getByRole('button', { name: 'Continue with passkey' }).click();
    await expect(page.getByTestId('passkey-list')).toContainText('Test phone');
    expect((await fake.state()).passkeys).toContainEqual(expect.objectContaining({ label: 'Test phone' }));
    expect((await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials).toHaveLength(1);
  });
}

test('displays — until throughput has been measured', async ({ page, settings }) => {
  let tok_s: { prefill: number | null; decode: number | null } = { prefill: null, decode: null };
  await page.route('**/api/system/status', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), tok_s } });
  });
  await settings('/settings/models');
  const metrics = page.getByTestId('model-stats').locator('dd');
  await expect(metrics).toHaveText(['—', '—']);
  tok_s = { prefill: 907.63, decode: 57.21 };
  await page.reload();
  await expect(metrics).toHaveText(['908 tok/s', '57.2 tok/s']);
});

test('checks Dream only after confirmation and refreshes the status', async ({ page, settings }) => {
  await page.route('**/api/dreams', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.status, { mode: 'insights_only', mode_reason: 'Run ./install.sh dream' });
    await route.fulfill({ response, json });
  });
  await page.route('**/api/dreams/doctor', async (route) => {
    await page.unroute('**/api/dreams');
    await route.fulfill({
      json: {
        ok: true,
        mode: 'weights',
        reason: null,
        previous_mode: 'insights_only',
        report: { ok: true, served: true, checks: [] },
        serve_check: { ok: true, detail: 'ok' },
      },
    });
  });
  await settings('/settings/dream');
  const banner = page.getByTestId('dream-mode');
  await expect(banner).toContainText('./install.sh dream');
  await banner.getByRole('button', { name: 'Run Dream check' }).click();
  await dialog(page, 'Run Dream check?').getByRole('button', { name: 'Run check' }).click();
  await expect(banner).toBeHidden();
});
