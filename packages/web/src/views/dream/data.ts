import type { DreamDetail, DreamStatus, Lesson, RouteResponse } from '@opentruffle/shared';
import { type QueryClient, useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { qk } from '../../lib/query';
import { errorMessage, toast } from '../../lib/toast';
import { adaptersServe, DEFERRED_SWITCH, isInProgress } from './format';

/** Queries and mutations over the Dream routes (§3.4 Dream). */

export type DreamsOverview = RouteResponse<'GET /dreams'>;
export interface PendingLessons {
  lessons: Lesson[];
}

export const dk = {
  all: qk.dreamAll,
  overview: qk.dreamOverview,
  detail: qk.dreamDetail,
  pending: qk.dreamPending,
  settings: qk.dreamSettings,
};

/** While a dream runs, poll as a backstop for missed progress events (the stream may drop). */
const IN_PROGRESS_POLL_MS = 60_000;

export function useDreams() {
  return useQuery({
    queryKey: dk.overview,
    queryFn: ({ signal }) => api.call('GET /dreams', { signal }),
    refetchInterval: (q) =>
      !q.state.error && isInProgress((q.state.data as DreamsOverview | undefined)?.status.current?.status)
        ? IN_PROGRESS_POLL_MS
        : false,
  });
}

export function useDreamDetail(id: string | null) {
  return useQuery({
    queryKey: dk.detail(id ?? ''),
    enabled: !!id,
    queryFn: ({ signal }) => api.call('GET /dreams/:id', { params: { id: id! }, signal }),
  });
}

export function usePendingLessons(enabled: boolean) {
  return useQuery({
    queryKey: dk.pending,
    enabled,
    queryFn: async ({ signal }): Promise<PendingLessons> => {
      const { lessons } = await api.call('GET /dreams/pending-lessons', { signal });
      return { lessons: [...lessons].sort((a, b) => a.created_at - b.created_at) };
    },
  });
}

export function useDreamSettings() {
  return useQuery({
    queryKey: dk.settings,
    queryFn: ({ signal }) => api.call('GET /dreams/settings', { signal }),
    staleTime: 5 * 60_000,
  });
}

// ---------------------------------------------------------------------------
// Cache patches (exported for tests)
// ---------------------------------------------------------------------------

/** Replace a lesson wherever it is cached: every loaded dream detail and tonight's list. */
export function patchLesson(qc: QueryClient, lesson: Pick<Lesson, 'id'> & Partial<Lesson>): void {
  const merge = (l: Lesson): Lesson => (l.id === lesson.id ? { ...l, ...lesson } : l);
  for (const [key, d] of qc.getQueriesData<DreamDetail>({ queryKey: ['dream', 'detail'] })) {
    if (d?.lessons.some((l) => l.id === lesson.id))
      qc.setQueryData<DreamDetail>(key, { ...d, lessons: d.lessons.map(merge) });
  }
  qc.setQueryData<PendingLessons>(dk.pending, (d) =>
    d?.lessons.some((l) => l.id === lesson.id) ? { lessons: d.lessons.map(merge) } : d,
  );
}

/** The current `rejected` flag of a cached lesson (undefined when not cached). */
export function cachedLessonRejected(qc: QueryClient, id: string): boolean | undefined {
  for (const [, d] of qc.getQueriesData<DreamDetail>({ queryKey: ['dream', 'detail'] })) {
    const l = d?.lessons.find((x) => x.id === id);
    if (l) return l.rejected;
  }
  return qc.getQueryData<PendingLessons>(dk.pending)?.lessons.find((l) => l.id === id)?.rejected;
}

/** Mutations answer with the fresh `DreamStatus`; adopt it without waiting for a refetch. */
export function setStatus(qc: QueryClient, status: DreamStatus): void {
  qc.setQueryData<DreamsOverview>(dk.overview, (d) => (d ? { ...d, status } : d));
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

const LESSON_MUTATION = ['dream', 'lesson'] as const;
type LessonToggle = { id: string; reject: boolean };

/** Reject or restore a lesson, optimistically (§1.4 L15). */
export function useLessonToggle() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: LESSON_MUTATION,
    mutationFn: ({ id, reject }: LessonToggle) =>
      api.call(reject ? 'POST /lessons/:id/reject' : 'POST /lessons/:id/restore', { params: { id } }),
    onMutate: ({ id, reject }) => {
      const before = cachedLessonRejected(qc, id);
      patchLesson(qc, { id, rejected: reject });
      return { before };
    },
    onError: (e, { id, reject }, ctx) => {
      patchLesson(qc, { id, rejected: ctx?.before ?? !reject });
      toast.error(reject ? 'Could not reject the lesson' : 'Could not restore the lesson', { body: errorMessage(e) });
    },
    onSuccess: async (lesson) => {
      patchLesson(qc, lesson);
      // Tonight's lessons feed the "gathered for the next dream" count.
      if (lesson.dream_id === null) await qc.invalidateQueries({ queryKey: dk.overview });
    },
  });
}

