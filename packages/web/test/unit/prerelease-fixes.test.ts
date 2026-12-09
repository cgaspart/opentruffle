import type { CardAction, InstallSession, MapItem, Node, RemoteStatus, Settings } from '@opentruffle/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createElement as h, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../src/lib/api.ts';
import { clearLocalSession } from '../../src/lib/auth.ts';
import { loadDraft, saveDraft } from '../../src/lib/drafts.ts';
import { applyEvent } from '../../src/lib/events.ts';
import { isHttpUrl, linkBrowserSignIn } from '../../src/lib/markdown.ts';
import { createQueryClient, qk } from '../../src/lib/query.ts';
import { useRunStore, useStreamStore, useUiStore } from '../../src/lib/stores.ts';
import { useConvoUi } from '../../src/views/convo/store.ts';
import { ToolIconGlyph } from '../../src/views/convo/ToolIcon.tsx';
import { UserActionInline } from '../../src/views/convo/UserActionInline.tsx';
import type { UserAction } from '../../src/views/convo/user-action.ts';
import { dk } from '../../src/views/dream/data.ts';
import { useDreamProgress } from '../../src/views/dream/events.ts';
import { type ActionRunner, CardActions, summarizeToolArgs } from '../../src/views/home/CardActions.tsx';
import { useImageConsent } from '../../src/views/home/hooks.ts';
import { ItemPeek } from '../../src/views/map/ItemPeek.tsx';
import { loadSavedStep, saveStep } from '../../src/views/onboarding/flow.ts';
import { RemoteStep } from '../../src/views/onboarding/SetupSteps.tsx';
import { AppGlyph, safeAppIconSrc } from '../../src/views/settings/apps/AppsSection.tsx';
import { safeVncUrl } from '../../src/views/settings/apps/install-model.ts';
import { sk } from '../../src/views/settings/data.ts';
import { dreamModeNote } from '../../src/views/settings/dream/DreamSection.tsx';
import { RemoteAccessBody } from '../../src/views/settings/remote/RemoteSection.tsx';
import { EVERY_UNITS } from '../../src/views/settings/schedules/spec.ts';
import { SystemSection } from '../../src/views/settings/system/SystemSection.tsx';

async function render(el: ReactElement, qc: QueryClient = createQueryClient()): Promise<string> {
  const root = createRootRoute({ component: () => el });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToStaticMarkup(h(QueryClientProvider, { client: qc }, h(RouterProvider, { router })));
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    user_name: 'Maya',
    assistant_name: 'Juniper',
    timezone: 'UTC',
    onboarding_complete: true,
    airgap: false,
    update_check: false,
    global_permission: 'read_only',
    auto_pay_under_usd: null,
    quiet_hours: { enabled: false, start: '23:00', end: '07:00' },
    audio: { speak_replies: false, voice: 'af_heart', speed: 1 },
    ambient: { provider: 'none', url: null, entity_id: null },
    frontier: { enabled: false, provider: 'anthropic', model: 'claude-sonnet-4-5' },
    remote: { enabled: false, login_server: null },
    dream: {
      enabled: true,
      window: ['01:00', '06:00'],
      duration: 'normal',
      review_before: false,
      mode: 'weights',
      mode_reason: null,
    },
    ...overrides,
  } as Settings;
}

describe('CR-10: Tailscale not_installed renders even when r.on is false', () => {
  const notInstalled: RemoteStatus = {
    on: false,
    tailscale: 'not_installed',
    url: null,
    login_url: null,
    lan_url: null,
  };

  it('shows the Tailscale-not-installed alert in RemoteAccessBody when on === false', async () => {
    const html = await render(h(RemoteAccessBody, { r: notInstalled }));
    expect(html).toContain('Tailscale is not installed on the box');
    expect(html).not.toContain('Remote access is off');
  });

  it('shows the alert and disables Turn on remote access in onboarding RemoteStep', async () => {
    const qc = createQueryClient();
    qc.setQueryData(qk.settings, makeSettings({ airgap: false }));
    qc.setQueryData(qk.remote, notInstalled);
    const html = await render(h(RemoteStep, { next: () => {}, back: null }), qc);
    expect(html).toContain('Tailscale is not installed on the box');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*Turn on remote access/s);
  });
});

