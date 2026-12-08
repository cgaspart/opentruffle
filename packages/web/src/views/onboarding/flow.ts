import type { AuthStatus, Settings } from '@opentruffle/shared';

/**
 * Onboarding (§5.3, §1.6 D6): welcome → passphrase → passkey → recovery codes (confirmed) →
 * name, timezone and assistant name → connect apps → Tailscale → install to Home Screen →
 * notifications → Dream window → "Let's get to know each other".
 *
 * The first two steps run before the box has an account; `POST /auth/setup` at the passphrase
 * step creates it and signs this device in, and everything after is ordinary settings writes.
 * The current step is remembered in this browser so a reload resumes where the person was; a
 * browser with nothing remembered resumes from what the box knows (see `resumeStep`).
 */

export const STEPS = [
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
] as const;
export type Step = (typeof STEPS)[number];

export const STEP_TITLE: Record<Step, string> = {
  welcome: 'Welcome',
  passphrase: 'Passphrase',
  passkey: 'Passkey',
  recovery: 'Recovery codes',
  you: 'About you',
  apps: 'Apps',
  remote: 'Remote access',
  install: 'Home Screen',
  notifications: 'Notifications',
  dream: 'Dreaming',
  meet: 'Meet',
};

export const isStep = (s: unknown): s is Step => typeof s === 'string' && (STEPS as readonly string[]).includes(s);

export function stepIndex(s: Step): number {
  return STEPS.indexOf(s);
}

export function nextStep(s: Step): Step | null {
  return STEPS[stepIndex(s) + 1] ?? null;
}

/** Back is possible within the signed-in part only: the account cannot be "un-created". */
export function prevStep(s: Step): Step | null {
  const i = stepIndex(s);
  if (i <= stepIndex('passkey')) return i === stepIndex('passphrase') ? 'welcome' : null;
  return STEPS[i - 1] ?? null;
}

export type Resume = { kind: 'step'; step: Step } | { kind: 'login' } | { kind: 'done' } | { kind: 'loading' };

/** What the box knows about onboarding progress (from `GET /settings`). */
export type BoxProgress = Pick<Settings, 'onboarding_complete' | 'user_name'>;

/**
 * Where to put the person given what the box says and what this browser remembers.
 * - Not set up: the pre-account steps (welcome or passphrase).
 * - Set up but signed out: sign in first, then come back.
 * - Signed in and onboarded: leave.
 * - Signed in mid-onboarding: the step this browser remembers, never before `passkey`.
 * - Signed in mid-onboarding with nothing remembered (another browser, or the iOS Home Screen
 *   app, which has its own storage): work it out from the box. A name means the account steps
 *   and "About you" are done, so continue at the apps; inside the installed app the Home Screen
 *   step is done too, so continue at notifications (iOS allows push only there, §5.3). Otherwise
 *   start at the passkey step. The box keeps no onboarding step of its own (contract gap).
 */
export function resumeStep(
  status: AuthStatus | undefined,
  box: BoxProgress | undefined,
  saved: string | null,
  standalone = false,
): Resume {
  if (!status) return { kind: 'loading' };
  if (!status.setup_complete) return { kind: 'step', step: saved === 'passphrase' ? 'passphrase' : 'welcome' };
  if (!status.authenticated) return { kind: 'login' };
  if (box === undefined) return { kind: 'loading' };
  if (box.onboarding_complete) return { kind: 'done' };
  if (isStep(saved) && stepIndex(saved) >= stepIndex('passkey')) return { kind: 'step', step: saved };
  if (box.user_name.trim()) return { kind: 'step', step: standalone ? 'notifications' : 'apps' };
  return { kind: 'step', step: 'passkey' };
}

const STORAGE_KEY = 'ot:onboarding-step';

export function loadSavedStep(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveStep(step: Step | null): void {
  try {
    if (step === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, step);
  } catch {
    // storage unavailable (private mode): resuming falls back to the server-derived step
  }
}

// --- passphrase and recovery codes -------------------------------------------------------------

export const MIN_PASSPHRASE = 10;

export function passphraseError(pass: string, confirm: string): string | null {
  if (pass.length < MIN_PASSPHRASE) return `Use at least ${MIN_PASSPHRASE} characters.`;
  if (pass.length > 1024) return 'That passphrase is too long.';
  if (pass !== confirm) return 'The two passphrases do not match.';
  return null;
}

/** A rough strength hint: four or more unrelated words, or long mixed text, is strong. */
export function passphraseStrength(pass: string): 'weak' | 'fair' | 'strong' {
  const words = pass
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9\s]/].filter((r) => r.test(pass)).length;
  if (pass.length >= 20 && (words.length >= 4 || classes >= 3)) return 'strong';
  if (pass.length >= 14 && (words.length >= 3 || classes >= 2)) return 'fair';
  return 'weak';
}

/** Compare a typed recovery code with the real one, ignoring case, spaces and dashes. */
export function codesMatch(typed: string, code: string): boolean {
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return norm(typed).length > 0 && norm(typed) === norm(code);
}

/** Which code (0-based) the person must type back to prove they saved the list. */
export function confirmIndex(codes: readonly string[], random: () => number = Math.random): number {
  return Math.min(codes.length - 1, Math.floor(random() * codes.length));
}

// --- names and time zone -------------------------------------------------------------------------

export function detectTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** IANA zones for the picker; the detected/current zone is always included. */
export function timezoneOptions(current: string): string[] {
  let zones: string[] = [];
  try {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (k: string) => string[] };
    zones = intl.supportedValuesOf?.('timeZone') ?? [];
  } catch {
    zones = [];
  }
  if (zones.length === 0) {
    zones = ['UTC', 'Europe/London', 'Europe/Lisbon', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles'];
  }
  const set = new Set(zones);
  if (current) set.add(current);
  if (!set.has('UTC')) set.add('UTC');
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "9:41 AM" in a zone, for the picker's preview. */
export function clockIn(tz: string, now: number = Date.now(), locale?: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(now);
  } catch {
    return '';
  }
}

/** The seeded first message of the "get to know each other" conversation in Main. */
export function introPrompt(userName: string, assistantName: string): string {
  const me = userName.trim();
  const you = assistantName.trim() || 'opentruffle';
  return `${me ? `Hi ${you}, I'm ${me}.` : `Hi ${you}.`} We just finished setting you up. Let's get to know each other: ask me a few questions about my work, the people who matter to me and how I like things done, one at a time, and remember what you learn.`;
}
