import type { AuthStatus, CatalogEntry } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  type BoxProgress,
  clockIn,
  codesMatch,
  confirmIndex,
  introPrompt,
  isStep,
  isValidTimezone,
  nextStep,
  passphraseError,
  passphraseStrength,
  prevStep,
  resumeStep,
  STEPS,
  timezoneOptions,
} from '../../src/views/onboarding/flow.ts';
import { installPlatform, withTimeout } from '../../src/views/onboarding/install-prompt.ts';
import { featuredApps } from '../../src/views/onboarding/SetupSteps.tsx';
import { seedCatalog } from '../settings/fake-data.ts';

const box = (p: Partial<BoxProgress>): BoxProgress => ({ onboarding_complete: false, user_name: '', ...p });

const status = (p: Partial<AuthStatus>): AuthStatus => ({
  setup_complete: true,
  authenticated: true,
  device_id: 'dev_1',
  ...p,
});

describe('step order', () => {
  it('follows the spec: account, you, apps, remote, install, notifications, dream, meet', () => {
    expect(STEPS).toEqual([
      'welcome',
      'passphrase',
      'passkey',
      'recovery',
      'you',
      'apps',
      'remote',
      'install',
      'notifications',
      'dream',
      'meet',
    ]);
    expect(nextStep('welcome')).toBe('passphrase');
    expect(nextStep('meet')).toBeNull();
    expect(isStep('apps')).toBe(true);
    expect(isStep('nope')).toBe(false);
  });

  it('never goes back across account creation', () => {
    expect(prevStep('passphrase')).toBe('welcome');
    expect(prevStep('passkey')).toBeNull();
    expect(prevStep('recovery')).toBe('passkey');
    expect(prevStep('welcome')).toBeNull();
    expect(prevStep('you')).toBe('recovery');
    expect(prevStep('meet')).toBe('dream');
  });
});

describe('resuming', () => {
  it('waits for the box to answer', () => {
    expect(resumeStep(undefined, undefined, null)).toEqual({ kind: 'loading' });
    expect(resumeStep(status({}), undefined, 'apps')).toEqual({ kind: 'loading' });
  });

  it('starts a new box at welcome (or the passphrase if already there)', () => {
    const fresh = status({ setup_complete: false, authenticated: false, device_id: null });
    expect(resumeStep(fresh, undefined, null)).toEqual({ kind: 'step', step: 'welcome' });
    expect(resumeStep(fresh, undefined, 'passphrase')).toEqual({ kind: 'step', step: 'passphrase' });
    // A remembered later step from an old box does not apply to a new one.
    expect(resumeStep(fresh, undefined, 'dream')).toEqual({ kind: 'step', step: 'welcome' });
  });

  it('sends signed-out people to log in, and finished ones away', () => {
    expect(resumeStep(status({ authenticated: false }), undefined, 'apps')).toEqual({ kind: 'login' });
    expect(resumeStep(status({}), box({ onboarding_complete: true }), 'apps')).toEqual({ kind: 'done' });
  });

  it('resumes mid-way at the remembered step, never before the passkey step', () => {
    expect(resumeStep(status({}), box({}), 'remote')).toEqual({ kind: 'step', step: 'remote' });
    expect(resumeStep(status({}), box({}), 'passphrase')).toEqual({ kind: 'step', step: 'passkey' });
    expect(resumeStep(status({}), box({}), null)).toEqual({ kind: 'step', step: 'passkey' });
    expect(resumeStep(status({}), box({}), 'garbage')).toEqual({ kind: 'step', step: 'passkey' });
    // What this browser remembers wins over what the box suggests.
    expect(resumeStep(status({}), box({ user_name: 'Ana' }), 'you')).toEqual({ kind: 'step', step: 'you' });
  });

  it('works out the step from the box when this browser remembers none', () => {
    // A name means the account steps and "About you" were done in another browser.
    expect(resumeStep(status({}), box({ user_name: 'Ana' }), null)).toEqual({ kind: 'step', step: 'apps' });
    expect(resumeStep(status({}), box({ user_name: '  ' }), null)).toEqual({ kind: 'step', step: 'passkey' });
    // The iOS Home Screen app has its own storage: it continues at notifications, which iOS
    // allows only there.
    expect(resumeStep(status({}), box({ user_name: 'Ana' }), null, true)).toEqual({
      kind: 'step',
      step: 'notifications',
    });
    expect(resumeStep(status({}), box({}), null, true)).toEqual({ kind: 'step', step: 'passkey' });
  });
});