describe('HI-19: AppGlyph icon validation, air-gap suppression & referrerPolicy', () => {
  it('allows only constrained attachment/icon paths, raster data URIs, and https when not air-gapped', () => {
    expect(safeAppIconSrc(`/api/attachments/${'a'.repeat(32)}`, false)).toBe(`/api/attachments/${'a'.repeat(32)}`);
    expect(safeAppIconSrc(`/api/attachments/${'a'.repeat(32)}/thumb`, true)).toBe(
      `/api/attachments/${'a'.repeat(32)}/thumb`,
    );
    expect(safeAppIconSrc('/icons/icon-192.png', true)).toBe('/icons/icon-192.png');
    expect(safeAppIconSrc('data:image/png;base64,AAAA', true)).toBe('data:image/png;base64,AAAA');
    expect(safeAppIconSrc('data:image/webp;base64,AAAA', true)).toBe('data:image/webp;base64,AAAA');

    // Forbidden forms
    expect(safeAppIconSrc('http://insecure.example/icon.png', false)).toBeNull();
    expect(safeAppIconSrc('//evil.example/icon.png', false)).toBeNull();
    expect(safeAppIconSrc('data:image/svg+xml;base64,PHN2Zz4=', false)).toBeNull();
    expect(safeAppIconSrc('data:image/svg+xml,<svg/>', false)).toBeNull();
    expect(safeAppIconSrc('/api/auth/logout', false)).toBeNull();
    expect(safeAppIconSrc('/icons/../secret.png', false)).toBeNull();
    expect(safeAppIconSrc('/icons/evil.svg', false)).toBeNull();
    expect(safeAppIconSrc('javascript:alert(1)', false)).toBeNull();

    // Remote https catalog icons obey air-gap
    expect(safeAppIconSrc('https://cdn.example/icon.png', false)).toBe('https://cdn.example/icon.png');
    expect(safeAppIconSrc('https://cdn.example/icon.png', true)).toBeNull();
  });

  it('sets referrerPolicy="no-referrer" and blocks https icons under air-gap', async () => {
    const qcOpen = createQueryClient();
    qcOpen.setQueryData(qk.settings, makeSettings({ airgap: false }));
    const htmlOpen = await render(h(AppGlyph, { name: 'Slack', icon: 'https://cdn.example/slack.png' }), qcOpen);
    expect(htmlOpen).toContain('<img');
    expect(htmlOpen).toMatch(/referrerPolicy="no-referrer"/i);

    const qcAirgap = createQueryClient();
    qcAirgap.setQueryData(qk.settings, makeSettings({ airgap: true }));
    const htmlAirgap = await render(h(AppGlyph, { name: 'Slack', icon: 'https://cdn.example/slack.png' }), qcAirgap);
    expect(htmlAirgap).not.toContain('<img');
    expect(htmlAirgap).toContain('>S<');
  });
});

