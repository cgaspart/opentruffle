import { test as base, expect, type Page } from '@playwright/test';

/** Playwright fixtures over the Settings fake's `/__fake/*` and `/__mock/*` control endpoints. */

export const PASSPHRASE = 'correct horse battery staple';

export interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeControl {
  /** Reset the box; `fresh` makes it brand new (not set up, nothing installed). */
  reset(o?: { fresh?: boolean }): Promise<void>;
  /** Finish the pending Tailscale sign-in. */
  remoteLogin(): Promise<void>;
  /** Patch the release-update state (`last_result`, `can_download`, …). */
  updates(patch: Record<string, unknown>): Promise<void>;
  /** Whether the box has a system journal for `GET /system/logs` to read (it has by default). */
  journal(available: boolean): Promise<void>;
  /** Simulate a stale session (`RECENT_SIGN_IN_MS` elapsed) requiring re-authentication. */
  reauth(required: boolean): Promise<void>;
  /** Patch Dream mode / mode_reason on the fake box. */
  dream(patch: { mode?: 'weights' | 'insights_only'; mode_reason?: string | null }): Promise<void>;
  /** Override reported throughput readings (`reset: true` restores defaults). */
  tokS(patch: { prefill?: number | null; decode?: number | null; reset?: boolean }): Promise<void>;
  state(): Promise<FakeState>;
  requests(): Promise<RecordedRequest[]>;
  sse(): Promise<number>;
  signIn(): Promise<void>;
}

export interface FakeState {
  setupComplete: boolean;
  passphrase: string;
  recoveryCodes: string[];
  settings: Record<string, unknown> & { onboarding_complete: boolean; user_name: string; assistant_name: string };
  memories: { id: string; text: string; superseded_by: string | null; retired_at: number | null }[];
  apps: { id: string; name: string }[];
  connections: { id: string; app_id: string; label: string; permission: string }[];
  schedules: {
    id: string;
    name: string;
    enabled: boolean;
    spec: Record<string, unknown>;
    action: Record<string, unknown>;
  }[];
  userTools: { name: string; enabled: boolean }[];
  browserProfiles: { profile: string; signed_in: boolean; sites: { site: string; granted_at: number }[] }[];
  passkeys: unknown[];
  devices: { id: string; name: string }[];
  remote: { on: boolean; tailscale: string; url: string | null };
  updates: { downloaded: boolean; downloading: boolean; applied: boolean; checked_at: number | null };
  context: { app_id: string; connection_id: string | null; items: number }[];
}

export const test = base.extend<{ fake: FakeControl; settings: (path?: string) => Promise<void> }>({
  fake: async ({ page }, use) => {
    const post = async (path: string, data: unknown = {}) => {
      const res = await page.request.post(path, { data });
      expect(res.ok(), `${path} answered ${res.status()}`).toBe(true);
      return res.json();
    };
    const control: FakeControl = {
      reset: async (o = {}) => void (await post('/__fake/reset', o)),
      remoteLogin: async () => void (await post('/__fake/remote-login')),
      updates: async (patch) => void (await post('/__fake/updates', patch)),
      journal: async (available) => void (await post('/__fake/journal', { available })),
      reauth: async (required) => void (await post('/__fake/reauth', { required })),
      dream: async (patch) => void (await post('/__fake/dream', patch)),
      tokS: async (patch) => void (await post('/__fake/tok-s', patch)),
      state: async () => (await (await page.request.get('/__fake/state')).json()) as FakeState,
      requests: async () => (await post('/__mock/requests')).requests as RecordedRequest[],
      sse: async () => ((await post('/__mock/state')) as { sse: number }).sse,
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
  /** Sign in and open a Settings page (the section list by default). */
  settings: async ({ page, fake }, use) => {
    await use(async (path = '/settings') => {
      await fake.signIn();
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    });
  },
});

export { expect };

/** Requests the app made, filtered by method and path (without the `/api` prefix). */
export async function requestsTo(fake: FakeControl, method: string, path: string | RegExp): Promise<RecordedRequest[]> {
  const all = await fake.requests();
  return all.filter(
    (r) =>
      r.method === method &&
      (typeof path === 'string' ? r.path === `/api${path}` : path.test(r.path.replace(/^\/api/, ''))),
  );
}

export const dialog = (page: Page, name: string | RegExp) => page.getByRole('dialog', { name });
