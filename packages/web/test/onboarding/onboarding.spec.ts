import type { Page } from '@playwright/test';
import { expect, requestsTo, test } from '../settings/e2e/fixtures';

/** First-run setup on a brand-new box (§5.3), driven against the Settings fake backend. */

const NEW_PASSPHRASE = 'copper lantern quietly hums';

const step = (page: Page, name: string) => page.getByTestId(`onboarding-${name}`);

async function createAccount(page: Page) {
  await page.goto('/onboarding');
  await expect(step(page, 'welcome')).toBeVisible();
  await page.getByRole('button', { name: 'Get started' }).click();

  await expect(step(page, 'passphrase')).toBeVisible();
  await page.getByLabel('Passphrase', { exact: true }).fill(NEW_PASSPHRASE);
  await page.getByLabel('Repeat it').fill(NEW_PASSPHRASE);
  await page.getByRole('button', { name: 'Create passphrase' }).click();
}

/** Read the code the recovery step asks for from the list it showed, then confirm it. */
async function confirmRecovery(page: Page) {
  await expect(step(page, 'recovery')).toBeVisible();
  const list = page.getByTestId('recovery-code-list');
  await expect(list.locator('li')).toHaveCount(10);
  const codes = (await list.locator('li > span:last-child').allTextContents()).map((c) => c.trim());
  await page.getByRole('button', { name: 'I saved them' }).click();

  const field = page.getByLabel(/^Code \d+$/);
  await expect(field).toBeVisible();
  const n = Number(/(\d+)/.exec((await field.getAttribute('aria-label')) ?? (await labelOf(page, field)))?.[1]);
  const code = codes[n - 1];
  expect(code, `code ${n}`).toBeTruthy();

  // A wrong code is refused.
  await field.fill('ZZZZ-ZZZZ-ZZZZ');
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('That does not match. Look at the list again.')).toBeVisible();

  await field.fill(code!.toLowerCase());
  await page.getByRole('button', { name: 'Confirm' }).click();
}

async function labelOf(page: Page, field: ReturnType<Page['getByLabel']>): Promise<string> {
  const id = await field.getAttribute('id');
  return (await page.locator(`label[for="${id}"]`).textContent()) ?? '';
}