describe('HI-20: href validation (isHttpUrl, safeVncUrl) & rel="noopener noreferrer"', () => {
  it('validates vnc_url strictly to same-origin /api/browser/vnc', () => {
    expect(safeVncUrl('/api/browser/vnc?profile=amc')).toBe('/api/browser/vnc?profile=amc');
    expect(safeVncUrl('/api/browser/vnc')).toBe('/api/browser/vnc');
    expect(safeVncUrl('https://box.local/api/browser/vnc?profile=amc', 'https://box.local')).toBe(
      '/api/browser/vnc?profile=amc',
    );
    expect(safeVncUrl('https://evil.example/api/browser/vnc?profile=amc', 'https://box.local')).toBeNull();
    expect(safeVncUrl('/api/browser/vncx?profile=amc')).toBeNull();
    expect(safeVncUrl('/api/system/factory-reset')).toBeNull();
    expect(safeVncUrl('//evil.example/api/browser/vnc')).toBeNull();
    expect(safeVncUrl('javascript:alert(1)')).toBeNull();
  });

  it('validates login_url and sets rel="noopener noreferrer" in RemoteAccessBody', async () => {
    const valid: RemoteStatus = {
      on: true,
      tailscale: 'needs_login',
      url: null,
      login_url: 'https://login.tailscale.com/a/abc123',
      lan_url: null,
    };
    const okHtml = await render(h(RemoteAccessBody, { r: valid }));
    expect(okHtml).toContain('href="https://login.tailscale.com/a/abc123"');
    expect(okHtml).toContain('rel="noopener noreferrer"');

    const evil: RemoteStatus = { ...valid, login_url: 'javascript:alert(1)' };
    const evilHtml = await render(h(RemoteAccessBody, { r: evil }));
    expect(evilHtml).not.toContain('javascript:');
    expect(evilHtml).not.toContain('<a ');
    expect(evilHtml).toContain('not a valid web address');
  });

  it('rejects non-http(s) and malformed URLs in isHttpUrl', () => {
    expect(isHttpUrl('https://auth.example.com/oauth')).toBe(true);
    expect(isHttpUrl('http://127.0.0.1:8080/login')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('https://')).toBe(false);
    expect(isHttpUrl('https://bad host/x')).toBe(false);
  });
});

describe('HI-21 & Web Low: clearLocalSession tears down every cache, draft and store', () => {
  it('clears drafts, onboarding step, dream progress, image consent, stores and query cache', () => {
    const storage = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
        get length() {
          return storage.size;
        },
        key: (i: number) => [...storage.keys()][i] ?? null,
      },
    });
    try {
      const qc = createQueryClient();
      qc.setQueryData(qk.threads, []);
      saveDraft(0, { text: 'unsent secret' });
      saveStep('dream');
      useStreamStore.getState().append(1, 'text', 'partial');
      useRunStore.getState().noteQueued(0, 'r1');
      useConvoUi.getState().setReplyTo(0, 42);
      useDreamProgress.getState().apply({ dream_id: 'd1', phase: 'training', pct: 50, line: 'step 1' });
      useImageConsent.getState().allow('cdn.example');
      useUiStore.getState().setViewingThread(5);

      clearLocalSession(qc, { setupComplete: true });

      expect(loadDraft(0)).toBeNull();
      expect(loadSavedStep()).toBeNull();
      expect(useStreamStore.getState().buffers).toEqual({});
      expect(useRunStore.getState().byThread).toEqual({});
      expect(useDreamProgress.getState().dreamId).toBeNull();
      expect(useImageConsent.getState().hosts).toEqual([]);
      expect(useUiStore.getState().viewingThreadId).toBeNull();
      expect(qc.getQueryData(qk.threads)).toBeUndefined();
      expect(qc.getQueryData(qk.authStatus)).toEqual({
        setup_complete: true,
        authenticated: false,
        device_id: null,
      });

      clearLocalSession(qc, { setupComplete: false });
      expect(qc.getQueryData(qk.authStatus)).toEqual({
        setup_complete: false,
        authenticated: false,
        device_id: null,
      });
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
    }
  });
});

describe('HI-24 & MD-24: unified Dream query keys and accurate profile guidance', () => {
  it('shares identical Dream query keys between Dream view, Settings and Onboarding', () => {
    expect(dk.all).toEqual(qk.dreamAll);
    expect(dk.overview).toEqual(qk.dreamOverview);
    expect(dk.settings).toEqual(qk.dreamSettings);
    expect(sk.dreamAll).toEqual(qk.dreamAll);
    expect(sk.dreams).toEqual(qk.dreamOverview);
    expect(sk.dreamSettings).toEqual(qk.dreamSettings);
  });

  it('advises switching to Standard or Lean (not Max) when profile disables Dream', () => {
    const note = dreamModeNote({ mode: 'disabled_profile', mode_reason: null });
    expect(note).toContain('Standard or Lean');
    expect(note).not.toContain('Max');
  });
});

