import type { Locator } from '@playwright/test';
import { composer, expect, lastUser, send, test } from './fixtures';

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

  test('a utility written beside a glass surface paints: hover, focus halo and the approval edge', async ({
    page,
    convo,
  }) => {
    await convo();
    const css = (loc: Locator, prop: 'backgroundColor' | 'boxShadow') =>
      loc.evaluate((el, p) => getComputedStyle(el)[p], prop);
    // `hover:bg-glass-strong` on a glass button.
    const settings = page.getByRole('link', { name: 'Settings' });
    await page.mouse.move(2, 2);
    const resting = await css(settings, 'backgroundColor');
    await settings.hover();
    await expect.poll(() => css(settings, 'backgroundColor')).not.toBe(resting);
    // `focus-within:shadow-[…]` on the Ask capsule: the halo sits in front of the float.
    const capsule = composer(page).locator('xpath=..');
    await page.mouse.move(2, 2);
    const float = await css(capsule, 'boxShadow');
    await composer(page).focus();
    await expect.poll(() => css(capsule, 'boxShadow')).not.toBe(float);
    expect(await css(capsule, 'boxShadow')).toContain(float);
    // `shadow-[0_0_0_1px_var(--amber),…]` on an approval that waits for a decision.
    await send(page, 'Book a table for two tonight');
    const card = page.getByTestId('approval');
    await expect(card).toHaveAttribute('data-state', 'pending');
    const pending = await css(card, 'boxShadow');
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(card).toHaveAttribute('data-state', 'approved');
    await expect.poll(() => css(card, 'boxShadow')).not.toBe(pending);
  });

  test('Escape closes the quick menu and hands focus back to its button', async ({ page, convo }) => {
    await convo();
    const trigger = page.getByRole('button', { name: 'Quick actions' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Create memory' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'Create memory' })).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('search keeps Tab inside the dialog and gives focus back when it closes', async ({ page, convo }) => {
    await convo();
    const opener = page.getByRole('button', { name: 'Search conversations' });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Search conversations' });
    await expect(dialog.getByRole('combobox', { name: 'Search' })).toBeFocused();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test('reconnects the live stream when the app comes back after a long time hidden', async ({ page, convo, mock }) => {
    await convo();
    const opened = async () =>
      (await mock.requests()).filter((r) => r.method === 'GET' && r.path === '/api/events').length;
    const before = await opened();
    /** Hide the page, let `awayMs` pass on its clock, and show it again. */
    const away = (awayMs: number) =>
      page.evaluate((ms) => {
        let state = 'hidden';
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
        document.dispatchEvent(new Event('visibilitychange'));
        const now = Date.now;
        Date.now = () => now() + ms;
        state = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        Date.now = now;
      }, awayMs);
    // A glance at another app leaves the connection alone.
    await away(5_000);
    await page.waitForTimeout(400);
    expect(await opened()).toBe(before);
    // A phone left in a pocket: the socket may be dead without the browser saying so.
    await away(31_000);
    await expect.poll(opened).toBe(before + 1);
    await expect.poll(async () => (await mock.state()).sse).toBe(1);
  });

  test('says when the box is out of reach, above the bar and clear of the header @mobile', async ({ page, convo }) => {
    await convo();
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    const pill = page.getByTestId('connection-pill');
    await expect(pill).toHaveText('You are offline');
    const [p, title, field] = await Promise.all([
      pill.boundingBox(),
      page.getByTestId('thread-title').boundingBox(),
      composer(page).boundingBox(),
    ]);
    expect(p!.y).toBeGreaterThan(title!.y + title!.height);
    expect(p!.y + p!.height).toBeLessThanOrEqual(field!.y);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(pill).toBeHidden();
  });

  test('the install hint on an iPhone sits above the bar and stays dismissed @mobile', async ({
    page,
    convo,
    isMobile,
  }) => {
    test.skip(!isMobile, 'iOS Safari only');
    await convo();
    const hint = page.getByTestId('install-hint');
    await expect(hint).toContainText('Add to Home Screen');
    const [h, title, field] = await Promise.all([
      hint.boundingBox(),
      page.getByTestId('thread-title').boundingBox(),
      composer(page).boundingBox(),
    ]);
    // It used to cover the thread header.
    expect(h!.y).toBeGreaterThan(title!.y + title!.height);
    expect(h!.y + h!.height).toBeLessThanOrEqual(field!.y);
    const dismiss = hint.getByRole('button', { name: 'Dismiss' });
    const box = await dismiss.boundingBox();
    expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
    await dismiss.click();
    await expect(hint).toBeHidden();
    await page.reload();
    await expect(page.getByTestId('convo')).toBeVisible();
    await expect(page.getByTestId('install-hint')).toHaveCount(0);
  });

  test('on a phone the round buttons step aside while the composer is in use @mobile', async ({
    page,
    convo,
    isMobile,
  }) => {
    await convo();
    const nav = page.getByRole('navigation', { name: 'Main' });
    // Map and Settings. A hidden link has no role, so this also counts what a screen reader meets.
    const sides = nav.getByRole('link');
    const field = composer(page);
    const fieldWidth = async () => Math.round((await field.boundingBox())!.width);
    await expect(sides).toHaveCount(2);
    const idle = await fieldWidth();

    await field.focus();
    if (!isMobile) {
      // A wide bar has room for everything.
      await expect(sides).toHaveCount(2);
      expect(await fieldWidth()).toBe(idle);
      return;
    }
    await expect(sides).toHaveCount(0);
    // The text gains the two buttons and their gaps: 2 x (48 + 8).
    const wide = idle + 112;
    await expect.poll(fieldWidth).toBe(wide);
    // Gone from the tab order too, though still in the page.
    expect(
      await nav.locator('a').evaluateAll((links) =>
        links.map((a) => {
          (a as HTMLElement).focus();
          return document.activeElement === a;
        }),
      ),
    ).toEqual([false, false]);

    // With text in it, it keeps the row when the focus goes elsewhere.
    await field.fill('Hello from a phone');
    await field.blur();
    await expect(sides).toHaveCount(0);
    expect(await fieldWidth()).toBe(wide);

    // A finger down on Send: nothing moves under it, and the tap lands.
    const sendButton = page.getByTestId('send');
    // (Its centre: the button itself shrinks a little while pressed.)
    const centre = async () => {
      const b = (await sendButton.boundingBox())!;
      return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
    };
    const at = await centre();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await expect(nav).toHaveAttribute('data-hold', '');
    expect(await centre()).toEqual(at);
    await page.mouse.up();
    await expect(lastUser(page)).toContainText('Hello from a phone');

    // Empty and unfocused, the buttons are back where they were.
    await expect(sides).toHaveCount(2);
    await expect(nav).not.toHaveAttribute('data-hold');
    await expect.poll(fieldWidth, { timeout: 15_000 }).toBe(idle);

    // The Ask bar of the other screens does the same.
    await page.goto('/settings');
    const ask = page.locator('#ask-input');
    await expect(sides).toHaveCount(2);
    await ask.focus();
    await expect(sides).toHaveCount(0);
    await ask.blur();
    await expect(sides).toHaveCount(2);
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

    test('bypasses the service worker for SSE and streams replies after reload', async ({ page, context, convo }) => {
      await convo();
      await page.evaluate(() => navigator.serviceWorker.ready);
      const swApiRequests: string[] = [];
      context.on('request', (req) => {
        if (req.serviceWorker() && req.url().includes('/api/')) swApiRequests.push(req.url());
      });
      await page.reload();
      await expect(page.getByTestId('convo')).toBeVisible();
      await send(page, 'hello after reload');
      await expect(page.locator('[data-role="assistant"]').last()).toContainText(
        'Here is what I found about “hello after reload”',
      );
      expect(swApiRequests).toEqual([]);
    });
  });
});
