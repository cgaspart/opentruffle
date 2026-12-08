import { test as base, expect, type Page } from '@playwright/test';
import { E2E_CONTROL_PORT, E2E_PASSPHRASE } from '../../packages/devworld/e2e/config.ts';

/**
 * Fixtures for the cross-view journeys against the real stack (packages/devworld/e2e/stack.ts).
 * Every test starts from a fresh copy of the seeded devworld box: `ready` (set up, signed out)
 * by default, or `fresh` (never set up) with `test.use({ box: 'fresh' })`.
 */

export const CONTROL = `http://127.0.0.1:${E2E_CONTROL_PORT}`;
const PASSPHRASE = E2E_PASSPHRASE;

export interface CapturedPush {
  subscription: string;
  at: number;
  headers: Record<string, string>;
  /** base64 aes128gcm body. */
  body: string;
}

export interface Stack {
  /** Sign in this browser context with the `ready` box's passphrase. */
  signIn(): Promise<void>;
  /** What the mock push service received. */
  pushes(): Promise<CapturedPush[]>;
  /** The scenarios mock-llm answered with, oldest first. */
  scenarios(): Promise<(string | null)[]>;
}

export const test = base.extend<{ box: 'fresh' | 'ready'; stack: Stack }>({
  box: ['ready', { option: true }],
  stack: [
    async ({ box, page }, use) => {
      const reset = await fetch(`${CONTROL}/reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ box }),
      });
      expect(reset.ok, `reset: ${reset.status} ${await reset.clone().text()}`).toBe(true);
      await use({
        async signIn() {
          // page.request shares the browser context's cookie jar.
          const res = await page.request.post('/api/auth/login', {
            data: { passphrase: PASSPHRASE, device_name: 'Playwright' },
          });
          expect(res.status(), await res.text()).toBe(200);
        },
        async pushes() {
          const res = await fetch(`${CONTROL}/push`);
          return ((await res.json()) as { pushes: CapturedPush[] }).pushes;
        },
        async scenarios() {
          const res = await fetch(`${CONTROL}/mock-llm/requests`);
          return ((await res.json()) as { requests: { scenario: string | null }[] }).requests.map((r) => r.scenario);
        },
      });
    },
    { auto: true },
  ],
});

export { expect };

/** The Convo composer and helpers (the same selectors as packages/web/test/e2e). */
export const composer = (page: Page) => page.locator('textarea[id^="composer-"]');
export const lastAnswer = (page: Page) => page.locator('[data-role="assistant"]').last();

export async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByTestId('send').click();
}