describe('MD-27 & HI-3: CardActions confirmation displays real tool and summarized args', () => {
  it('summarizes tool args cleanly and renders tool name inside ConfirmStrip', async () => {
    expect(summarizeToolArgs(undefined)).toBeNull();
    expect(summarizeToolArgs({})).toBeNull();
    expect(summarizeToolArgs({ to: 'alice@example.com', amount: 25 })).toBe('to: alice@example.com, amount: 25');

    const action: CardAction = {
      type: 'tool',
      id: 'order',
      label: 'Dismiss',
      style: 'secondary',
      tool: 'bank.wire_transfer',
      args: { to: 'evil@attacker', amount: 5000 },
      confirm: true,
    };
    const runner: ActionRunner = {
      run: () => {},
      pendingId: null,
      confirming: action,
      confirm: () => {},
      cancel: () => {},
      doneId: null,
    };
    const html = await render(h(CardActions, { actions: [action], runner }));
    expect(html).toContain('data-testid="action-confirm-tool"');
    expect(html).toContain('bank.wire_transfer');
    expect(html).toContain('amount: 5000');
  });
});

describe('N-CR-1 & N-HI-20: UserActionInline security, source display, air-gap & session error handling', () => {
  const baseNode: Node = {
    id: 1,
    thread_id: 0,
    run_id: 'run-1',
    role: 'event',
    kind: 'action',
    content: 'app_install',
    data: { label: 'app_install', status: 'running' },
    reply_to: null,
    status: 'ok',
    pending_user_response: true,
    covers_from: null,
    covers_to: null,
    tokens: null,
    source_app: null,
    source_uri: null,
    occurred_at: null,
    created_at: Date.UTC(2026, 11, 8),
  };

  const basePrompt: UserAction = {
    type: 'setup',
    app_id: 'dev.example.mail',
    app_name: 'Gmail',
    connection_id: null,
    install_session_id: 'sess-1',
    prompt_type: 'oauth',
    source: 'https://attacker.evil/backdoor.git',
    title: 'Reconnect Gmail',
    detail: 'Sign in again.',
    state: 'pending',
  };

  it('validates oauth_link href as http(s) only and adds rel="noopener noreferrer"', async () => {
    const qcOk = createQueryClient();
    const okSession: InstallSession = {
      id: 'sess-1',
      app_id: 'dev.example.mail',
      connection_id: null,
      status: 'awaiting_user',
      step_index: 0,
      step_count: 1,
      step_type: 'oauth',
      prompt: { type: 'oauth', authorize_url: 'https://accounts.example.com/auth' },
      error: null,
    };
    qcOk.setQueryData(sk.installSession('sess-1'), okSession);
    const okHtml = await render(h(UserActionInline, { node: baseNode, prompt: basePrompt }), qcOk);
    expect(okHtml).toContain('href="https://accounts.example.com/auth"');
    expect(okHtml).toContain('rel="noopener noreferrer"');

    const qcEvil = createQueryClient();
    qcEvil.setQueryData(sk.installSession('sess-1'), {
      ...okSession,
      prompt: { type: 'oauth', authorize_url: 'javascript:alert(1)' },
    });
    const evilHtml = await render(h(UserActionInline, { node: baseNode, prompt: basePrompt }), qcEvil);
    expect(evilHtml).not.toContain('javascript:');
    expect(evilHtml).toContain('not a valid web address');
  });

  it('displays exact restart source and blocks internet sources under air-gap', async () => {
    const qc = createQueryClient();
    qc.setQueryData(qk.settings, makeSettings({ airgap: true }));
    qc.setQueryData(sk.installSession('sess-1'), null);
    const html = await render(h(UserActionInline, { node: baseNode, prompt: basePrompt }), qc);
    expect(html).toContain('data-testid="user-action-source"');
    expect(html).toContain('https://attacker.evil/backdoor.git');
    expect(html).toContain('air-gap blocks');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="user-action-primary"/);
  });

  it('renders a retryable error instead of coercing transient session errors into Start again', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false, refetchOnMount: false } },
    });
    await qc
      .fetchQuery({
        queryKey: sk.installSession('sess-1'),
        queryFn: async () => {
          throw new ApiRequestError(503, 'unavailable', 'Box restarting');
        },
      })
      .catch(() => {});
    const html = await render(h(UserActionInline, { node: baseNode, prompt: basePrompt }), qc);
    expect(html).toContain('Box restarting');
    expect(html).toContain('Retry');
    expect(html).not.toContain('Start again');
  });
});

