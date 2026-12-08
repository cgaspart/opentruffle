import { expect, PASSPHRASE, RECOVERY_CODE, test } from './fixtures';

test.describe('login', () => {
  test('redirects to login, rejects a wrong passphrase, then signs in @mobile', async ({ page, mock }) => {
    void mock;
    await page.goto('/convo/1');
    await expect(page).toHaveURL(/\/login\?redirect=/);
    await expect(page.getByRole('heading', { name: 'Welcome back.' })).toBeVisible();

    await page.getByLabel('Passphrase').fill('not it');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('That passphrase is not right')).toBeVisible();

    await page.getByLabel('Passphrase').fill(PASSPHRASE);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    // Back to where the person was going.
    await expect(page).toHaveURL(/\/convo\/1$/);
    await expect(page.getByTestId('thread-title')).toHaveText('Lisbon weekend');
  });

  test('recovers with a code and shows fresh recovery codes', async ({ page, mock }) => {
    void mock;
    await page.goto('/login');
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill(RECOVERY_CODE);
    await page.getByLabel('New passphrase', { exact: true }).fill('lantern orchard pebble');
    await page.getByLabel('Repeat the new passphrase').fill('lantern orchard pebble');
    await page.getByRole('button', { name: 'Reset passphrase' }).click();

    const codes = page.getByTestId('recovery-codes');
    await expect(codes).toBeVisible();
    await expect(codes.getByText(/^NW01-/)).toBeVisible();
    await codes.getByRole('checkbox').check();
    await codes.getByRole('button', { name: 'Continue' }).click();
    // No redirect target: the person lands on Home, which owns `/`.
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId('home')).toBeVisible();
  });

  test('a recovery code needs matching passphrases', async ({ page, mock }) => {
    void mock;
    await page.goto('/login');
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill(RECOVERY_CODE);
    await page.getByLabel('New passphrase', { exact: true }).fill('lantern orchard pebble');
    await page.getByLabel('Repeat the new passphrase').fill('lantern orchard pebbles');
    await page.getByRole('button', { name: 'Reset passphrase' }).click();
    await expect(page.getByText('The two passphrases do not match.')).toBeVisible();
  });

  test('an expired session sends the person back to login', async ({ page, mock, convo }) => {
    await convo();
    await mock.expireSessions();
    await page.getByRole('button', { name: 'Conversations' }).first().click();
    await page.getByRole('button', { name: 'New side chat' }).click();
    await expect(page).toHaveURL(/\/login/);
  });

  test('a box that is not set up points to onboarding', async ({ page, mock }) => {
    await mock.reset({ setupComplete: false });
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'This box is new.' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Set up this box' })).toHaveAttribute('href', '/onboarding');
  });
});
