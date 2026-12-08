import type { BusEvent, DreamDetail } from '@opentruffle/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hub } from '../../src/lib/events.ts';
import {
  cachedLessonRejected,
  type DreamsOverview,
  dk,
  type PendingLessons,
  patchLesson,
  setStatus,
} from '../../src/views/dream/data.ts';
import {
  applyDreamEvent,
  liveProgress,
  MAX_LINES,
  startDreamEvents,
  useDreamProgress,
} from '../../src/views/dream/events.ts';
import { dream, dreamWorld, lesson, status } from './seed.ts';

const ev = <T extends BusEvent['type']>(type: T, payload: Extract<BusEvent, { type: T }>['payload'], seq = 1) =>
  ({ seq, ts: 0, type, payload }) as BusEvent;

function overview(): DreamsOverview {
  const w = dreamWorld(new Date(2026, 11, 8, 12).getTime());
  const current = dream({ id: 'dr6', night: '2026-12-08', status: 'generating', adapter_id: null });
  return {
    status: { ...w.status, current, phase: 'generating', pct: 3 },
    dreams: [...w.dreams, current],
    adapters: w.adapters,
  };
}

const isStale = (qc: QueryClient, key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;

describe('lesson cache patches', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient();
    const w = dreamWorld();
    const detail = (id: string): DreamDetail => ({
      dream: w.dreams.find((d) => d.id === id)!,
      lessons: w.lessons.filter((l) => l.dream_id === id),
      adapter: null,
      parent_adapter: null,
    });
    qc.setQueryData(dk.detail('dr1'), detail('dr1'));
    qc.setQueryData(dk.detail('dr2'), detail('dr2'));
    qc.setQueryData<PendingLessons>(dk.pending, { lessons: w.lessons.filter((l) => l.dream_id === null) });
  });

  it('patches the lesson in whichever cache holds it', () => {
    const before = qc.getQueryData<DreamDetail>(dk.detail('dr2'));
    patchLesson(qc, { id: 'ls1', rejected: true });
    expect(qc.getQueryData<DreamDetail>(dk.detail('dr1'))?.lessons.find((l) => l.id === 'ls1')?.rejected).toBe(true);
    // Untouched caches keep their identity (no needless re-renders).
    expect(qc.getQueryData<DreamDetail>(dk.detail('dr2'))).toBe(before);
    patchLesson(qc, lesson({ id: 'pl2', rejected: true, text: 'server copy' }));
    const pl2 = qc.getQueryData<PendingLessons>(dk.pending)?.lessons.find((l) => l.id === 'pl2');
    expect(pl2?.rejected).toBe(true);
    expect(pl2?.text).toBe('server copy');
  });

  it('reads the cached rejected flag', () => {
    expect(cachedLessonRejected(qc, 'ls3')).toBe(false);
    patchLesson(qc, { id: 'ls3', rejected: true });
    expect(cachedLessonRejected(qc, 'ls3')).toBe(true);
    expect(cachedLessonRejected(qc, 'pl1')).toBe(false);
    expect(cachedLessonRejected(qc, 'nope')).toBeUndefined();
  });

  it('adopts a fresh status', () => {
    qc.setQueryData(dk.overview, overview());
    setStatus(qc, status({ active_adapter_id: null }));
    expect(qc.getQueryData<DreamsOverview>(dk.overview)?.status.active_adapter_id).toBeNull();
    const empty = new QueryClient();
    setStatus(empty, status());
    expect(empty.getQueryData(dk.overview)).toBeUndefined();
  });
});

