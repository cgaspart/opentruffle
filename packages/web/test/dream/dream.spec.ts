import type { Page } from '@playwright/test';
import { expect, type MockControl, test } from '../e2e/fixtures';

/** Dream tab (§5.3): gallery, detail, lesson reject, roll back / reset, status and progress. */

async function scenario(page: Page, s: Record<string, unknown>) {
  const res = await page.request.post('/__mock/dream', { data: s });
  expect(res.ok()).toBe(true);
}

async function finishNight(page: Page, status: string, summary?: string) {
  const res = await page.request.post('/__mock/dream/finish', { data: { status, summary } });
  expect(res.ok()).toBe(true);
}

async function openDream(page: Page, mock: MockControl, path = '/dream') {
  await mock.signIn();
  await page.goto(path);
  await expect(page.getByTestId('dream-view')).toBeVisible();
  await expect(page.getByTestId('orb-gallery')).toBeVisible();
  await expect.poll(async () => (await mock.state()).sse).toBeGreaterThan(0);
}

const requested = async (mock: MockControl, method: string, path: string) =>
  (await mock.requests()).some((r) => r.method === method && r.path === path);

test.describe('Dream', () => {
  test('keeps the latest night in reach when folding and rotating, with tappable history controls @mobile', async ({
    page,
    mock,
  }) => {
    await page.setViewportSize({ width: 382, height: 812 });
    await openDream(page, mock);
    const newest = page.getByTestId('dream-orb-dr5');
    const older = page.getByRole('button', { name: 'Older nights' });
    const newer = page.getByRole('button', { name: 'Newer nights' });
    for (const viewport of [
      { width: 382, height: 812 },
      { width: 626, height: 890 },
      { width: 669, height: 867 },
      { width: 951, height: 585 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(newest).toBeInViewport({ ratio: 0.99 });
      await expect(newer).toBeDisabled();
      await expect(older).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    }

    const status = (await page.getByTestId('dream-now').boundingBox())!;
    const history = (await page.getByTestId('orb-gallery').boundingBox())!;
    const bar = (await page.getByRole('navigation', { name: 'Main' }).boundingBox())!;
    expect(status.x + status.width).toBeLessThanOrEqual(history.x);
    expect(Math.max(status.y + status.height, history.y + history.height)).toBeLessThanOrEqual(bar.y);
    await older.click();
    await expect(page.getByRole('button', { name: 'Base model' })).toBeInViewport({ ratio: 0.99 });
    await expect(older).toBeDisabled();
    await newer.click();
    await expect(newest).toBeInViewport({ ratio: 0.99 });

    // The latest summary belongs to the last night with a summary, not the skipped night.
    await page.getByRole('link', { name: /View details for the latest dream/ }).click();
    await expect(page).toHaveURL(/dream=dr4/);
    await expect(page.getByRole('dialog').getByTestId('dream-status')).toHaveText('Kept');
  });

  test('shows every night from the grey base orb to the newest', async ({ page, mock }) => {
    await openDream(page, mock);
    await expect(page.getByRole('heading', { name: 'Dream', exact: true })).toBeVisible();
    const gallery = page.getByTestId('orb-gallery');
    await expect(gallery.getByTestId('orb')).toHaveCount(6);
    await expect(gallery.getByRole('button').first()).toHaveAccessibleName('Base model');
    await expect(gallery.getByRole('button', { name: /, active$/ })).toHaveCount(1);
    await expect(page.getByTestId('dream-orb-dr4')).toHaveAttribute('aria-current', 'true');
    await expect(gallery.getByRole('button', { name: /not kept$/ })).toHaveCount(1);
    await expect(page.getByTestId('latest-summary')).toHaveText(/write to Priya the way you do/);
    await expect(page.getByTestId('pending-count')).toHaveText('3 lessons gathered for the next dream.');
    // The mock box runs in Lisbon (its Settings.timezone); the page shows the window in that zone.
    await expect(page.getByText(/^Next dream (tonight|today|tomorrow) at 1:00\sAM$/)).toBeVisible();
    await expect(page.getByTestId('dream-mode-banner')).toHaveCount(0);
  });

  test('opens a night with its summary, lessons and eval deltas', async ({ page, mock }) => {
    await openDream(page, mock);
    await page.getByTestId('dream-orb-dr4').click();
    await expect(page).toHaveURL(/\/dream\?dream=dr4$/);
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByTestId('dream-detail')).toBeVisible();
    await expect(sheet.getByTestId('dream-status')).toHaveText('Kept');
    await expect(sheet.getByText('Active', { exact: true })).toBeVisible();
    await expect(sheet.getByText(/write to Priya the way you do/)).toBeVisible();
    await expect(sheet.getByTestId('lesson')).toHaveCount(2);
    await expect(sheet.getByText('1 lesson filtered out by my checks')).toBeVisible();
    await expect(sheet.getByText('Also applies to 1 other moment')).toBeVisible();
    const evals = sheet.getByTestId('eval-bars');
    await expect(evals.getByText('Kept: better for you, nothing else worse')).toBeVisible();
    await expect(evals.getByRole('img', { name: /Preference margin: improved/ })).toBeVisible();
    await expect(evals.getByRole('img', { name: /MMLU-Pro: no meaningful change \(-0\.3 pt\)/ })).toBeVisible();
    await expect(sheet.getByText('This is the version you are talking to now.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Roll back to this' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/\/dream$/);
  });

  test('deep links into a night and follows a lesson to its moment', async ({ page, mock }) => {
    await openDream(page, mock, '/dream?dream=dr2');
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByTestId('dream-status')).toHaveText('Kept');
    await sheet.getByRole('link', { name: 'See the moment' }).first().click();
    await expect(page).toHaveURL(/\/convo\?node=5$/);
    // Back returns to the same night.
    await page.goBack();
    await expect(page.getByRole('dialog').getByTestId('dream-status')).toHaveText('Kept');
  });

  test('rejects and restores a lesson', async ({ page, mock }) => {
    await openDream(page, mock, '/dream?dream=dr4');
    const sheet = page.getByRole('dialog');
    const row = sheet.locator('[data-lesson-id="ls6"]');
    await expect(row).toHaveAttribute('data-rejected', 'false');
    await row.getByRole('button', { name: /^Reject lesson/ }).click();
    await expect(row).toHaveAttribute('data-rejected', 'true');
    await expect(row.getByText('Rejected', { exact: true })).toBeVisible();
    await expect(sheet.getByText(/next monthly consolidation trains them out/)).toBeVisible();
    await expect.poll(() => requested(mock, 'POST', '/api/lessons/ls6/reject')).toBe(true);

    // The box remembers it.
    await page.reload();
    const again = page.getByRole('dialog').locator('[data-lesson-id="ls6"]');
    await expect(again).toHaveAttribute('data-rejected', 'true');
    await again.getByRole('button', { name: /^Restore lesson/ }).click();
    await expect(again).toHaveAttribute('data-rejected', 'false');
    await expect.poll(() => requested(mock, 'POST', '/api/lessons/ls6/restore')).toBe(true);
  });

  test('rolls back to an earlier dream', async ({ page, mock }) => {
    await openDream(page, mock);
    await page.getByTestId('dream-orb-dr2').click();
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Roll back to this' }).click();
    await expect(sheet.getByText(/Later dreams stay saved/)).toBeVisible();
    await sheet.getByRole('button', { name: 'Roll back', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Rolled back')).toBeVisible();
    await expect.poll(() => requested(mock, 'POST', '/api/adapters/ad2/activate')).toBe(true);
    await expect(page.getByTestId('dream-orb-dr2')).toHaveAttribute('aria-current', 'true');
    await expect(page.getByTestId('dream-orb-dr4')).not.toHaveAttribute('aria-current', 'true');
  });

  test('cancelling a roll back changes nothing', async ({ page, mock }) => {
    await openDream(page, mock, '/dream?dream=dr1');
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Roll back to this' }).click();
    await sheet.getByRole('button', { name: 'Cancel' }).first().click();
    await expect(sheet.getByRole('button', { name: 'Roll back to this' })).toBeVisible();
    expect(await requested(mock, 'POST', '/api/adapters/ad1/activate')).toBe(false);
  });

  test('a night the gate rejected explains why and cannot be restored', async ({ page, mock }) => {
    await openDream(page, mock, '/dream?dream=dr3');
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByTestId('dream-status')).toHaveText('Not kept');
    await expect(sheet.getByText(/gsm8k_gold_ll regressed/)).toBeVisible();
    await expect(sheet.getByRole('img', { name: /GSM8K: regressed/ })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Roll back to this' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Reset to base' })).toBeVisible();
  });

  test('resets to the base model', async ({ page, mock }) => {
    await openDream(page, mock);
    await page.getByRole('button', { name: 'Base model' }).click();
    const sheet = page.getByRole('dialog', { name: 'Base model' });
    await expect(sheet.getByText('Not active')).toBeVisible();
    await sheet.getByRole('button', { name: 'Reset to base' }).click();
    await sheet.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(page.getByText('Back to the base model')).toBeVisible();
    await expect.poll(() => requested(mock, 'POST', '/api/adapters/reset')).toBe(true);
    await expect(page.getByRole('button', { name: 'Base model, active' })).toBeVisible();
    await expect(page.getByTestId('orb-gallery').getByRole('button', { name: /^Dream of .*, active$/ })).toHaveCount(0);
  });

  test('explains insights-only mode', async ({ page, mock }) => {
    await scenario(page, { mode: 'insights_only', mode_reason: 'doctor: GGUF conversion failed (qwen4 lora)' });
    await openDream(page, mock);
    const banner = page.getByTestId('dream-mode-banner');
    await expect(banner).toContainText('Dreaming in insights-only mode');
    await expect(banner.getByTestId('dream-mode-reason')).toHaveText('doctor: GGUF conversion failed (qwen4 lora)');
    // The pipeline still runs without weight updates.
    await expect(page.getByRole('button', { name: 'Dream now' })).toBeVisible();
  });

  test('pauses under the Turbo and Max profiles', async ({ page, mock }) => {
    await scenario(page, { mode: 'disabled_profile' });
    await openDream(page, mock);
    await expect(page.getByTestId('dream-mode-banner')).toContainText('Weight updates require the standard profile');
    await expect(page.getByRole('link', { name: 'Engine profile' })).toHaveAttribute('href', '/settings/models');
    await expect(page.getByRole('button', { name: 'Dream now' })).toHaveCount(0);
    await expect(page.getByText(/Next dream/)).toHaveCount(0);
    // The engine serves the bare model: the chosen version is selected, not active.
    const gallery = page.getByTestId('orb-gallery');
    await expect(gallery.getByRole('button', { name: /, active$/ })).toHaveCount(0);
    await expect(gallery.getByRole('button', { name: /, selected$/ })).toHaveCount(1);
    await page.getByTestId('dream-orb-dr4').click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByText('Selected', { exact: true })).toBeVisible();
    await expect(sheet.getByText('This is the version you are talking to now.')).toHaveCount(0);
    await expect(sheet.getByText(/switch back to the Standard profile/)).toBeVisible();
    await sheet.getByRole('button', { name: 'Reset to base' }).click();
    await expect(sheet.getByText(/It takes effect when you switch back to the Standard profile\./)).toBeVisible();
  });

  test('streams progress while training, and wakes', async ({ page, mock }) => {
    await scenario(page, { current: 'training', phase: 'training', pct: 35 });
    await openDream(page, mock);
    const now = page.getByTestId('dream-now');
    await expect(now.getByTestId('dream-progress')).toBeVisible();
    await expect(now.getByTestId('dream-back-by')).toHaveText(/Dreaming — back by/);
    await expect(now.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '35');
    await mock.emit('dream.progress', {
      dream_id: 'dr6',
      phase: 'training',
      pct: 48,
      line: 'Holding on to how you write to Priya',
    });
    await expect(now.getByText('Holding on to how you write to Priya')).toBeVisible();
    await expect(now.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '48');
    await mock.emit('dream.progress', {
      dream_id: 'dr6',
      phase: 'evals_likelihood',
      pct: 71,
      line: 'Checking nothing was forgotten',
    });
    await expect(now.getByTestId('dream-phase')).toHaveText('Making sure I have not forgotten anything');
    await expect(now.getByText('Checking nothing was forgotten')).toBeVisible();
    // The live orb breathes in the gallery.
    await expect(page.getByTestId('dream-orb-dr6').getByTestId('orb')).toHaveAttribute('data-live', 'true');

    await now.getByRole('button', { name: 'Wake up' }).click();
    await expect.poll(() => requested(mock, 'POST', '/api/dreams/wake')).toBe(true);
    await expect(page.getByRole('button', { name: 'Dream now' })).toBeVisible();
    await expect(page.getByTestId('dream-orb-dr6')).toHaveAccessibleName(/woken early$/);
  });

  test('Dream now streams a night and shows it when it is kept', async ({ page, mock }) => {
    await openDream(page, mock);
    await page.getByRole('button', { name: 'Dream now' }).click();
    const now = page.getByTestId('dream-now');
    await expect(now.getByTestId('dream-progress')).toBeVisible();
    await expect(now.getByText(/Rereading Tuesday/)).toBeVisible();
    await expect(now.getByText('Letting the lessons settle')).toBeVisible();
    await expect(now.getByTestId('dream-back-by')).toHaveText(/Dreaming — back by/);

    await finishNight(page, 'promoted', 'I’ll suggest oat milk when ordering for the team.');
    await expect(page.getByTestId('latest-summary')).toHaveText('I’ll suggest oat milk when ordering for the team.');
    await expect(page.getByTestId('dream-orb-dr6')).toHaveAttribute('aria-current', 'true');
    await expect(page.getByTestId('orb-gallery').getByTestId('orb')).toHaveCount(7);
    await expect(page.getByTestId('pending-count')).toHaveText('No new lessons gathered since the last dream.');
  });

  test('reviews tonight’s lessons before dreaming', async ({ page, mock }) => {
    await scenario(page, { review_before: true });
    await openDream(page, mock);
    const tonight = page.getByTestId('tonight-lessons');
    await expect(tonight.getByTestId('lesson')).toHaveCount(3);
    await expect(tonight.getByText('3 of 3 kept')).toBeVisible();
    await tonight
      .getByRole('button', { name: 'Reject lesson: Suggest oat milk when ordering coffee for the team.' })
      .click();
    await expect(tonight.getByText('2 of 3 kept')).toBeVisible();
    await expect(page.getByTestId('pending-count')).toHaveText('2 lessons gathered for the next dream.');
    await expect.poll(() => requested(mock, 'POST', '/api/lessons/pl1/reject')).toBe(true);
  });

  test('waits for review when the night is parked', async ({ page, mock }) => {
    await scenario(page, { current: 'awaiting_review' });
    await openDream(page, mock);
    await expect(page.getByText('Tonight’s lessons are waiting for you')).toBeVisible();
    await expect(page.getByTestId('tonight-lessons')).toContainText('ready for your review');
    await expect(page.getByRole('button', { name: 'Dream now' })).toHaveCount(0);
  });

  test('opens a night as a sheet on a phone @mobile', async ({ page, mock, isMobile }) => {
    test.skip(!isMobile, 'phone layout only');
    await openDream(page, mock);
    await page.getByTestId('dream-orb-dr4').click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByTestId('dream-detail')).toBeVisible();
    const box = await sheet.boundingBox();
    const viewport = page.viewportSize();
    expect(box && viewport && box.y + box.height).toBeGreaterThan((viewport?.height ?? 0) * 0.8);
    // The sheet covers nearly the whole screen, so it carries its own close button, which stays in
    // reach after scrolling to the end.
    const close = sheet.getByRole('button', { name: 'Close' });
    await expect(close).toBeVisible();
    await sheet.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(close).toBeInViewport();
    await close.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).not.toHaveURL(/dream=/);
  });
});

test.describe('Dream away from the box’s time zone', () => {
  // The box (and its 01:00–07:00 window) is in Lisbon; this device is in Manila, 8 hours ahead.
  test.use({ timezoneId: 'Asia/Manila' });

  test('shows the next dream and the window in the box’s time, so they agree @mobile', async ({ page, mock }) => {
    await openDream(page, mock);
    const now = page.getByTestId('dream-now');
    await expect(now.getByText(/^Next dream (tonight|today|tomorrow) at 1:00\sAM$/)).toBeVisible();
    await expect(now.getByText(/^I dream between 1:00\sAM and 7:00\sAM /)).toBeVisible();
  });
});
