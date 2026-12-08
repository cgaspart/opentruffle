/**
 * Composer drafts persist per thread across screens and reloads (§1.2 C12). Storage can be
 * missing or throw (private mode, blocked site data), so every access is guarded and the
 * composer works without it.
 */

const PREFIX = 'ot.draft.';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface Draft {
  text: string;
  replyTo?: number;
  updatedAt: number;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadDraft(threadId: number, now: number = Date.now()): Draft | null {
  const s = storage();
  if (!s) return null;
  try {
    const raw = s.getItem(PREFIX + threadId);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<Draft>;
    if (typeof d.text !== 'string' || typeof d.updatedAt !== 'number') return null;
    if (now - d.updatedAt > MAX_AGE_MS) {
      s.removeItem(PREFIX + threadId);
      return null;
    }
    return { text: d.text, updatedAt: d.updatedAt, ...(typeof d.replyTo === 'number' ? { replyTo: d.replyTo } : {}) };
  } catch {
    return null;
  }
}

export function saveDraft(threadId: number, d: Omit<Draft, 'updatedAt'>, now: number = Date.now()): void {
  const s = storage();
  if (!s) return;
  try {
    if (!d.text.trim() && d.replyTo === undefined) {
      s.removeItem(PREFIX + threadId);
      return;
    }
    s.setItem(PREFIX + threadId, JSON.stringify({ ...d, updatedAt: now }));
  } catch {
    // quota or blocked storage: drafts are a convenience
  }
}

export function clearDraft(threadId: number): void {
  const s = storage();
  if (!s) return;
  try {
    s.removeItem(PREFIX + threadId);
  } catch {
    // ignore
  }
}

export function clearAllDrafts(): void {
  const s = storage();
  if (!s) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k?.startsWith(PREFIX)) keys.push(k);
    }
    for (const k of keys) s.removeItem(k);
  } catch {
    // ignore
  }
}

/** Small typed wrapper for other per-device conveniences (hidden hints, toggles). */
export function readPref<T>(key: string, fallback: T): T {
  const s = storage();
  if (!s) return fallback;
  try {
    const raw = s.getItem(`ot.pref.${key}`);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function writePref(key: string, value: unknown): void {
  const s = storage();
  if (!s) return;
  try {
    s.setItem(`ot.pref.${key}`, JSON.stringify(value));
  } catch {
    // ignore
  }
}
