import { test as base, expect, type Page } from '@playwright/test';

/** Playwright fixtures over the Home fake backend's `/__mock/*` and `/__mock/home/*` controls. */

export const PASSPHRASE = 'correct horse battery staple';

/** Tuesday 8 December 2026, 14:40 in Lisbon (UTC+0 in winter): the stories' frozen clock. */
export const NOW = Date.UTC(2026, 11, 8, 14, 40);

export interface HomeState {
  cards: { id: string; state: string; engaged_at: number | null; thread_id: number | null }[];
  approval: { id: string; state: string; note: string | null }[];
}

export interface HomeMock {
  reset(o?: { cards?: 'seed' | 'empty'; only?: string[] }): Promise<void>;
  upsert(card: unknown): Promise<void>;
  remove(id: string, reason?: string): Promise<void>;
  announceApprovals(): Promise<void>;
  tick(): Promise<void>;
  fail(on: boolean): Promise<void>;
  /** Make tool actions answer after `ms`. */
  delayActions(ms: number): Promise<void>;
  state(): Promise<HomeState>;
  requests(): Promise<{ method: string; path: string; body: unknown }[]>;
  sse(): Promise<number>;
  signIn(): Promise<void>;
}

export interface HomeOptions {
  cards?: 'seed' | 'empty';
  only?: string[];
  /** Freeze `Date.now()` in the page at NOW (screenshots, countdowns). */
  frozen?: boolean;
  path?: string;
}

export const test = base.extend<{ mock: HomeMock; home: (o?: HomeOptions) => Promise<void> }>({
  mock: async ({ page }, use) => {
    const post = async (path: string, data: unknown = {}) => {
      const res = await page.request.post(`/__mock/${path}`, { data });
      expect(res.ok(), path).toBe(true);
      return res.json();
    };
    const control: HomeMock = {
      reset: async (o = {}) => {
        await post('reset');
        await post('home/reset', { now: NOW, ...o });
      },
      upsert: async (card) => void (await post('home/upsert', { card })),
      remove: async (id, reason = 'removed') => void (await post('home/remove', { id, reason })),
      announceApprovals: async () => void (await post('home/announce-approvals')),
      tick: async () => void (await post('home/tick')),
      fail: async (on) => void (await post('home/fail', { on })),
      delayActions: async (ms) => void (await post('home/delay', { actionMs: ms })),
      state: async () => post('home/state'),
      requests: async () => (await post('requests')).requests,
      sse: async () => (await post('state')).sse,
      signIn: async () => {
        const res = await page.request.post('/api/auth/login', {
          data: { passphrase: PASSPHRASE, device_name: 'Playwright' },
        });
        expect(res.ok()).toBe(true);
      },
    };
    await use(control);
  },
  /** Seed Home, sign in and open it, waiting for the cards and the live connection. */
  home: async ({ page, mock }, use) => {
    await use(async (o = {}) => {
      await mock.reset({ ...(o.cards ? { cards: o.cards } : {}), ...(o.only ? { only: o.only } : {}) });
      if (o.frozen) await page.clock.setFixedTime(NOW);
      await mock.signIn();
      await page.goto(o.path ?? '/');
      await expect(page.getByTestId('home')).toHaveAttribute('data-state', /ready|empty/);
      await expect.poll(() => mock.sse()).toBeGreaterThan(0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
    });
  },
});

export { expect };

export const cardById = (page: Page, id: string) =>
  page.locator(`[data-testid="home-card"][data-card-id="${id}"]`).first();
export const canvasCard = (page: Page, id: string) =>
  page.getByTestId('card-canvas').locator(`[data-testid="home-card"][data-card-id="${id}"]`);
export const focusLayer = (page: Page) => page.getByTestId('card-focus');
