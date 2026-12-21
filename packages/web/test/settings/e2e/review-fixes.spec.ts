import type { Page } from '@playwright/test';
import { expect, PASSPHRASE, requestsTo, test } from './fixtures';

/**
 * A browser that already allows notifications. No service worker runs in these tests, so the
 * registration and its push subscription are stand-ins that behave like the real ones.
 */
async function allowNotifications(page: Page) {
  await page.addInitScript(() => {
    const held: { sub: unknown } = { sub: null };
    const sub = {
      toJSON: () => ({
        endpoint: 'https://push.example/sub/1',
        expirationTime: null,
        keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
      }),
      unsubscribe: async () => {
        held.sub = null;
        return true;
      },
    };
    const reg = {
      pushManager: {
        getSubscription: async () => held.sub,
        subscribe: async () => {
          held.sub = sub;
          return sub;
        },
      },
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve(reg),
        controller: null,
        getRegistration: async () => reg,
        register: async () => reg,
        addEventListener() {},
        removeEventListener() {},
      },
    });
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'granted' });
    Notification.requestPermission = async () => 'granted';
  });
}

test.describe('settings review fixes', () => {
  test('a wrong current passphrase keeps you signed in and says so next to the form', async ({
    page,
    fake,
    settings,
  }) => {
    await settings('/settings/account');
    await page.getByLabel('Current passphrase').fill('not the passphrase');
    await page.getByLabel('New passphrase', { exact: true }).fill('copper lantern quietly hums');
    await page.getByLabel('Repeat the new passphrase').fill('copper lantern quietly hums');
    await page.getByRole('button', { name: 'Change passphrase' }).click();

    await expect(page.getByText('The current passphrase is not right.')).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/account$/);
    // Still signed in: the session works and the passphrase did not change.
    expect((await page.request.get('/api/settings')).ok()).toBe(true);
    expect((await fake.state()).passphrase).toBe(PASSPHRASE);

    await page.getByLabel('Current passphrase').fill(PASSPHRASE);
    await page.getByRole('button', { name: 'Change passphrase' }).click();
    await expect.poll(async () => (await fake.state()).passphrase).toBe('copper lantern quietly hums');
  });

  test('the memory editor keeps what you typed when the list refreshes behind it', async ({ page, settings }) => {
    await settings('/settings/memory');
    await page.getByLabel('Search memories').fill('#family');
    await expect(page.getByRole('button', { name: 'Clear tag filter' })).toBeVisible();
    await page.getByRole('button', { name: 'New memory' }).click();
    const editor = page.getByRole('dialog', { name: 'New memory' });
    const text = editor.getByLabel('What should it remember?');
    await text.fill('Alix likes oolong tea.');

    // The reflector changes memory in the background: the list behind the dialog refetches.
    const refetched = page.waitForResponse(
      (r) => r.url().includes('/api/memory/items') && r.request().method() === 'GET',
    );
    const res = await page.request.post('/__mock/emit', {
      data: { type: 'memory.changed', payload: { entity: 'memory', op: 'create', id: null } },
    });
    expect(res.ok()).toBe(true);
    await refetched;
    // Let the refetched list render behind the dialog before checking the draft survived it.
    await page.waitForTimeout(300);
    await expect(text).toHaveValue('Alix likes oolong tea.');
  });

  test('Escape closes the tag suggestions, not the memory editor around them', async ({ page, settings }) => {
    await settings('/settings/memory');
    await page.getByRole('button', { name: 'New memory' }).click();
    const editor = page.getByRole('dialog', { name: 'New memory' });
    const text = editor.getByLabel('What should it remember?');
    // Let the dialog focus its first field before moving to Tags.
    await expect(text).toBeFocused();
    await text.fill('Alix likes oolong tea.');
    const tags = editor.getByRole('combobox', { name: 'Tags' });
    await tags.fill('fam');
    await expect(tags).toHaveAttribute('aria-expanded', 'true');
    await expect(tags).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(tags).toHaveAttribute('aria-expanded', 'false');
    // The dialog is still there with the draft; only now does Escape close it.
    await page.waitForTimeout(400);
    await expect(text).toHaveValue('Alix likes oolong tea.');
    await page.keyboard.press('Escape');
    await expect(editor).toBeHidden();
  });

  test('Escape closes only the dialog on top of a stack', async ({ page, settings }) => {
    await settings('/settings/apps');
    const slack = page.getByTestId('installed-app').filter({ hasText: 'Slack' });
    await slack.getByRole('button', { name: 'Update Slack' }).click();
    const update = page.getByRole('dialog', { name: 'Update Slack' });
    await update.getByLabel('New version from').fill('ghcr.io/example/slack:needs-setup');
    await update.getByRole('button', { name: 'Check' }).click();
    await update.getByRole('button', { name: 'Reinstall' }).click();
    const confirm = page.getByRole('dialog', { name: 'Reinstall Slack?' });
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    // The dialog underneath keeps what was typed into it; a second Escape is for it.
    await page.waitForTimeout(400);
    await expect(update.getByLabel('New version from')).toHaveValue('ghcr.io/example/slack:needs-setup');
    await page.keyboard.press('Escape');
    await expect(update).toBeHidden();
  });

  test('Escape closes a dialog when the focus has left it', async ({ page, settings }) => {
    await settings('/settings/memory');
    await page.getByRole('button', { name: 'New memory' }).click();
    const editor = page.getByRole('dialog', { name: 'New memory' });
    await expect(editor.getByLabel('What should it remember?')).toBeFocused();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Escape');
    await expect(editor).toBeHidden();
  });

  test('a sheet on a phone carries a Close button that stays in reach @mobile', async ({
    page,
    settings,
    isMobile,
  }) => {
    await settings('/settings/memory');
    await page.getByRole('button', { name: 'New memory' }).click();
    const sheet = page.getByRole('dialog', { name: 'New memory' });
    // The dialog opens on its first field either way, not on its own Close button.
    await expect(sheet.getByLabel('What should it remember?')).toBeFocused();
    const close = sheet.getByRole('button', { name: 'Close' });
    if (!isMobile) {
      // A centred dialog on a wide screen has the backdrop around it and its own buttons.
      await expect(close).toBeHidden();
      return;
    }
    await expect(close).toBeVisible();
    await sheet.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(close).toBeInViewport();
    await close.click();
    await expect(sheet).toBeHidden();
  });

  test('a small button answers a finger just past its edge, and looks the same @mobile', async ({ page, settings }) => {
    await settings('/settings/developers');
    const copy = page.getByRole('button', { name: /^Copy / }).first();
    await copy.scrollIntoViewIfNeeded();
    const found = await copy.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const block = (el.closest('.relative:has(pre)') as HTMLElement).getBoundingClientRect();
      const mine = (y: number) => {
        const at = document.elementFromPoint(r.left + r.width / 2, y);
        return !!at && (at === el || el.contains(at));
      };
      return {
        coarse: matchMedia('(pointer: coarse)').matches,
        height: r.height,
        // Where it sits in the corner of its code block.
        corner: [Math.round(r.top - block.top), Math.round(block.right - r.right)],
        near: mine(r.top - 5) && mine(r.bottom + 5),
        far: mine(r.top - 8) || mine(r.bottom + 8),
      };
    });
    expect(found.height).toBe(32);
    expect(found.corner).toEqual([8, 8]);
    // 44px to a finger, 32px to a mouse.
    expect(found.near).toBe(found.coarse);
    expect(found.far).toBe(false);
  });

  test('recovery codes stay whole: one column on a phone, two where they fit @mobile', async ({
    page,
    settings,
    isMobile,
  }) => {
    await settings('/settings/account');
    await page.getByRole('button', { name: 'Make new codes' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Make new codes' }).click();
    const list = page.getByTestId('recovery-code-list');
    await expect(list.locator('li')).toHaveCount(10);
    const found = await list.evaluate((ol) => {
      const rows = [...ol.querySelectorAll('li')];
      const line = Number.parseFloat(getComputedStyle(rows[0]!).lineHeight);
      const last = rows[9]!.querySelectorAll('span');
      return {
        // A code as long as the box makes them: four, four and four.
        shape: /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(last[1]!.textContent ?? ''),
        broken: rows.filter((li) => li.getBoundingClientRect().height > line * 1.5).length,
        columns: new Set(rows.map((li) => Math.round(li.getBoundingClientRect().left))).size,
        // "10." fits its column and does not run into the code.
        numberFits: last[0]!.scrollWidth <= last[0]!.clientWidth,
        spills: ol.scrollWidth > ol.clientWidth + 1,
      };
    });
    expect(found).toEqual({ shape: true, broken: 0, columns: isMobile ? 1 : 2, numberFits: true, spills: false });
  });

  test('the install hint on an iPhone leaves the end of a page its usual room @mobile', async ({
    page,
    settings,
    isMobile,
  }) => {
    test.skip(!isMobile, 'iOS Safari only');
    await settings('/settings/system');
    const hint = page.getByTestId('install-hint');
    await expect(hint).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Main' });
    const last = page.getByTestId('factory-reset');
    await expect(last).toBeVisible();
    /** With the page scrolled to its end: how far the last panel stops above `floor`. */
    const clearOf = async (floor: typeof hint) => {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const [a, b] = await Promise.all([last.boundingBox(), floor.boundingBox()]);
      return Math.round(b!.y - (a!.y + a!.height));
    };
    const withHint = await clearOf(hint);
    await hint.getByRole('button', { name: 'Dismiss' }).click();
    await expect(hint).toBeHidden();
    // As far above the hint as above the bar without it (it used to be the hint's height less).
    await expect.poll(() => clearOf(nav)).toBe(withHint);
    expect(withHint).toBeGreaterThan(40);
  });

  test('signing back in offers notifications again in one tap, and "on" means subscribed and not muted', async ({
    page,
    fake,
  }) => {
    const thisDevice = async () =>
      ((await fake.state()).devices as { id: string; has_push?: boolean; notify?: boolean }[]).find(
        (d) => d.id === 'dev_mock',
      );
    const signIn = async () => {
      await page.goto('/login');
      await page.getByLabel('Passphrase').fill(PASSPHRASE);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page).not.toHaveURL(/\/login/);
    };
    await allowNotifications(page);
    await signIn();
    // The box forgot this device's subscription when it was signed out: say so, with the way back.
    const offer = page.getByText('Notifications are off on this device');
    await expect(offer).toBeVisible();
    expect(await thisDevice()).toMatchObject({ has_push: false });
    await page.getByRole('button', { name: 'Turn on' }).click();
    await expect(page.getByText('Notifications are on for this device')).toBeVisible();
    expect(await thisDevice()).toMatchObject({ has_push: true, notify: true });

    // Settings shows the same state. Off, then on again, is on (the box keeps `notify` as it was).
    await page.goto('/settings/notifications');
    const panel = page.getByTestId('this-device-push');
    await expect(panel).toContainText('Notifications are on');
    await panel.getByRole('button', { name: 'Turn off' }).click();
    await expect(panel).toContainText('Notifications are off');
    expect(await thisDevice()).toMatchObject({ notify: false });
    await panel.getByRole('button', { name: 'Turn on' }).click();
    await expect(panel).toContainText('Notifications are on');
    expect(await thisDevice()).toMatchObject({ has_push: true, notify: true });

    // Turned off by hand, signed out and in again: Settings says off, and nothing asks.
    await panel.getByRole('button', { name: 'Turn off' }).click();
    await expect(panel).toContainText('Notifications are off');
    expect((await page.request.post('/api/auth/logout')).ok()).toBe(true);
    await signIn();
    await page.goto('/settings/notifications');
    await expect(panel).toContainText('Notifications are off');
    await expect(panel.getByRole('button', { name: 'Turn on' })).toBeEnabled();
    await expect(offer).toHaveCount(0);
  });

  test('a box without a system journal says so quietly, once, and the rest of the page is whole', async ({
    page,
    fake,
    settings,
  }) => {
    await fake.journal(false);
    await settings('/settings/system');
    const logs = page.getByTestId('logs');
    await expect(logs.getByTestId('logs-unavailable')).toBeVisible();
    // Not an error with a Retry that cannot help, and no spinner left turning.
    await expect(logs.getByRole('alert')).toHaveCount(0);
    await expect(logs.getByRole('status')).toHaveCount(0);
    await expect(page.getByTestId('factory-reset')).toBeVisible();
    // It used to be asked again every five seconds, three times over.
    await page.waitForTimeout(6000);
    expect(await requestsTo(fake, 'GET', '/system/logs')).toHaveLength(1);
    // Another service is asked about once too, and a box with a journal still follows its log.
    await logs.getByLabel('Service').selectOption('ot-gufo');
    await expect.poll(async () => (await requestsTo(fake, 'GET', '/system/logs')).length).toBe(2);
    await fake.journal(true);
    await logs.getByLabel('Service').selectOption('ot-browser');
    await expect(logs.getByTestId('log-lines')).toContainText('ot-browser[812]');
  });

  test('adding a feed does not start an install while the app list is unknown', async ({ page, fake, settings }) => {
    await page.route('**/api/apps', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 500, json: { error: { code: 'internal', message: 'The box is busy.' } } })
        : route.continue(),
    );
    await settings('/settings/schedules');
    const feeds = page.getByTestId('briefing-feeds');
    await feeds.getByLabel('Feed or website address').fill('news.example.com/rss');
    await feeds.getByRole('button', { name: 'Add feed' }).click();
    await expect(feeds.getByRole('alert').last()).toContainText('has not loaded yet');
    expect(await requestsTo(fake, 'POST', '/apps/install')).toHaveLength(0);
  });

  test('air-gap turns off remote access and the app catalog outside Privacy too', async ({ page, fake, settings }) => {
    await settings('/settings/privacy');
    await page.getByRole('switch', { name: 'Air-gap mode' }).click();
    await page
      .getByRole('dialog', { name: 'Take the box offline?' })
      .getByRole('button', { name: 'Go offline' })
      .click();
    await expect(page.getByTestId('airgap-verify')).toBeVisible();

    await page.goto('/settings/remote');
    await expect(page.getByRole('switch', { name: 'Remote access' })).toBeDisabled();
    await expect(page.getByTestId('remote').getByTestId('airgap-note')).toBeVisible();

    await page.goto('/settings/apps');
    const catalog = page.getByTestId('app-catalog');
    await expect(catalog.getByTestId('airgap-note')).toContainText('The app catalog is off');
    await expect(catalog.getByTestId('catalog-entry')).toHaveCount(0);
    expect(await requestsTo(fake, 'GET', /^\/apps\/catalog/)).toHaveLength(0);

    await page.getByRole('button', { name: 'Add MCP' }).click();
    const add = page.getByRole('dialog', { name: 'Add an MCP server or app' });
    await add.getByLabel('Where is it?').fill('https://mcp.example.com/mcp');
    await expect(add.getByText(/needs the internet, which air-gap blocks/)).toBeVisible();
    await expect(add.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
    await add.getByLabel('Where is it?').fill('/srv/apps/weather');
    await expect(add.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
  });

  test('frontier models and hosted search say where their API key goes', async ({ page, settings }) => {
    await settings('/settings/privacy');
    await page.getByRole('switch', { name: 'Allow frontier models' }).click();
    await expect(page.getByTestId('frontier-key')).toContainText('frontier.anthropic.api_key');
    await page.getByLabel('Web search').selectOption('brave');
    await expect(page.getByTestId('web-search-key')).toContainText('brave_api_key');
    await expect(page.getByTestId('web-search-key')).toContainText('fall back to SearXNG');
  });

  test('notification channel and Home Assistant credentials go to the vault', async ({ page, fake, settings }) => {
    await settings('/settings/notifications');
    const telegram = page.getByTestId('secret-telegram-bot-token');
    await expect(telegram).toHaveAttribute('data-set', 'false');
    await telegram.getByLabel('Telegram bot token').fill('123456:ABC-secret');
    await telegram.getByRole('button', { name: 'Save' }).click();
    await expect(telegram).toHaveAttribute('data-set', 'true');
    await expect(telegram.getByText('Stored in the vault')).toBeVisible();
    // The value never comes back to the page.
    await expect(telegram.getByLabel('Telegram bot token')).toHaveValue('');
    const user = page.getByTestId('secret-ntfy-username');
    await user.getByLabel('ntfy user name').fill('dana');
    await user.getByRole('button', { name: 'Save' }).click();
    await expect(user).toHaveAttribute('data-set', 'true');
    // Removing a stored credential asks first and says what stops working.
    await user.getByRole('button', { name: 'Remove' }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove ntfy user name?' });
    await expect(confirm).toContainText('ntfy can no longer use it');
    await expect(user).toHaveAttribute('data-set', 'true');
    expect(await requestsTo(fake, 'DELETE', '/secrets/notify.ntfy.username')).toHaveLength(0);
    await confirm.getByRole('button', { name: 'Remove' }).click();
    await expect(user).toHaveAttribute('data-set', 'false');
    const puts = await requestsTo(fake, 'PUT', /^\/secrets\//);
    expect(puts.map((r) => r.path)).toEqual([
      '/api/secrets/notify.telegram.bot_token',
      '/api/secrets/notify.ntfy.username',
    ]);
    expect(await requestsTo(fake, 'DELETE', '/secrets/notify.ntfy.username')).toHaveLength(1);

    await settings('/settings/ambient');
    await page.getByRole('radio', { name: 'Home Assistant' }).click();
    const url = page.getByTestId('secret-ha-url');
    await url.getByLabel('Home Assistant address').fill('http://homeassistant.local:8123');
    await url.getByRole('button', { name: 'Save' }).click();
    await expect(url).toHaveAttribute('data-set', 'true');
    await expect(page.getByTestId('secret-ha-token')).toHaveAttribute('data-set', 'false');
  });
});
