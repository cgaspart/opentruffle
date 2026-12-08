import { dialog, expect, test } from './fixtures';

/**
 * Times the box keeps (the dream window, schedules) are in the box's zone (Settings.timezone,
 * Europe/Lisbon here). A device in another zone, such as a phone travelling in Manila (8 hours
 * ahead), must still show them in the box's zone, or the page contradicts itself: "At 08:00" next
 * to "Next: 4:00 PM".
 */
test.describe('away from the box’s time zone', () => {
  test.use({ timezoneId: 'Asia/Manila' });

  /** "3:30 PM" for an instant, in the box's zone. */
  const boxClock = (ts: number) =>
    new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Europe/Lisbon' }).format(ts);
  const asPattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s/g, '\\s');

  test('Dreaming shows the next night at the window’s start @mobile', async ({ page, settings }) => {
    await settings('/settings/dream');
    await expect(page.getByTestId('dream-next-night')).toHaveText(/^Next night: (Today|Tomorrow) 1:00\sAM$/);
  });

  test('Schedules show next and last runs in the box’s time @mobile', async ({ page, settings }) => {
    await settings('/settings/schedules');
    const res = await page.request.get('/api/schedules');
    expect(res.ok()).toBe(true);
    const { schedules } = (await res.json()) as {
      schedules: { id: string; next_run_at: number | null; last_run_at: number | null }[];
    };
    const inbox = schedules.find((s) => s.id === 'sch_inbox')!;
    const row = page.locator('[data-schedule-id="sch_inbox"]').getByTestId('schedule-next');
    await expect(row).toHaveText(
      new RegExp(
        `^Next: (Today|Tomorrow) ${asPattern(boxClock(inbox.next_run_at!))} · Last: (Today|Yesterday) ${asPattern(boxClock(inbox.last_run_at!))} `,
      ),
    );
  });
});

test.describe('data from removed apps', () => {
  test('names removed apps instead of showing their ids, and does not say "No apps yet"', async ({
    page,
    settings,
  }) => {
    // A box whose apps were all removed, one of them unknown to the box by name.
    await page.route('**/api/apps', (route) =>
      route.request().method() === 'GET' ? route.fulfill({ json: { apps: [] } }) : route.fallback(),
    );
    await page.route('**/api/apps/data', (route) =>
      route.fulfill({
        json: {
          sources: [
            {
              app_id: 'gcal',
              app_name: null,
              connection_id: null,
              label: null,
              items: 58,
              first_at: Date.now() - 86_400_000,
              last_at: Date.now() - 3_600_000,
              status: 'removed',
            },
            {
              app_id: 'dev.opentruffle.slack',
              app_name: null,
              connection_id: null,
              label: null,
              items: 124,
              first_at: Date.now() - 86_400_000,
              last_at: Date.now() - 3_600_000,
              status: 'removed',
            },
          ],
        },
      }),
    );
    await settings('/settings/apps');
    const installed = page.getByTestId('installed-apps');
    await expect(installed.getByText('No apps installed')).toBeVisible();
    await expect(installed.getByText('No apps yet')).toHaveCount(0);
    const leftover = page.getByTestId('leftover-data');
    await expect(leftover.getByTestId('leftover-source')).toHaveCount(2);
    await expect(leftover).toContainText('Google Calendar (uninstalled)');
    await expect(leftover).toContainText('Slack (uninstalled)');
    await expect(leftover).not.toContainText('gcal');
    await expect(leftover).not.toContainText('dev.opentruffle');
    await leftover.getByRole('button', { name: 'Delete data from Google Calendar (uninstalled)' }).click();
    await expect(dialog(page, 'Delete what Google Calendar (uninstalled) brought in?')).toBeVisible();
  });
});
