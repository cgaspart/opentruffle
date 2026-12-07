import { composer, expect, lastUser, test } from './fixtures';

/**
 * A fake microphone: getUserMedia returns an oscillator stream, so MediaRecorder and the waveform
 * analyser see real audio without a device or a permission prompt.
 */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const md = navigator.mediaDevices ?? ({} as MediaDevices);
    Object.defineProperty(navigator, 'mediaDevices', { value: md, configurable: true });
    md.getUserMedia = async () => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 220;
      gain.gain.value = 0.4;
      const dest = ctx.createMediaStreamDestination();
      osc.connect(gain).connect(dest);
      osc.start();
      void ctx.resume();
      return dest.stream;
    };
  });
});

test.describe('voice', () => {
  test('tap to dictate puts the transcript in the composer', async ({ page, convo, mock }) => {
    await convo();
    await page.getByTestId('mic').click();
    await expect(page.getByTestId('voice-overlay')).toBeVisible();
    await expect(page.getByTestId('canvas')).toHaveAttribute('data-mood', 'listening');
    await page.waitForTimeout(600);
    await page.getByTestId('mic-done').click();
    await expect(composer(page)).toHaveValue('Remind me to call Ada tomorrow at four');
    await expect(page.getByTestId('voice-overlay')).toBeHidden();
    const req = (await mock.requests()).find((r) => r.path === '/api/speech/transcribe');
    expect(req?.contentType).toMatch(/^audio\/(webm|mp4|ogg)$/);
  });

  test('hold to talk sends on release', async ({ page, convo }) => {
    await convo();
    const mic = page.getByTestId('mic');
    const box = (await mic.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect(page.getByTestId('voice-overlay')).toBeVisible();
    await page.waitForTimeout(800);
    await page.mouse.up();
    await expect(lastUser(page)).toContainText('Remind me to call Ada tomorrow at four');
    await expect(lastUser(page).getByLabel('Dictated')).toBeVisible();
  });

  test('starts meeting notes from the quick menu and records audio chunks', async ({ page, convo, mock }) => {
    await convo();
    await page.getByRole('button', { name: 'Quick actions' }).first().click();
    await page.getByRole('menuitem', { name: 'Start meeting notes' }).click();
    await expect(page).toHaveURL(/\/convo\/10$/);
    const bar = page.getByTestId('meeting-bar');
    await expect(bar).toContainText('Recording meeting notes');
    await expect(bar).toContainText('0:01');
    await bar.getByRole('button', { name: 'End' }).click();
    await expect(page.getByText('Meeting ended')).toBeVisible();
    const state = await mock.state();
    expect(state.meetings).toHaveLength(1);
    expect(state.meetings[0]!.chunks).toBeGreaterThan(0);
  });
});
