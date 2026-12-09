import type { Memory } from '@opentruffle/shared';

/**
 * Bi-temporal memory history (§4.6): an edit never overwrites a memory; it closes the old row
 * (`valid_to`, `retired_at`, `superseded_by`) and inserts a new one. Settings → Memory shows each
 * statement with its earlier versions and can answer "what was true on <date>" from them.
 *
 * Two time axes:
 * - valid time: `valid_from`..`valid_to`, when the fact held in the world;
 * - record time: `created_at`..`retired_at`, when the box believed it.
 */

export type MemoryState = 'current' | 'superseded' | 'retired' | 'ended';

export function memoryState(m: Memory, now: number = Date.now()): MemoryState {
  if (m.superseded_by) return 'superseded';
  if (m.retired_at !== null) return 'retired';
  if (m.valid_to !== null && m.valid_to !== undefined && m.valid_to <= now) return 'ended';
  return 'current';
}

export interface MemoryChain {
  /** The newest version (the one an edit applies to). */
  head: Memory;
  /** Every version, newest first (head included). */
  versions: Memory[];
}

/**
 * Group a flat list (from `GET /memory/items?include_retired=true`) into version chains by
 * following `superseded_by`. Versions whose successor is not in the list start their own chain,
 * so a partial page still renders sensibly. Chains keep the order of their heads in the input.
 */
export function buildChains(items: readonly Memory[]): MemoryChain[] {
  const byId = new Map(items.map((m) => [m.id, m]));
  const predecessors = new Map<string, Memory[]>();
  for (const m of items) {
    if (m.superseded_by && byId.has(m.superseded_by)) {
      const list = predecessors.get(m.superseded_by) ?? [];
      list.push(m);
      predecessors.set(m.superseded_by, list);
    }
  }
  const chains: MemoryChain[] = [];
  for (const m of items) {
    if (m.superseded_by && byId.has(m.superseded_by)) continue; // not a head
    const versions: Memory[] = [];
    const seen = new Set<string>();
    const walk = (x: Memory) => {
      if (seen.has(x.id)) return;
      seen.add(x.id);
      versions.push(x);
      for (const p of predecessors.get(x.id) ?? []) walk(p);
    };
    walk(m);
    versions.sort((a, b) => b.created_at - a.created_at || (b.valid_from ?? 0) - (a.valid_from ?? 0));
    // The head stays first even when an out-of-order history row was recorded after it.
    const rest = versions.filter((v) => v.id !== m.id);
    chains.push({ head: m, versions: [m, ...rest] });
  }
  return chains;
}

const validStart = (m: Memory) => m.valid_from ?? m.created_at;

/**
 * True if `m` held at `ts` (valid time). A state change closes the old row's `valid_to` at the
 * change; a correction closes it at its own start (an empty interval: it never held); a
 * retraction retires it and leaves `valid_to` open, which also means it never held.
 */
export function heldAt(m: Memory, ts: number): boolean {
  if (validStart(m) > ts) return false;
  if (m.valid_to !== null && m.valid_to !== undefined) return ts < m.valid_to;
  return !m.superseded_by && m.retired_at === null;
}

/** A version that was withdrawn as wrong rather than replaced by a later state. */
export function isRetraction(m: Memory): boolean {
  if (!m.superseded_by && m.retired_at === null) return false;
  if (m.valid_to === null || m.valid_to === undefined) return true;
  return m.valid_to <= validStart(m);
}

/** The version of a chain that held at `ts`, preferring the most recently recorded one. */
export function versionAt(chain: MemoryChain, ts: number): Memory | null {
  return chain.versions.find((v) => heldAt(v, ts)) ?? null;
}

/** Everything true at `ts`, one statement per chain. */
export function snapshotAt(chains: readonly MemoryChain[], ts: number): { chain: MemoryChain; version: Memory }[] {
  const out: { chain: MemoryChain; version: Memory }[] = [];
  for (const chain of chains) {
    const version = versionAt(chain, ts);
    if (version) out.push({ chain, version });
  }
  return out;
}

export function formatDate(ts: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(ts);
}

/** "Since Mar 3, 2026", "Mar 3 – Apr 9, 2026", "Until Apr 9, 2026", or null when open. */
export function formatValidity(m: Memory, locale?: string): string | null {
  const from = m.valid_from ?? null;
  const to = m.valid_to ?? null;
  if (from === null && to === null) return null;
  if (from !== null && to !== null) return `${formatDate(from, locale)} – ${formatDate(to, locale)}`;
  if (from !== null) return `Since ${formatDate(from, locale)}`;
  return `Until ${formatDate(to!, locale)}`;
}

// --- tags ----------------------------------------------------------------------------------------

/** Tags are lower-case, hyphenated, without a leading `#`. */
export function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-');
}

/** Add a tag to a list (no duplicates, empty input ignored). */
export function addTag(tags: readonly string[], raw: string): string[] {
  const t = normalizeTag(raw);
  if (!t || tags.includes(t)) return [...tags];
  return [...tags, t];
}

/**
 * Autocomplete: suggestions whose tag starts with the typed prefix come first (by count), then
 * ones that contain it; tags already chosen are left out.
 */
export function rankTagSuggestions(
  all: readonly { tag: string; count: number }[],
  typed: string,
  exclude: readonly string[] = [],
  limit = 8,
): { tag: string; count: number }[] {
  const q = normalizeTag(typed);
  const pool = all.filter((t) => !exclude.includes(t.tag));
  if (!q) return [...pool].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).slice(0, limit);
  const starts = pool.filter((t) => t.tag.startsWith(q));
  const contains = pool.filter((t) => !t.tag.startsWith(q) && t.tag.includes(q));
  const byCount = (a: { tag: string; count: number }, b: { tag: string; count: number }) =>
    b.count - a.count || a.tag.localeCompare(b.tag);
  return [...starts.sort(byCount), ...contains.sort(byCount)].slice(0, limit);
}

/**
 * The search box accepts `#tag` tokens alongside free text: "#family birthday" filters by the
 * tag `family` and searches for "birthday".
 */
export function parseMemoryQuery(input: string): { q: string; tag: string | null } {
  let tag: string | null = null;
  const words: string[] = [];
  for (const w of input.split(/\s+/)) {
    if (!w) continue;
    if (w.startsWith('#') && w.length > 1 && tag === null) tag = normalizeTag(w);
    else words.push(w);
  }
  return { q: words.join(' '), tag };
}

// --- date inputs -----------------------------------------------------------------------------------

/** epoch ms → `YYYY-MM-DD` (local) for `<input type="date">`. */
export function toDateInput(ts: number | null | undefined): string {
  if (ts === null || ts === undefined) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The last millisecond of the local day that starts at `dayStart`. Not `dayStart + 24 h`: the day
 * the clocks change is 23 or 25 hours long.
 */
export function endOfLocalDay(dayStart: number): number {
  const d = new Date(dayStart);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - 1;
}

/** `YYYY-MM-DD` → local midnight in epoch ms; empty → null; garbage → undefined. */
export function fromDateInput(s: string): number | null | undefined {
  if (!s.trim()) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? undefined : d.getTime();
}
