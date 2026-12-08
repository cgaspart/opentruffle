import { API_PREFIX, type Approval, parseEvent } from '@opentruffle/shared';
import type { QueryClient } from '@tanstack/react-query';
import { qk } from '../../lib/query';
import { SseParser } from '../../lib/sse';

/**
 * Recover an approval's details for an approval card (H8) when they are not in the cache.
 *
 * The fallback behind `GET /approvals/:id` (useCardApproval tries the route first): for a core
 * that predates the route, the details exist on the client only once `approval.created` /
 * `approval.decided` has been seen. After a reload without a saved event cursor, on a new device,
 * or after a gap the stream did not replay, the card would otherwise stay "blind" (Reject only).
 * The server persists those events
 * and replays them on `GET /events?since=` (§3.4 Events), so this opens a short-lived replay
 * filtered to approval events, caches every approval it sees, and closes once the backlog has
 * drained (no frame for `quietMs`) or `timeoutMs` passes.
 */

export interface ReplayOptions {
  fetch?: typeof globalThis.fetch;
  /** The backlog arrives as one burst; this much silence after it means it is over. */
  quietMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const TYPES = 'approval.created,approval.decided';

/** Write a replayed approval to the cache without undoing a newer decision already there. */
function remember(qc: QueryClient, a: Approval): void {
  const cur = qc.getQueryData<Approval>(qk.approval(a.id));
  if (cur && cur.state !== 'pending' && a.state === 'pending') return;
  qc.setQueryData(qk.approval(a.id), a);
}

/**
 * Replay approval events and return the approval with `id`, or null when the server no longer
 * has them (or the replay failed). Every approval seen is cached, so other cards benefit too.
 */
export async function replayApproval(qc: QueryClient, id: string, o: ReplayOptions = {}): Promise<Approval | null> {
  const doFetch = o.fetch ?? globalThis.fetch.bind(globalThis);
  const quietMs = o.quietMs ?? 700;
  const timeoutMs = o.timeoutMs ?? 10_000;
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  o.signal?.addEventListener('abort', abort, { once: true });
  let quiet: ReturnType<typeof setTimeout> | null = null;
  const deadline = setTimeout(abort, timeoutMs);
  const touch = () => {
    if (quiet) clearTimeout(quiet);
    quiet = setTimeout(abort, quietMs);
  };
  let found: Approval | null = null;
  try {
    const res = await doFetch(`${API_PREFIX}/events?since=0&types=${encodeURIComponent(TYPES)}`, {
      headers: { accept: 'text/event-stream' },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const parser = new SseParser((m) => {
      if (m.event !== 'approval.created' && m.event !== 'approval.decided') return;
      try {
        const ev = parseEvent({ seq: Number(m.id ?? 0), ts: Date.now(), type: m.event, payload: JSON.parse(m.data) });
        const a = (ev.payload as { approval: Approval }).approval;
        remember(qc, a);
        if (a.id === id) found = qc.getQueryData<Approval>(qk.approval(id)) ?? a;
      } catch {
        // A frame from a newer server or with drifted data: skip it, keep reading.
      }
    });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    touch();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      touch();
      parser.push(value);
    }
    parser.end();
  } catch {
    // Aborted (backlog drained, timed out or unmounted) or offline: report what was found.
  } finally {
    clearTimeout(deadline);
    if (quiet) clearTimeout(quiet);
    o.signal?.removeEventListener('abort', abort);
    ctrl.abort();
  }
  return found;
}