describe('passphrase and recovery codes', () => {
  it('checks length and match', () => {
    expect(passphraseError('short', 'short')).toMatch(/10 characters/);
    expect(passphraseError('copper lantern rain', 'copper lantern rian')).toMatch(/do not match/);
    expect(passphraseError('copper lantern rain', 'copper lantern rain')).toBeNull();
  });

  it('rates strength', () => {
    expect(passphraseStrength('aaaaaaaaaaa')).toBe('weak');
    expect(passphraseStrength('copper lantern rain')).toBe('fair');
    expect(passphraseStrength('copper lantern rain sixty')).toBe('strong');
    expect(passphraseStrength('Tr0ub4dor&3xyzQ!pp7aa')).toBe('strong');
  });

  it('matches typed codes loosely and picks one to confirm', () => {
    expect(codesMatch('rs01-ab12', 'RS01-AB12')).toBe(true);
    expect(codesMatch(' RS01 AB12 ', 'RS01-AB12')).toBe(true);
    expect(codesMatch('RS01-AB13', 'RS01-AB12')).toBe(false);
    expect(codesMatch('', '')).toBe(false);
    const codes = Array.from({ length: 10 }, (_, i) => `C${i}`);
    expect(confirmIndex(codes, () => 0)).toBe(0);
    expect(confirmIndex(codes, () => 0.999999)).toBe(9);
    expect(confirmIndex(codes, () => 0.35)).toBe(3);
  });
});

describe('time zone and intro', () => {
  it('validates and lists zones', () => {
    expect(isValidTimezone('Europe/Lisbon')).toBe(true);
    expect(isValidTimezone('Mars/Olympus')).toBe(false);
    const zones = timezoneOptions('Europe/Lisbon');
    expect(zones).toContain('Europe/Lisbon');
    expect(zones).toContain('UTC');
    expect([...zones].sort((a, b) => a.localeCompare(b))).toEqual(zones);
    expect(clockIn('UTC', Date.UTC(2026, 0, 1, 9, 41), 'en-US')).toBe('9:41 AM');
  });

  it('seeds the get-to-know-you message', () => {
    expect(introPrompt('Ana', 'Fern')).toMatch(/^Hi Fern, I'm Ana\. /);
    expect(introPrompt('', '  ')).toMatch(/^Hi opentruffle\. /);
    expect(introPrompt('Ana', 'Fern')).toMatch(/one at a time/);
  });
});

describe('apps and install helpers', () => {
  it('puts Google, Slack, Notion and Telegram first', () => {
    const list: CatalogEntry[] = seedCatalog();
    expect(featuredApps(list, 5).map((e) => e.name)).toEqual([
      'Gmail',
      'Google Calendar',
      'Slack',
      'Notion',
      'Telegram',
    ]);
    expect(featuredApps(list).length).toBe(8);
  });

  it('detects the install platform', () => {
    expect(installPlatform('Mozilla/5.0 (iPhone)', true)).toBe('ios');
    expect(installPlatform('Mozilla/5.0 (Linux; Android 15)', false)).toBe('android');
    expect(installPlatform('Mozilla/5.0 (Macintosh)', false)).toBe('desktop');
  });

  it('times out slow promises', async () => {
    await expect(withTimeout(new Promise(() => {}), 10, 'too slow')).rejects.toThrow('too slow');
    await expect(withTimeout(Promise.resolve(3), 50, 'x')).resolves.toBe(3);
    await expect(withTimeout(Promise.reject(new Error('no')), 50, 'x')).rejects.toThrow('no');
  });
});