describe('dream events', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient();
    useDreamProgress.getState().reset();
  });

  it('streams progress lines, skipping repeats and keeping the newest', () => {
    qc.setQueryData(dk.overview, overview());
    applyDreamEvent(
      qc,
      ev('dream.progress', { dream_id: 'dr6', phase: 'generating', pct: 5, line: 'Reading Tuesday' }),
    );
    applyDreamEvent(
      qc,
      ev('dream.progress', { dream_id: 'dr6', phase: 'generating', pct: 6, line: 'Reading Tuesday' }),
    );
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'generating', pct: 7 }));
    let s = useDreamProgress.getState();
    expect(s.lines.map((l) => l.text)).toEqual(['Reading Tuesday']);
    expect(s.pct).toBe(7);
    for (let i = 0; i < MAX_LINES + 5; i++) {
      applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'training', pct: 40, line: `step ${i}` }));
    }
    s = useDreamProgress.getState();
    expect(s.lines).toHaveLength(MAX_LINES);
    expect(s.lines.at(-1)?.text).toBe(`step ${MAX_LINES + 4}`);
    expect(new Set(s.lines.map((l) => l.key)).size).toBe(MAX_LINES);
    // A different dream starts a fresh stream.
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr7', phase: 'generating', pct: 1, line: 'New night' }));
    expect(useDreamProgress.getState().lines.map((l) => l.text)).toEqual(['New night']);
  });

  it('moves the cached status with the phase', () => {
    qc.setQueryData(dk.overview, overview());
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'teacher', pct: 31 }));
    const o = qc.getQueryData<DreamsOverview>(dk.overview)!;
    expect(o.status.phase).toBe('teacher');
    expect(o.status.pct).toBe(31);
    expect(o.status.current?.status).toBe('training');
    expect(o.dreams.find((d) => d.id === 'dr6')?.status).toBe('training');
    // Entering training changes more than the phase (back_by): refetch the snapshot.
    expect(isStale(qc, dk.overview)).toBe(true);
  });

  it('patches without refetching while the stage stays the same', () => {
    qc.setQueryData(dk.overview, overview());
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'linting', pct: 12 }));
    expect(qc.getQueryData<DreamsOverview>(dk.overview)?.status.phase).toBe('linting');
    expect(isStale(qc, dk.overview)).toBe(false);
  });

  it('refetches when a dream it does not know reports progress', () => {
    qc.setQueryData(dk.overview, overview());
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'other', phase: 'generating', pct: 1 }));
    expect(isStale(qc, dk.overview)).toBe(true);
  });

  it('does not move a night back from evaluating', () => {
    const o = overview();
    qc.setQueryData<DreamsOverview>(dk.overview, {
      ...o,
      status: { ...o.status, current: { ...o.status.current!, status: 'evaluating' } },
    });
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'converting', pct: 80 }));
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'summarising', pct: 98 }));
    const after = qc.getQueryData<DreamsOverview>(dk.overview)!;
    expect(after.status.current?.status).toBe('evaluating');
    expect(after.status.phase).toBe('summarising');
    expect(isStale(qc, dk.overview)).toBe(false);
  });

  for (const [end, phase] of [
    ['aborted', 'restoring'],
    ['promoted', 'summarising'],
    ['rejected', 'restoring'],
  ] as const) {
    it(`keeps ${end} when ${phase} progress arrives after it`, () => {
      const o = overview();
      const ended = { ...o.status.current!, status: end };
      const before: DreamsOverview = {
        ...o,
        status: { ...o.status, current: ended, phase: null, pct: null },
        dreams: o.dreams.map((d) => (d.id === 'dr6' ? ended : d)),
      };
      qc.setQueryData(dk.overview, before);
      applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase, pct: 99, line: 'Waking up' }));
      applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase, pct: 100 }));
      expect(qc.getQueryData(dk.overview)).toBe(before);
      expect(isStale(qc, dk.overview)).toBe(false);
      expect(useDreamProgress.getState().lines).toEqual([]);
    });
  }

  it('ignores a replayed burst for a night that already ended', () => {
    const before = overview();
    qc.setQueryData(dk.overview, before);
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'training', pct: 40, line: 'Tonight' }));
    const patched = qc.getQueryData(dk.overview);
    // dr2 is an older, finished night in the seed.
    const old = before.dreams.find((d) => d.id === 'dr2')!;
    expect(['promoted', 'rejected', 'skipped', 'aborted', 'failed']).toContain(old.status);
    for (let i = 0; i < 5; i++) {
      applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr2', phase: 'gating', pct: 90 + i, line: `old ${i}` }));
    }
    expect(qc.getQueryData(dk.overview)).toBe(patched);
    expect(useDreamProgress.getState().lines.map((l) => l.text)).toEqual(['Tonight']);
  });

  it('does not cancel or stack refetches while one is running', async () => {
    let calls = 0;
    let release: () => void = () => {};
    const fetched = overview();
    qc.setQueryData(dk.overview, overview());
    // An observer makes invalidation refetch, as the mounted Dream view does.
    const unsub = new QueryObserver(qc, {
      queryKey: dk.overview,
      staleTime: Number.POSITIVE_INFINITY,
      queryFn: () => {
        calls++;
        return new Promise<DreamsOverview>((resolve) => {
          release = () => resolve(fetched);
        });
      },
    }).subscribe(() => {});
    void qc.refetchQueries({ queryKey: dk.overview });
    expect(qc.isFetching({ queryKey: dk.overview })).toBe(1);
    for (let i = 0; i < 5; i++) {
      applyDreamEvent(qc, ev('dream.progress', { dream_id: `new${i}`, phase: 'generating', pct: i }));
    }
    expect(calls).toBe(1);
    release();
    await vi.waitFor(() => expect(qc.isFetching({ queryKey: dk.overview })).toBe(0));
    expect(qc.getQueryState(dk.overview)?.status).toBe('success');
    unsub();
  });

  it('finishes: patches the night, clears progress and refetches everything Dream', () => {
    qc.setQueryData(dk.overview, overview());
    qc.setQueryData<PendingLessons>(dk.pending, { lessons: [] });
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'gating', pct: 97, line: 'Weighing it up' }));
    applyDreamEvent(
      qc,
      ev('dream.finished', { dream_id: 'dr6', status: 'promoted', adapter_id: 'ad9', summary: 'I’ll be brief.' }),
    );
    const o = qc.getQueryData<DreamsOverview>(dk.overview)!;
    expect(o.status.current?.status).toBe('promoted');
    expect(o.status.current?.summary).toBe('I’ll be brief.');
    expect(o.status.phase).toBeNull();
    expect(o.dreams.find((d) => d.id === 'dr6')?.summary).toBe('I’ll be brief.');
    expect(useDreamProgress.getState().lines).toEqual([]);
    expect(isStale(qc, dk.overview)).toBe(true);
    expect(isStale(qc, dk.pending)).toBe(true);
  });

  it('a finished event for another dream keeps the current stream', () => {
    qc.setQueryData(dk.overview, overview());
    applyDreamEvent(qc, ev('dream.progress', { dream_id: 'dr6', phase: 'training', pct: 50, line: 'Still going' }));
    applyDreamEvent(qc, ev('dream.finished', { dream_id: 'dr2', status: 'aborted' }));
    expect(useDreamProgress.getState().lines.map((l) => l.text)).toEqual(['Still going']);
    expect(qc.getQueryData<DreamsOverview>(dk.overview)?.status.current?.status).toBe('training');
  });

  it('listens on the app-wide hub once', () => {
    const stop = startDreamEvents(qc);
    expect(startDreamEvents(qc)).toBe(stop);
    hub.emit(ev('dream.progress', { dream_id: 'dr6', phase: 'generating', pct: 2, line: 'From the hub' }));
    expect(useDreamProgress.getState().lines.map((l) => l.text)).toEqual(['From the hub']);
    stop();
    hub.emit(ev('dream.progress', { dream_id: 'dr6', phase: 'generating', pct: 3, line: 'Ignored' }));
    expect(useDreamProgress.getState().lines.map((l) => l.text)).toEqual(['From the hub']);
  });

  it('prefers the live stream of the same dream over the snapshot', () => {
    const snapshot = { phase: 'generating' as const, pct: 4 };
    useDreamProgress.getState().apply({ dream_id: 'dr6', phase: 'teacher', pct: 22, line: 'Remembering Tuesday' });
    const mine = liveProgress(useDreamProgress.getState(), 'dr6', snapshot);
    expect(mine.phase).toBe('teacher');
    expect(mine.pct).toBe(22);
    expect(mine.lines.map((l) => l.text)).toEqual(['Remembering Tuesday']);
    const other = liveProgress(useDreamProgress.getState(), 'dr7', snapshot);
    expect(other).toEqual({ phase: 'generating', pct: 4, lines: [] });
  });
});