test.describe('onboarding', () => {
  test.beforeEach(async ({ fake }) => {
    await fake.reset({ fresh: true });
  });

  test('sets up a new box end to end and says hello in Main', async ({ page, fake }) => {
    test.setTimeout(90_000);
    // Signed-out visitors to a new box can reach setup from the login screen too.
    await page.goto('/login');
    await page.getByRole('link', { name: 'Set up this box' }).click();
    await expect(page).toHaveURL(/\/onboarding$/);

    await createAccount(page);
    await expect(step(page, 'passkey')).toBeVisible();
    let state = await fake.state();
    expect(state.setupComplete).toBe(true);
    expect(state.passphrase).toBe(NEW_PASSPHRASE);
    expect(state.settings.timezone).toBe('Europe/Lisbon');
    // Account creation is final: no way back to the passphrase.
    await expect(step(page, 'passkey').getByRole('button', { name: 'Back' })).toHaveCount(0);
    await step(page, 'passkey')
      .getByRole('button', { name: /Skip for now|Continue/ })
      .click();

    await confirmRecovery(page);

    // You.
    await expect(step(page, 'you')).toBeVisible();
    await page.getByLabel('Your name').fill('Ana');
    await page.getByLabel('Your assistant’s name').fill('Fern');
    await page.getByRole('button', { name: 'Continue' }).click();

    // Apps: connect Notion through its form; the box asks for a token.
    await expect(step(page, 'apps')).toBeVisible();
    const apps = page.getByTestId('onboarding-app-list');
    await expect(apps.locator('li').first()).toContainText('Gmail');
    await expect(step(page, 'apps').getByRole('button', { name: 'Skip for now' })).toBeVisible();
    await page.getByRole('button', { name: 'Connect Notion' }).click();
    const install = page.getByTestId('install-flow');
    await expect(install.getByLabel('Integration token')).toBeVisible();
    await install.getByLabel('Integration token').fill('secret_abc123');
    await install.getByRole('button', { name: 'Continue' }).click();
    await expect(install.getByText('Notion is connected.').first()).toBeVisible();
    await install.getByRole('button', { name: 'Done' }).click();
    await expect(apps.locator('li', { hasText: 'Notion' })).toContainText('Connected');
    const answers = await requestsTo(fake, 'POST', /^\/apps\/install\/[^/]+\/step$/);
    expect(answers.map((r) => r.body)).toEqual([{ answers: { token: 'secret_abc123' } }]);
    await step(page, 'apps').getByRole('button', { name: 'Continue' }).click();

    // Remote: turn on, sign in to Tailscale, and get the address as a QR code.
    await expect(step(page, 'remote')).toBeVisible();
    await page.getByRole('button', { name: 'Turn on remote access' }).click();
    await expect(page.getByTestId('remote-login')).toBeVisible();
    await expect(step(page, 'remote').getByRole('button', { name: 'Finish later' })).toBeVisible();
    await fake.remoteLogin();
    const ready = page.getByTestId('remote-ready');
    await expect(ready).toBeVisible({ timeout: 15_000 });
    await expect(ready.getByTestId('qr-code')).toHaveAttribute('data-qr-value', 'https://box.tail1234.ts.net');
    await step(page, 'remote').getByRole('button', { name: 'Continue' }).click();

    // Home Screen: desktop Chromium gets instructions (no install prompt in tests).
    await expect(step(page, 'install')).toBeVisible();
    await expect(page.getByTestId('install-other').or(page.getByRole('button', { name: 'Install app' }))).toBeVisible();
    await step(page, 'install')
      .getByRole('button', { name: /Continue|Skip for now|Done/ })
      .first()
      .click();

    // Notifications: skip push, but opt in to update notes.
    await expect(step(page, 'notifications')).toBeVisible();
    await page.getByRole('switch', { name: 'Tell me about updates' }).click();
    await expect(page.getByRole('switch', { name: 'Tell me about updates' })).toHaveAttribute('aria-checked', 'true');
    await step(page, 'notifications')
      .getByRole('button', { name: /Skip for now|Continue/ })
      .click();

    // Dream window: too short a window is refused, then a valid one saves.
    await expect(step(page, 'dream')).toBeVisible();
    await page.getByLabel('Dream window start').fill('01:00');
    await page.getByLabel('Dream window end').fill('02:00');
    await expect(step(page, 'dream').getByRole('button', { name: 'Continue' })).toBeDisabled();
    await page.getByLabel('Dream window end').fill('06:30');
    await page.getByRole('radio', { name: 'Deep' }).click();
    await step(page, 'dream').getByRole('button', { name: 'Continue' }).click();

    // Meet.
    await expect(step(page, 'meet')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'All set, Ana.' })).toBeVisible();
    await page.getByRole('button', { name: 'Say hello to Fern' }).click();
    await expect(page).toHaveURL(/\/convo/);

    state = await fake.state();
    expect(state.settings.onboarding_complete).toBe(true);
    expect(state.settings.user_name).toBe('Ana');
    expect(state.settings.assistant_name).toBe('Fern');
    expect(state.settings.update_check).toBe(true);
    expect(state.apps.map((a) => a.id)).toContain('so.notion');
    expect(state.remote).toMatchObject({ on: true, tailscale: 'running' });
    const dream = await requestsTo(fake, 'PUT', '/dreams/settings');
    expect(dream.at(-1)?.body).toMatchObject({ enabled: true, window: ['01:00', '06:30'], duration: 'deep' });
    const intro = await requestsTo(fake, 'POST', '/threads/0/messages');
    expect(intro).toHaveLength(1);
    expect((intro[0]!.body as { text: string }).text).toMatch(/^Hi Fern, I'm Ana\./);

    // Setup is done: /onboarding now leaves.
    await page.goto('/onboarding');
    await expect(page).not.toHaveURL(/\/onboarding/);
  });

  test('resumes where it left off after a reload', async ({ page }) => {
    await createAccount(page);
    await step(page, 'passkey')
      .getByRole('button', { name: /Skip for now|Continue/ })
      .click();
    await confirmRecovery(page);
    await expect(step(page, 'you')).toBeVisible();
    await page.getByLabel('Your name').fill('Ana');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(step(page, 'apps')).toBeVisible();

    await page.reload();
    await expect(step(page, 'apps')).toBeVisible();
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(step(page, 'you')).toBeVisible();
    await expect(page.getByLabel('Your name')).toHaveValue('Ana');
  });

  test('never replaces the recovery codes behind your back', async ({ page, fake }) => {
    await createAccount(page);
    await step(page, 'passkey')
      .getByRole('button', { name: /Skip for now|Continue/ })
      .click();
    await confirmRecovery(page);
    await expect(step(page, 'you')).toBeVisible();
    const original = (await fake.state()).recoveryCodes;

    // After a reload the codes from setup are gone from the page; Back must not issue new ones.
    await page.reload();
    await expect(step(page, 'you')).toBeVisible();
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(step(page, 'recovery')).toBeVisible();
    await expect(page.getByTestId('recovery-code-list')).toHaveCount(0);
    expect(await requestsTo(fake, 'POST', '/auth/recovery-codes')).toHaveLength(0);
    expect((await fake.state()).recoveryCodes).toEqual(original);
    await page.getByRole('button', { name: 'I have them' }).click();
    await expect(step(page, 'you')).toBeVisible();

    // A new set only on request, after a warning, and the same set when coming back to it.
    await page.getByRole('button', { name: 'Back' }).click();
    await page.getByRole('button', { name: 'Make a new set' }).click();
    const ask = page.getByRole('dialog', { name: 'Make new recovery codes?' });
    await expect(ask).toContainText('stop working');
    await ask.getByRole('button', { name: 'Make new codes' }).click();
    await confirmRecovery(page);
    await expect(step(page, 'you')).toBeVisible();
    expect(await requestsTo(fake, 'POST', '/auth/recovery-codes')).toHaveLength(1);
    const fresh = (await fake.state()).recoveryCodes;
    expect(fresh).not.toEqual(original);
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('recovery-code-list').locator('li')).toHaveCount(10);
    const shown = (await page.getByTestId('recovery-code-list').locator('li > span:last-child').allTextContents()).map(
      (c) => c.trim(),
    );
    expect(shown).toEqual(fresh);
    expect(await requestsTo(fake, 'POST', '/auth/recovery-codes')).toHaveLength(1);
  });

  test('another browser picks up from what the box knows', async ({ page }) => {
    await createAccount(page);
    await step(page, 'passkey')
      .getByRole('button', { name: /Skip for now|Continue/ })
      .click();
    await confirmRecovery(page);
    await page.getByLabel('Your name').fill('Ana');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(step(page, 'apps')).toBeVisible();

    // Same session, nothing remembered in this browser (like the iOS Home Screen app).
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(step(page, 'apps')).toBeVisible();
  });

  test('checks the passphrase before creating the account @mobile', async ({ page, fake }) => {
    await page.goto('/onboarding');
    await page.getByRole('button', { name: 'Get started' }).click();
    await page.getByLabel('Passphrase', { exact: true }).fill('short');
    await page.getByLabel('Repeat it').fill('short');
    await page.getByRole('button', { name: 'Create passphrase' }).click();
    await expect(page.getByText(/at least 10 characters/)).toBeVisible();
    // The length rule is about the first field, so that is the one marked.
    await expect(page.getByLabel('Passphrase', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Repeat it')).not.toHaveAttribute('aria-invalid', 'true');
    await page.getByLabel('Passphrase', { exact: true }).fill(NEW_PASSPHRASE);
    await page.getByLabel('Repeat it').fill(`${NEW_PASSPHRASE}!`);
    await page.getByRole('button', { name: 'Create passphrase' }).click();
    await expect(page.getByText(/do not match/)).toBeVisible();
    await expect(page.getByLabel('Repeat it')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Passphrase', { exact: true })).not.toHaveAttribute('aria-invalid', 'true');
    expect(await requestsTo(fake, 'POST', '/auth/setup')).toHaveLength(0);
    expect((await fake.state()).setupComplete).toBe(false);
  });

  test('a box that is already set up sends signed-out visitors to log in', async ({ page, fake }) => {
    await fake.reset();
    await page.goto('/onboarding');
    await expect(page).toHaveURL(/\/login\?redirect=%2Fonboarding|\/login\?redirect=\/onboarding/);
  });
});
