import { expect, test } from './fixtures.ts';

/**
 * The installed PWA without a network (§5.4): the service worker the real server serves
 * precaches the shell, so a navigation with the network gone still opens the app, says it is
 * offline, and recovers when the network returns.
 */

test('the app shell opens offline and reconnects when the network returns @mobile', async ({
  page,
  context,
  stack,
}) => {
  await stack.signIn();
  await page.goto('/convo');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  const scriptURL = await page.evaluate(async () => (await navigator.serviceWorker.ready).active?.scriptURL ?? null);
  expect(scriptURL).toMatch(/\/sw\.js$/);
  // clientsClaim(): the page comes under the worker's control without another navigation.
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

  await context.setOffline(true);
  // A client-side route the network never served: the precached shell answers the navigation.
  await page.goto('/map');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(page.getByTestId('connection-pill')).toContainText('You are offline');
  // The API is never cached: nothing pretends to be live.
  expect(
    await page.evaluate(() =>
      fetch('/api/auth/status').then(
        (r) => r.status,
        () => 'failed',
      ),
    ),
  ).toBe('failed');

  await context.setOffline(false);
  await expect(page.getByTestId('connection-pill')).toHaveCount(0, { timeout: 30_000 });
  const status = await page.evaluate(() => fetch('/api/auth/status').then((r) => r.json()));
  expect(status).toMatchObject({ authenticated: true });
});
