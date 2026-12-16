import type { InstallSession } from '@opentruffle/shared';
import { createElement as h, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Button } from '../../src/components/ui/Button.tsx';
import { DeviceCodeStep } from '../../src/views/settings/apps/InstallFlow.tsx';
import { installView, isDeviceCodeExpired, pollInterval } from '../../src/views/settings/apps/install-model.ts';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

const deviceSession = (over: Partial<InstallSession> = {}): InstallSession => ({
  id: 'sess-gh',
  app_id: 'dev.opentruffle.github',
  connection_id: null,
  status: 'awaiting_user',
  step_index: 0,
  step_count: 1,
  step_type: 'device_code',
  prompt: {
    type: 'device_code',
    verification_uri: 'https://github.com/login/device',
    user_code: 'WDJB-MJHT',
    expires_at: NOW + 900_000,
  },
  error: null,
  ...over,
});

function findButtons(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): typeof out {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findButtons(child, out);
    return out;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === Button) out.push(node);
    findButtons(node.props.children as ReactNode, out);
  }
  return out;
}

describe('device_code install view and expiry restart', () => {
  it('detects expiry from s.error or expires_at and stops polling when expired', () => {
    const active = deviceSession();
    expect(isDeviceCodeExpired(active, NOW)).toBe(false);
    expect(installView(active, NOW)).toEqual({
      kind: 'device_code',
      uri: 'https://github.com/login/device',
      code: 'WDJB-MJHT',
      expiresAt: NOW + 900_000,
      expired: false,
    });
    expect(pollInterval(active)).toBe(2000);

    const byError = deviceSession({ error: 'This code has expired. Request a new code to continue.' });
    expect(isDeviceCodeExpired(byError, NOW)).toBe(true);
    expect(installView(byError, NOW)).toMatchObject({ kind: 'device_code', expired: true });
    expect(pollInterval(byError)).toBe(false);

    const byTime = deviceSession();
    expect(isDeviceCodeExpired(byTime, NOW + 900_000)).toBe(true);
    expect(installView(byTime, NOW + 900_000)).toMatchObject({ kind: 'device_code', expired: true });
  });

  it('renders verification link, code, and Copy button while active', () => {
    const view = installView(deviceSession(), NOW);
    expect(view.kind).toBe('device_code');
    if (view.kind !== 'device_code') return;

    const html = renderToStaticMarkup(
      h(DeviceCodeStep, {
        view,
        sessionError: null,
        queryError: false,
        copyState: 'idle',
        onCopy: () => {},
        restarting: false,
        onAnswer: () => {},
      }),
    );
    expect(html).toContain('https://github.com/login/device');
    expect(html).toContain('WDJB-MJHT');
    expect(html).toContain('Copy');
    expect(html).toContain('Waiting for the code to be approved');
    expect(html).not.toContain('Get a new code');
  });

  it('renders expired state and triggers { restart: true } on "Get a new code" click', () => {
    const expired = deviceSession({ error: 'This code has expired. Request a new code to continue.' });
    const view = installView(expired, NOW);
    expect(view.kind).toBe('device_code');
    if (view.kind !== 'device_code') return;

    const onAnswer = vi.fn();
    const props = {
      view,
      sessionError: expired.error,
      queryError: false,
      copyState: 'idle' as const,
      onCopy: () => {},
      restarting: false,
      onAnswer,
    };

    const html = renderToStaticMarkup(h(DeviceCodeStep, props));
    expect(html).toContain('https://github.com/login/device');
    expect(html).toContain('WDJB-MJHT');
    expect(html).toContain('Get a new code');
    expect(html).not.toContain('Waiting for the code to be approved');

    // When expired purely via local expires_at before s.error arrives, renders inline expiry alert.
    const localExpiredHtml = renderToStaticMarkup(h(DeviceCodeStep, { ...props, sessionError: null }));
    expect(localExpiredHtml).toContain('This code has expired. Request a new code to continue.');

    // Clicking "Get a new code" invokes onAnswer({ restart: true }).
    const tree = DeviceCodeStep(props);
    const buttons = findButtons(tree);
    const restartBtn = buttons.find((b) => b.props.children === 'Get a new code');
    expect(restartBtn).toBeDefined();
    (restartBtn!.props.onClick as () => void)();
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith({ restart: true });
  });
});
