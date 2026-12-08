import type { InstallSession } from '@opentruffle/shared';

/**
 * The morning briefing's news feeds (H11 "web search, RSS and calendar"). Subscriptions are
 * connections of the built-in "RSS & Atom feeds" app (connectors/src/feeds): one connection per
 * feed added here, labelled with the feed's address so the list reads well, and its URL given as
 * the app's `feeds` install answer. Adding a feed drives the install session itself (start, wait,
 * answer the form, wait); anything unexpected (another prompt) is handed back to the generic
 * InstallFlow dialog.
 */

export const FEEDS_APP_ID = 'dev.opentruffle.feeds';
/** The feeds app's install answer holding the URLs. */
export const FEEDS_FIELD = 'feeds';

export type FeedInput = { ok: true; url: string } | { ok: false; error: string };

/** Validate what the person typed: an http(s) URL, or a bare host/path (https is assumed). */
export function normalizeFeedInput(raw: string): FeedInput {
  const t = raw.trim();
  if (!t) return { ok: false, error: 'Enter a feed or website address.' };
  if (/\s|,/.test(t)) return { ok: false, error: 'Add one address at a time.' };
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
  } catch {
    return { ok: false, error: 'That is not a web address.' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: 'Only http and https addresses work.' };
  }
  if (!u.hostname.includes('.') && u.hostname !== 'localhost' && !/^\[/.test(u.host)) {
    return { ok: false, error: 'That address has no domain.' };
  }
  u.hash = '';
  return { ok: true, url: u.toString() };
}

/** A readable, unique connection label for a feed: `host/path` (without www., query or slash). */
export function feedLabel(url: string, taken: readonly string[] = []): string {
  let base: string;
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '');
    base = `${u.hostname.replace(/^www\./, '')}${path}`;
  } catch {
    base = url;
  }
  if (base.length > 60) base = `${base.slice(0, 59)}…`;
  const used = new Set(taken.map((t) => t.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const next = `${base} ${n}`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

/** The API calls the add-feed flow makes (`api.call` in the app, a fake in tests). */
export interface FeedInstallApi {
  startInstall(label: string): Promise<InstallSession>;
  addConnection(label: string): Promise<InstallSession>;
  get(sessionId: string): Promise<InstallSession>;
  answer(sessionId: string, answers: Record<string, unknown>): Promise<InstallSession>;
  cancel(sessionId: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export type FeedInstallOutcome =
  | { kind: 'done'; session: InstallSession }
  /** The session needs something this flow does not answer: show it in InstallFlow. */
  | { kind: 'continue'; session: InstallSession };

export class FeedInstallError extends Error {
  override name = 'FeedInstallError';
}

const POLL_MS = 400;
const WAIT_MS = 30_000;

async function settle(api: FeedInstallApi, s: InstallSession): Promise<InstallSession> {
  let cur = s;
  for (
    let waited = 0;
    cur.status === 'running' || (cur.status === 'awaiting_user' && cur.prompt?.type === 'progress');
  ) {
    if (waited >= WAIT_MS) throw new FeedInstallError('The box is taking too long to add the feed. Try again.');
    await api.sleep(POLL_MS);
    waited += POLL_MS;
    cur = await api.get(cur.id);
  }
  return cur;
}

const fail = (s: InstallSession): never => {
  throw new FeedInstallError(
    s.status === 'cancelled' ? 'Adding the feed was cancelled.' : (s.error ?? 'The feed could not be added.'),
  );
};

/** Add one feed: a new connection of the feeds app (installing the app first when needed). */
export async function addFeed(
  api: FeedInstallApi,
  o: { url: string; installed: boolean; takenLabels: readonly string[] },
): Promise<FeedInstallOutcome> {
  const label = feedLabel(o.url, o.takenLabels);
  let s = await settle(api, o.installed ? await api.addConnection(label) : await api.startInstall(label));
  if (s.status === 'error' || s.status === 'cancelled') fail(s);
  if (s.status === 'awaiting_user' && s.prompt?.type === 'form' && s.prompt.fields.some((f) => f.id === FEEDS_FIELD)) {
    try {
      s = await settle(api, await api.answer(s.id, { [FEEDS_FIELD]: o.url }));
    } catch (e) {
      // A rejected answer leaves the session waiting: drop it rather than leave it half done.
      await api.cancel(s.id).catch(() => {});
      throw e;
    }
    if (s.status === 'error' || s.status === 'cancelled') fail(s);
  }
  if (s.status === 'done') return { kind: 'done', session: s };
  return { kind: 'continue', session: s };
}
