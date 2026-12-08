import { create } from 'zustand';

/** Convo-local UI state shared between the list, the composer and message actions. */
interface ConvoUi {
  /** Node the next message replies to, per thread. */
  replyTo: Record<number, number | undefined>;
  /** A node the list should scroll to and flash (search hit, citation, push link). */
  jump: { threadId: number; nodeId: number; seq: number } | null;
  setReplyTo(threadId: number, nodeId: number | undefined): void;
  jumpTo(threadId: number, nodeId: number): void;
  clearJump(): void;
  reset(): void;
}

let seq = 0;

export const useConvoUi = create<ConvoUi>((set) => ({
  replyTo: {},
  jump: null,
  setReplyTo: (threadId, nodeId) => set((s) => ({ replyTo: { ...s.replyTo, [threadId]: nodeId } })),
  jumpTo: (threadId, nodeId) => set({ jump: { threadId, nodeId, seq: ++seq } }),
  clearJump: () => set({ jump: null }),
  reset: () => set({ replyTo: {}, jump: null }),
}));