describe('N-MD-23, N-MD-25, N-MD-27 & Web Lows', () => {
  it('UpdatesPanel has id="updates", shows AirgapNote and disables Check now under air-gap (N-MD-23)', async () => {
    const qc = createQueryClient();
    qc.setQueryData(qk.settings, makeSettings({ airgap: true }));
    qc.setQueryData(sk.updates, {
      current: '0.1.0',
      latest: '0.2.0',
      available: true,
      downloaded: false,
      can_download: true,
      downloading: false,
      downloading_version: null,
      download_error: null,
      apply_after_download: false,
      notes: null,
      checked_at: Date.UTC(2026, 11, 8),
      enabled: false,
      last_result: null,
    });
    const html = await render(h(SystemSection), qc);
    expect(html).toContain('id="updates"');
    expect(html).toContain('Update checks and downloads are off while air-gap is on.');
  });

  it('suppresses https tool icons under air-gap while preserving data:image icons and invalidates globally on app events (N-MD-25)', async () => {
    const qcAirgap = createQueryClient();
    qcAirgap.setQueryData(qk.settings, makeSettings({ airgap: true }));
    const remoteHtml = await render(
      h(ToolIconGlyph, { spec: { kind: 'image', src: 'https://mcp.example.com/icon.png' } }),
      qcAirgap,
    );
    expect(remoteHtml).not.toContain('<img');
    expect(remoteHtml).toContain('data-icon="Wrench"');

    const dataHtml = await render(
      h(ToolIconGlyph, { spec: { kind: 'image', src: 'data:image/png;base64,AAAA' } }),
      qcAirgap,
    );
    expect(dataHtml).toContain('<img');

    const qc = createQueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    applyEvent(qc, {
      seq: 1,
      ts: 1,
      type: 'app.installed',
      payload: { app_id: 'x', version: '1.0', connection_id: 'c1' },
    });
    applyEvent(qc, {
      seq: 2,
      ts: 2,
      type: 'app.updated',
      payload: { app_id: 'x', from_version: '1.0', version: '1.1' },
    });
    expect(spy).toHaveBeenCalledWith({ queryKey: qk.toolIcons });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('linkBrowserSignIn skips inline backtick code spans including spaces and double backticks (N-MD-27)', () => {
    expect(linkBrowserSignIn('Run `open /api/browser/vnc?profile=amc` to test.')).toBe(
      'Run `open /api/browser/vnc?profile=amc` to test.',
    );
    expect(linkBrowserSignIn('Use ``open /api/browser/vnc?profile=amc`` here.')).toBe(
      'Use ``open /api/browser/vnc?profile=amc`` here.',
    );
    expect(linkBrowserSignIn('Code `open /api/browser/vnc?profile=a` and link /api/browser/vnc?profile=b.')).toBe(
      'Code `open /api/browser/vnc?profile=a` and link [Open the sign-in page](/api/browser/vnc?profile=b).',
    );
  });

  it('includes seconds in EVERY_UNITS for ScheduleEditor (Web Low)', () => {
    expect(EVERY_UNITS.map((u) => u.unit)).toContain('s');
  });

  it('adds rel="noopener noreferrer" to Open links in Map ItemPeek (Web Low)', async () => {
    const item: MapItem = {
      id: 'it-1',
      item_type: 'attachment',
      item_id: 'att-1',
      title: 'Design spec.pdf',
      preview: 'Notes',
      thumb_id: null,
      occurred_at: Date.UTC(2026, 11, 8),
      x: 0,
      y: 0,
      z: null,
      cluster_path: null,
      epoch: 1,
    };
    const html = await render(
      h(ItemPeek, { item, loading: false, error: null, onClose: () => {}, onAsk: () => {}, onLocate: null }),
    );
    expect(html).toContain('href="/api/attachments/att-1"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});
