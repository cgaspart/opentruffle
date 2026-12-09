import type { AmbientState, RunStatus } from '@opentruffle/shared';
import { create } from 'zustand';
import type { StreamStatus } from './sse';

/**
 * Zustand stores for state that is not server cache: streaming buffers (patched per token, so
 * kept out of the Query cache), run status per thread, connection state and shell UI.
 */

export type DeltaChannel = 'text' | 'thinking' | 'tool_args' | 'progress';

export interface StreamBuffer {
  text: string;
  thinking: string;
  tool_args: string;
  /** Latest `ToolCtx.progress` message; replaces rather than appends. */
  progress: string;
}

const EMPTY: StreamBuffer = { text: '', thinking: '', tool_args: '', progress: '' };

interface StreamState {
  buffers: Record<number, StreamBuffer>;
  append(nodeId: number, channel: DeltaChannel, delta: string): void;
  clear(nodeId: number): void;
  clearAll(): void;
}

export const useStreamStore = create<StreamState>((set) => ({
  buffers: {},
  append: (nodeId, channel, delta) =>
    set((s) => {
      const cur = s.buffers[nodeId] ?? EMPTY;
      const next = { ...cur, [channel]: channel === 'progress' ? delta : cur[channel] + delta };
      return { buffers: { ...s.buffers, [nodeId]: next } };
    }),
  clear: (nodeId) =>
    set((s) => {
      if (!(nodeId in s.buffers)) return s;
      const { [nodeId]: _, ...rest } = s.buffers;
      return { buffers: rest };
    }),
  clearAll: () => set({ buffers: {} }),
}));

export const useStreamBuffer = (nodeId: number): StreamBuffer | undefined => useStreamStore((s) => s.buffers[nodeId]);

export interface ThreadRun {
  runId: string;
  status: RunStatus;
  error: string | null;
}

/** Statuses during which the composer offers queue/steer and Interrupt. */
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running', 'interaction_required'];
export const isActiveRun = (r: ThreadRun | undefined): boolean => !!r && ACTIVE_RUN_STATUSES.includes(r.status);

interface RunState {
  byThread: Record<number, ThreadRun>;
  /** Run ids whose terminal `run.status` has been seen (bounded, oldest dropped first). */
  finished: readonly string[];
  setRun(threadId: number, run: ThreadRun): void;
  /**
   * `POST /threads/:id/messages` answered with `run_id`. Mark it queued unless the stream got
   * there first: the run is already known, it already finished (a run that fails at once can
   * report its terminal status before the POST response arrives), or another run is active.
   */
  noteQueued(threadId: number, runId: string): void;
  /** Seed from `Thread.running` when no event has been seen for the thread. */
  seed(threadId: number, running: boolean): void;
  reset(): void;
}

const MAX_FINISHED = 200;
const TERMINAL: readonly RunStatus[] = ['ok', 'error', 'interrupted', 'timeout', 'fence_lost'];
export const isTerminalRunStatus = (s: RunStatus): boolean => TERMINAL.includes(s);

export const useRunStore = create<RunState>((set) => ({
  byThread: {},
  finished: [],
  setRun: (threadId, run) =>
    set((s) => {
      const finished =
        isTerminalRunStatus(run.status) && run.runId !== '' && !s.finished.includes(run.runId)
          ? [...s.finished.slice(-(MAX_FINISHED - 1)), run.runId]
          : s.finished;
      const cur = s.byThread[threadId];
      // A finished earlier run must not clobber a newer active one (queue mode starts the next
      // run right after the previous one ends; events can interleave). A seeded entry
      // (`runId === ''`, from `Thread.running`) is only a placeholder: any real run replaces it.
      if (cur && cur.runId !== '' && cur.runId !== run.runId && isActiveRun(cur) && !isActiveRun(run)) {
        return finished === s.finished ? s : { finished };
      }
      return { byThread: { ...s.byThread, [threadId]: run }, finished };
    }),
  noteQueued: (threadId, runId) =>
    set((s) => {
      const cur = s.byThread[threadId];
      if (s.finished.includes(runId)) return s;
      if (cur && (cur.runId === runId || isActiveRun(cur))) return s;
      return { byThread: { ...s.byThread, [threadId]: { runId, status: 'queued', error: null } } };
    }),
  seed: (threadId, running) =>
    set((s) => {
      const cur = s.byThread[threadId];
      if (cur && cur.runId !== '') return s;
      if (!running && !cur) return s;
      return {
        byThread: { ...s.byThread, [threadId]: { runId: '', status: running ? 'running' : 'ok', error: null } },
      };
    }),
  reset: () => set({ byThread: {}, finished: [] }),
}));

export type Mood = 'idle' | 'thinking' | 'listening' | 'attention';

interface ConnectionState {
  stream: StreamStatus;
  online: boolean;
  ambient: AmbientState | null;
  setStream(s: StreamStatus): void;
  setOnline(o: boolean): void;
  setAmbient(a: AmbientState | null): void;
}

export const useConnectionStore = create<ConnectionState>((set) => ({
  stream: 'idle',
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  ambient: null,
  setStream: (stream) => set({ stream }),
  setOnline: (online) => set({ online }),
  setAmbient: (ambient) => set({ ambient }),
}));

interface UiState {
  quickMenuOpen: boolean;
  searchOpen: boolean;
  drawerOpen: boolean;
  memoryDialogOpen: boolean;
  /** The thread currently on screen (presence pings, unread bookkeeping). */
  viewingThreadId: number | null;
  listening: boolean;
  /**
   * Height in px of the notice stacked above the bottom bar until it is dismissed (the install
   * hint), with its gap; 0 without one. Views keep this much more room clear above the bar.
   */
  barNotice: number;
  setBarNotice(px: number): void;
  setQuickMenu(o: boolean): void;
  setSearch(o: boolean): void;
  setDrawer(o: boolean): void;
  setMemoryDialog(o: boolean): void;
  setViewingThread(id: number | null): void;
  setListening(l: boolean): void;
}

export const useUiStore = create<UiState>((set) => ({
  quickMenuOpen: false,
  searchOpen: false,
  drawerOpen: false,
  memoryDialogOpen: false,
  viewingThreadId: null,
  listening: false,
  barNotice: 0,
  setBarNotice: (barNotice) => set({ barNotice }),
  setQuickMenu: (quickMenuOpen) => set({ quickMenuOpen }),
  setSearch: (searchOpen) => set({ searchOpen, quickMenuOpen: false }),
  setDrawer: (drawerOpen) => set({ drawerOpen }),
  setMemoryDialog: (memoryDialogOpen) => set({ memoryDialogOpen, quickMenuOpen: false }),
  setViewingThread: (viewingThreadId) => set({ viewingThreadId }),
  setListening: (listening) => set({ listening }),
}));

/** Canvas mood: listening beats attention beats thinking. */
export function useMood(): Mood {
  const listening = useUiStore((s) => s.listening);
  const anyRunning = useRunStore((s) => Object.values(s.byThread).some((r) => r.status === 'running'));
  const attention = useRunStore((s) => Object.values(s.byThread).some((r) => r.status === 'interaction_required'));
  if (listening) return 'listening';
  if (attention) return 'attention';
  if (anyRunning) return 'thinking';
  return 'idle';
}
