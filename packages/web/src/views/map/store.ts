import type { MapItem } from '@opentruffle/shared';
import { create } from 'zustand';
import type { AnswerState } from './answer';

/**
 * Transient Map UI state. The view (All time / Now) and the breadcrumb focus live in the URL
 * (`/map?view=now&c=<cluster>`), so back and forward walk the breadcrumb; everything here resets
 * when the Map is left.
 */

/** Cluster flights go through the URL (the breadcrumb focus); items fly directly. */
export type FlyTarget = { kind: 'item'; id: string; x: number; y: number };

interface MapUiState {
  /** The item open in the peek panel (with its details when already known). */
  peek: { id: string; item: MapItem | null } | null;
  /** Ask matches (kept until the answer sheet is closed). */
  askHighlight: string[];
  /** The ask's focus cluster (its label is drawn in the accent colour). */
  askFocus: string | null;
  answer: AnswerState | null;
  searchOpen: boolean;
  searchQuery: string;
  /** Search result ids highlighted while the panel shows them. */
  searchHighlight: string[];
  /** Prefill for the ask bar ("Ask about this" from a peek). */
  askDraft: { text: string; nonce: number } | null;
  /** One-shot camera request (search result, peek "Show on map"). */
  fly: (FlyTarget & { nonce: number }) | null;

  openPeek(id: string, item?: MapItem | null): void;
  closePeek(): void;
  setAsk(highlight: string[], focus: string | null, answer: AnswerState | null): void;
  setAnswer(answer: AnswerState | null): void;
  clearAsk(): void;
  setSearchOpen(open: boolean): void;
  setSearchQuery(q: string): void;
  setSearchHighlight(ids: string[]): void;
  draftAsk(text: string): void;
  flyTo(target: FlyTarget): void;
  /** Marks a one-shot flight as handled (only clears the request with that nonce). */
  clearFly(nonce?: number): void;
  reset(): void;
}

let nonce = 0;

const initial = {
  peek: null,
  askHighlight: [],
  askFocus: null,
  answer: null,
  searchOpen: false,
  searchQuery: '',
  searchHighlight: [],
  askDraft: null,
  fly: null,
} satisfies Partial<MapUiState>;

export const useMapUi = create<MapUiState>((set) => ({
  ...initial,
  openPeek: (id, item = null) => set({ peek: { id, item } }),
  closePeek: () => set({ peek: null }),
  setAsk: (askHighlight, askFocus, answer) => set({ askHighlight, askFocus, answer }),
  setAnswer: (answer) => set({ answer }),
  clearAsk: () => set({ askHighlight: [], askFocus: null, answer: null }),
  setSearchOpen: (searchOpen) =>
    set(searchOpen ? { searchOpen } : { searchOpen, searchHighlight: [], searchQuery: '' }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSearchHighlight: (searchHighlight) => set({ searchHighlight }),
  draftAsk: (text) => set({ askDraft: { text, nonce: ++nonce } }),
  flyTo: (target) => set({ fly: { ...target, nonce: ++nonce } }),
  clearFly: (n) => set((s) => (n === undefined || s.fly?.nonce === n ? { fly: null } : {})),
  reset: () => set(initial),
}));

/** The ids the canvas highlights: the ask's matches win over the search panel's. */
export function activeHighlight(s: Pick<MapUiState, 'askHighlight' | 'searchHighlight' | 'searchOpen'>): string[] {
  if (s.askHighlight.length > 0) return s.askHighlight;
  return s.searchOpen ? s.searchHighlight : [];
}