/** Ids of lessons with a reject/restore request in flight (several rows can be toggled at once). */
export function usePendingLessonIds(): ReadonlySet<string> {
  const ids = useMutationState({
    filters: { mutationKey: LESSON_MUTATION, status: 'pending' },
    select: (m) => (m.state.variables as LessonToggle | undefined)?.id ?? '',
  });
  return new Set(ids.filter(Boolean));
}

/** How often, and for how long, the gallery checks that a rollback or reset has landed. */
export const ACTIVATE_POLL_MS = 1_000;
export const ACTIVATE_POLL_LIMIT_MS = 120_000;

let activationGen = 0;

/** Cancel any in-flight `awaitActivation` polling loop (called on sign-out or when a new switch starts). */
export function cancelActivationPolling(): void {
  activationGen += 1;
}

/**
 * Refetch the Dream overview until the box reports `adapterId` (null: the base model) as active.
 * Activation runs in the background after the 202 (an instant swap of adapter scales, or a core
 * restart of about a minute) and emits no event, so the refetch right after the request can land
 * first and leave the gallery marking the old adapter active. Stops early when superseded by a
 * newer activation, aborted, errored, when adapters do not serve in the current profile, or when
 * nothing shows the overview any more. Exported for tests.
 */
export async function awaitActivation(
  qc: QueryClient,
  adapterId: string | null,
  o: { intervalMs?: number; limitMs?: number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {},
): Promise<boolean> {
  const gen = ++activationGen;
  const interval = o.intervalMs ?? ACTIVATE_POLL_MS;
  const until = Date.now() + (o.limitMs ?? ACTIVATE_POLL_LIMIT_MS);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const stale = () => gen !== activationGen || !!o.signal?.aborted;
  const current = () => qc.getQueryData<DreamsOverview>(dk.overview);
  const landed = () => current()?.status.active_adapter_id === adapterId;
  const initialMode = current()?.status.mode;
  if (initialMode && !adaptersServe(initialMode)) return false;
  while (!landed()) {
    if (stale()) return false;
    if (Date.now() >= until) return false;
    if ((qc.getQueryCache().find({ queryKey: dk.overview, exact: true })?.getObserversCount() ?? 0) === 0) return false;
    await sleep(interval);
    if (stale()) return false;
    try {
      await qc.refetchQueries({ queryKey: dk.overview, exact: true }, { throwOnError: true });
    } catch {
      return false;
    }
    if (stale()) return false;
    const entry = qc.getQueryCache().find({ queryKey: dk.overview, exact: true });
    if (entry?.state.error) return false;
    const mode = (entry?.state.data as DreamsOverview | undefined)?.status.mode;
    if (mode && !adaptersServe(mode)) return false;
  }
  if (stale()) return false;
  // The adapters' statuses (active, previous, retired) changed with it.
  await qc.invalidateQueries({ queryKey: dk.all });
  return true;
}

/** Roll back to an adapter, or reset to the base model with `null` (§1.4 L19). */
export function useActivateAdapter() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (adapterId: string | null) =>
      adapterId === null
        ? api.call('POST /adapters/reset')
        : api.call('POST /adapters/:id/activate', { params: { id: adapterId } }),
    onSuccess: async (status, adapterId) => {
      setStatus(qc, status);
      const serves = adaptersServe(status.mode);
      toast.success(adapterId === null ? 'Back to the base model' : 'Rolled back', {
        // Under Turbo/Max the engine serves the bare model: nothing restarts until Standard.
        body: serves ? 'I’m restarting with it now. This takes about a minute.' : DEFERRED_SWITCH,
      });
      await qc.invalidateQueries({ queryKey: dk.all });
      if (serves && status.active_adapter_id !== adapterId) void awaitActivation(qc, adapterId);
    },
    onError: (e, adapterId) =>
      toast.error(adapterId === null ? 'Could not reset to the base model' : 'Could not roll back', {
        body: errorMessage(e),
      }),
  });
}

export function useRunNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.call('POST /dreams/run-now'),
    onSuccess: async (status) => {
      setStatus(qc, status);
      await qc.invalidateQueries({ queryKey: dk.overview });
    },
    onError: (e) => toast.error('Could not start dreaming', { body: errorMessage(e) }),
  });
}

export function useWake() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.call('POST /dreams/wake'),
    onSuccess: async (status) => {
      setStatus(qc, status);
      await qc.invalidateQueries({ queryKey: dk.all });
    },
    onError: (e) => toast.error('Could not wake up', { body: errorMessage(e) }),
  });
}
