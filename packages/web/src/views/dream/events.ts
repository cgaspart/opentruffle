import type { BusEvent, DreamPhase, EventPayload } from '@opentruffle/shared';
import type { QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { hub } from '../../lib/events';
import { type DreamsOverview, dk } from './data';
import { advanceStatus, isActiveRun } from './format';

/**
 * Live Dream state from the app-wide event stream (§3.4 `dream.progress`, `dream.finished`).
 * Progress lines are kept in a small store so the blurred "Thinking through…" stream survives
 * leaving and re-opening the Dream tab; the status snapshot in the query cache is patched so the
 * phase and percentage move without refetching.
 */

/** Lines kept per dream; the view shows the last few, blurring older ones. */
export const MAX_LINES = 24;

export interface ProgressLine {
  /** Stable key for list rendering (monotonic per dream). */
  key: number;
  text: string;
  phase: DreamPhase;
  at: number;
}

export interface DreamProgressState {
  dreamId: string | null;
  phase: DreamPhase | null;
  pct: number | null;
  lines: ProgressLine[];
  apply(p: EventPayload<'dream.progress'>, at?: number): void;
  finish(dreamId: string): void;
  reset(): void;
}

let nextKey = 1;

export const useDreamProgress = create<DreamProgressState>((set) => ({
  dreamId: null,
  phase: null,
  pct: null,
  lines: [],
  apply: (p, at = Date.now()) =>
    set((s) => {
      const same = s.dreamId === p.dream_id;
      const prev = same ? s.lines : [];
      const text = p.line?.trim();
      // The trainer repeats its last line with each percentage tick; keep one copy.
      const lines =
        text && prev[prev.length - 1]?.text !== text
          ? [...prev, { key: nextKey++, text, phase: p.phase, at }].slice(-MAX_LINES)
          : prev;
      return { dreamId: p.dream_id, phase: p.phase, pct: p.pct, lines };
    }),
  finish: (dreamId) => set((s) => (s.dreamId === dreamId ? { dreamId: null, phase: null, pct: null, lines: [] } : s)),
  reset: () => set({ dreamId: null, phase: null, pct: null, lines: [] }),
}));

/**
 * The progress to show for a running dream: the live stream when it belongs to this dream (it is
 * newer than any snapshot), otherwise the status snapshot without lines.
 */
export function liveProgress(
  live: Pick<DreamProgressState, 'dreamId' | 'phase' | 'pct' | 'lines'>,
  dreamId: string,
  snapshot: { phase: DreamPhase | null; pct: number | null },
): { phase: DreamPhase | null; pct: number | null; lines: readonly ProgressLine[] } {
  if (live.dreamId !== dreamId) return { phase: snapshot.phase, pct: snapshot.pct, lines: [] };
  return { phase: live.phase ?? snapshot.phase, pct: live.pct ?? snapshot.pct, lines: live.lines };
}

/**
 * Refetch the status snapshot without piling up requests: progress ticks can arrive faster than
 * GET /dreams answers, and cancelling the running fetch on every tick would never let it land.
 */
function refreshOverview(qc: QueryClient): void {
  if (qc.isFetching({ queryKey: dk.overview, exact: true }) > 0) return;
  void qc.invalidateQueries({ queryKey: dk.overview, exact: true }, { cancelRefetch: false });
}

/** Apply one Dream event to the caches and the progress store. Exported for tests. */
export function applyDreamEvent(qc: QueryClient, e: BusEvent, at = Date.now()): void {
  if (e.type === 'dream.progress') {
    const p = e.payload;
    const overview = qc.getQueryData<DreamsOverview>(dk.overview);
    const cur = overview?.status.current;
    const isCurrent = !!cur && cur.id === p.dream_id;
    const known = isCurrent ? cur : overview?.dreams.find((d) => d.id === p.dream_id);
    // A night that has already ended (`restoring` after Wake, `summarising` after the gate, or a
    // replayed burst): the server's final status stands, and its lines would only replace the
    // stream of a night that is still running. `dream.finished` brings the rest.
    if (known && !isActiveRun(known.status)) return;
    useDreamProgress.getState().apply(p, at);
    if (!overview) return;
    if (!cur || !isCurrent) {
      // A dream we have not seen yet (run-now from another device, the nightly start).
      refreshOverview(qc);
      return;
    }
    // Phases only move a running night forward (never back from evaluating, never out of an end).
    const status = advanceStatus(cur.status, p.phase);
    qc.setQueryData<DreamsOverview>(dk.overview, {
      ...overview,
      status: {
        ...overview.status,
        phase: p.phase,
        pct: p.pct,
        current: status === cur.status ? cur : { ...cur, status },
      },
      dreams:
        status === cur.status
          ? overview.dreams
          : overview.dreams.map((d) => (d.id === p.dream_id ? { ...d, status } : d)),
    });
    // A new stage of the night (training stops the core and sets `back_by`): take the full snapshot.
    if (status !== cur.status) refreshOverview(qc);
    return;
  }
  if (e.type === 'dream.finished') {
    const p = e.payload;
    useDreamProgress.getState().finish(p.dream_id);
    const overview = qc.getQueryData<DreamsOverview>(dk.overview);
    if (overview) {
      const patch = { status: p.status, ...(p.summary !== undefined ? { summary: p.summary } : {}) };
      qc.setQueryData<DreamsOverview>(dk.overview, {
        ...overview,
        status: {
          ...overview.status,
          phase: overview.status.current?.id === p.dream_id ? null : overview.status.phase,
          pct: overview.status.current?.id === p.dream_id ? null : overview.status.pct,
          current:
            overview.status.current?.id === p.dream_id
              ? { ...overview.status.current, ...patch }
              : overview.status.current,
        },
        dreams: overview.dreams.map((d) => (d.id === p.dream_id ? { ...d, ...patch } : d)),
      });
    }
    // Adapters, palettes, evals and the lesson lists all change at the end of a night.
    void qc.invalidateQueries({ queryKey: dk.all });
  }
}

let unsubscribe: (() => void) | null = null;

/**
 * Listen to the app-wide hub for Dream events (idempotent). Started when the Dream route module
 * loads, so progress lines accumulate even while another screen is open.
 */
export function startDreamEvents(qc: QueryClient): () => void {
  if (!unsubscribe) {
    const offProgress = hub.on('dream.progress', (e) => applyDreamEvent(qc, e));
    const offFinished = hub.on('dream.finished', (e) => applyDreamEvent(qc, e));
    unsubscribe = () => {
      offProgress();
      offFinished();
      unsubscribe = null;
    };
  }
  return unsubscribe;
}
