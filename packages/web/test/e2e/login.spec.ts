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

  test('fresh recovery codes stay whole on a narrow phone', async ({ page, mock }) => {
    void mock;
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/login');
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill(RECOVERY_CODE);
    await page.getByLabel('New passphrase', { exact: true }).fill('lantern orchard pebble');
    await page.getByLabel('Repeat the new passphrase').fill('lantern orchard pebble');
    await page.getByRole('button', { name: 'Reset passphrase' }).click();

    const rows = page.getByTestId('recovery-codes').locator('ol > li');
    await expect(rows).toHaveCount(10);
    await expect(rows.first()).toHaveText(/^NW01-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    const heights = await rows.evaluateAll((all) =>
      all.map((li) => li.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(li).lineHeight)),
    );
    // Every code on one line. Two side by side do not fit here, so the list is one column.
    expect(heights.filter((h) => h > 1.5)).toEqual([]);
    expect(
      new Set(await rows.evaluateAll((all) => all.map((li) => Math.round(li.getBoundingClientRect().left)))).size,
    ).toBe(1);
    // With room, it is two columns.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect
      .poll(
        async () =>
          new Set(await rows.evaluateAll((all) => all.map((li) => Math.round(li.getBoundingClientRect().left)))).size,
      )
      .toBe(2);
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

  test('a recovery problem is shown on the field it is about', async ({ page, mock }) => {
    void mock;
    await page.goto('/login');
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    const code = page.getByLabel('Recovery code');
    const next = page.getByLabel('New passphrase', { exact: true });
    const again = page.getByLabel('Repeat the new passphrase');
    const submit = page.getByRole('button', { name: 'Reset passphrase' });

    await code.fill(RECOVERY_CODE);
    await next.fill('too short');
    await again.fill('too short');
    await submit.click();
    await expect(next).toHaveAccessibleDescription('Use at least 10 characters for the new passphrase.');
    await expect(next).toHaveAttribute('aria-invalid', 'true');
    await expect(again).not.toHaveAttribute('aria-invalid', 'true');

    await next.fill('lantern orchard pebble');
    await again.fill('lantern orchard pebbles');
    await submit.click();
    await expect(again).toHaveAccessibleDescription('The two passphrases do not match.');
    await expect(next).not.toHaveAttribute('aria-invalid', 'true');

    await code.fill('NOPE-NOPE-NOPE');
    await again.fill('lantern orchard pebble');
    await submit.click();
    await expect(code).toHaveAccessibleDescription('That recovery code is not valid or was already used.');
    await expect(again).not.toHaveAttribute('aria-invalid', 'true');
  });

  test('an expired session sends the person back to login', async ({ page, mock, convo }) => {
    await convo();
    await page.getByRole('button', { name: 'Conversations' }).first().click();
    // Expire on the action itself. A background request could otherwise redirect
    // to login before Playwright gets to click the button.
    await page.route('**/api/threads', async (route) => {
      if (route.request().method() === 'POST') await mock.expireSessions();
      await route.continue();
    });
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
