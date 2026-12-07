import { test as base, expect, type Page } from '@playwright/test';

/** Playwright fixtures over the fake backend's `/__mock/*` control endpoints. */

export const PASSPHRASE = 'correct horse battery staple';
export const RECOVERY_CODE = 'RC01-7K4M-Q2X9';

export interface MockControl {
  reset(o?: { tokenMs?: number; setupComplete?: boolean }): Promise<void>;
  config(o: { tokenMs: number }): Promise<void>;
  emit(type: string, payload: unknown, persist?: boolean): Promise<void>;
  dropSse(): Promise<void>;
  expireSessions(): Promise<void>;
  requests(): Promise<{ method: string; path: string; body: unknown; contentType: string | null }[]>;
  state(): Promise<{ sse: number; seq: number; activeRuns: number[]; meetings: { id: string; chunks: number }[] }>;
  signIn(): Promise<void>;
}

export const test = base.extend<{ mock: MockControl; convo: (path?: string) => Promise<void> }>({
  mock: async ({ page }, use) => {
    const post = async (path: string, data: unknown = {}) => {
      const res = await page.request.post(`/__mock/${path}`, { data });
      expect(res.ok()).toBe(true);
      return res.json();
    };
    const control: MockControl = {
      reset: async (o = {}) => void (await post('reset', o)),
      config: async (o) => void (await post('config', o)),
      emit: async (type, payload, persist = true) => void (await post('emit', { type, payload, persist })),
      dropSse: async () => void (await post('drop-sse')),
      expireSessions: async () => void (await post('expire-sessions')),
      requests: async () => (await post('requests')).requests,
      state: async () => post('state'),
      signIn: async () => {
        // page.request shares the browser context's cookie jar.
        const res = await page.request.post('/api/auth/login', {
          data: { passphrase: PASSPHRASE, device_name: 'Playwright' },
        });
        expect(res.ok()).toBe(true);
      },
    };
    await control.reset();
    await use(control);
  },
  /** Sign in and open Convo (Main by default), waiting for the live connection. */
  convo: async ({ page, mock }, use) => {
    await use(async (path = '/convo') => {
      await mock.signIn();
      await page.goto(path);
      await expect(page.getByTestId('convo')).toBeVisible();
      await expect.poll(async () => (await mock.state()).sse).toBeGreaterThan(0);
    });
  },
});

export { expect };

export const composer = (page: Page) => page.locator('textarea[id^="composer-"]');

export async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await page.getByTestId('send').click();
}

/** The newest assistant message and user message on screen. */
export const lastAnswer = (page: Page) => page.locator('[data-role="assistant"]').last();
export const lastUser = (page: Page) => page.locator('[data-role="user"]').last();
