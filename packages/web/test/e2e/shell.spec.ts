import { expect, test } from './fixtures';

test.describe('shell', () => {
  test('creates a memory from the quick menu', async ({ page, convo, mock }) => {
    await convo();
    await page.getByRole('button', { name: 'Quick actions' }).first().click();
    await page.getByRole('menuitem', { name: 'Create memory' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create memory' });
    await dialog.getByLabel('What should it remember?').fill('Priya is allergic to shellfish');
    await dialog.getByLabel('Tags').fill('priya, food #health');
    await dialog.getByRole('button', { name: 'Save memory' }).click();
    await expect(page.getByText('Memory saved')).toBeVisible();
    const req = (await mock.requests()).find((r) => r.path === '/api/memory/items');
    expect(req?.body).toEqual({ text: 'Priya is allergic to shellfish', tags: ['priya', 'food', 'health'] });
  });

  test('toggles remote access and turns the LEDs off', async ({ page, convo }) => {
    await convo();
    const quick = page.getByRole('button', { name: 'Quick actions' }).first();
    await quick.click();
    await page.getByRole('menuitem', { name: 'Toggle remote access' }).click();
    await expect(page.getByText('Remote access is on')).toBeVisible();
    await quick.click();
    await page.getByRole('menuitem', { name: 'LEDs off' }).click();
    await expect(page.getByText('LEDs are off')).toBeVisible();
  });

  test('opens a new side chat from the quick menu', async ({ page, convo }) => {
    await convo();
    await page.getByRole('button', { name: 'Quick actions' }).first().click();
    await page.getByRole('menuitem', { name: 'New side chat' }).click();
    await expect(page).toHaveURL(/\/convo\/10$/);
    await expect(page.getByTestId('thread-title')).toHaveText('Side chat');
  });

  test('Cmd+K opens search', async ({ page, convo }) => {
    await convo();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByRole('combobox', { name: 'Search' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('combobox', { name: 'Search' })).toBeHidden();
  });

  test('the installed app opens in Convo on a phone @mobile', async ({ page, mock, isMobile }) => {
    test.skip(!isMobile, 'phone layout only');
    await mock.signIn();
    await page.goto('/?source=pwa');
    await expect(page).toHaveURL(/\/convo/);
    await expect(page.getByTestId('convo')).toBeVisible();
  });

  test('unknown routes show a way back', async ({ page, mock }) => {
    await mock.signIn();
    await page.goto('/nowhere-at-all');
    await expect(page.getByRole('heading', { name: /not here|not found|nothing/i })).toBeVisible();
  });
});

test.describe('PWA', () => {
  test('serves an installable manifest and generated icons', async ({ page, request }) => {
    await page.goto('/login');
    const href = await page.locator('link[rel="manifest"]').getAttribute('href');
    expect(href).toBeTruthy();
    const manifest = await (await request.get(href!)).json();
    expect(manifest).toMatchObject({
      name: 'opentruffle',
      start_url: '/?source=pwa',
      display: 'standalone',
      scope: '/',
    });
    for (const icon of manifest.icons as { src: string; sizes: string }[]) {
      const res = await request.get(icon.src);
      expect(res.status(), icon.src).toBe(200);
      expect(res.headers()['content-type']).toBe('image/png');
      const body = await res.body();
      expect([...body.subarray(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG');
      expect(body.readUInt32BE(16)).toBe(Number(icon.sizes.split('x')[0]));
    }
    // iOS reads these from the page, not the manifest.
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/icons/apple-touch-icon.png');
    await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute('content', 'yes');
  });

  test.describe('with the service worker', () => {
    test.use({ serviceWorkers: 'allow' });

    test('registers the service worker and serves the app shell offline', async ({ page, context, mock }) => {
      await mock.signIn();
      await page.goto('/login');
      const scriptURL = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        return reg.active?.scriptURL ?? null;
      });
      expect(scriptURL).toMatch(/\/sw\.js$/);
      // Precached shell: navigation still renders with the network gone.
      await page.reload();
      await page.evaluate(() => navigator.serviceWorker.ready);
      await context.setOffline(true);
      await page.goto('/convo').catch(() => {});
      await expect(page.locator('#root')).not.toBeEmpty();
      await context.setOffline(false);
    });
  });
});
