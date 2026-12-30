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

/** The create panel (M8): start a project, or build a mood board, with optional prefill. */
export type CreateMode = 'project' | 'moodboard';
export interface CreateState {
  mode: CreateMode;
  name: string;
  query: string;
  /** Changes on every open, so a new link prefills a panel that is already open. */
  nonce: number;
}

interface MapUiState {
  /** The item open in the peek panel (with its details when already known). */
  peek: { id: string; item: MapItem | null; query?: string | undefined } | null;
  /** Ask matches (kept until the answer sheet is closed). */
  askHighlight: string[];
  /** The ask's focus cluster (its label is drawn in the accent colour). */
  askFocus: string | null;
  answer: AnswerState | null;
  searchOpen: boolean;
  searchQuery: string;
  /** Browse the current topic or return to a picked result without opening the keyboard. */
  browse: { itemId?: string } | null;
  /** Search result ids highlighted while the panel shows them. */
  searchHighlight: string[];
  /** Prefill for the ask bar ("Ask about this" from a peek). */
  askDraft: { text: string; nonce: number } | null;
  /** One-shot camera request (search result, peek "Show on map"). */
  fly: (FlyTarget & { nonce: number }) | null;
  /** The create panel, when open. */
  create: CreateState | null;
  /** A proposed project's candidates (highlighted while the create panel shows them). */
  projectHighlight: string[];

  openPeek(id: string, item?: MapItem | null, query?: string): void;
  closePeek(): void;
  setAsk(highlight: string[], focus: string | null, answer: AnswerState | null): void;
  setAnswer(answer: AnswerState | null): void;
  clearAsk(): void;
  setSearchOpen(open: boolean): void;
  browseItems(query?: string, itemId?: string): void;
  setSearchQuery(q: string): void;
  setSearchHighlight(ids: string[]): void;
  draftAsk(text: string): void;
  flyTo(target: FlyTarget): void;
  /** Marks a one-shot flight as handled (only clears the request with that nonce). */
  clearFly(nonce?: number): void;
  openCreate(mode: CreateMode, prefill?: { name?: string; query?: string }): void;
  closeCreate(): void;
  setProjectHighlight(ids: string[]): void;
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
  browse: null,
  searchHighlight: [],
  askDraft: null,
  fly: null,
  create: null,
  projectHighlight: [],
} satisfies Partial<MapUiState>;

export const useMapUi = create<MapUiState>((set) => ({
  ...initial,
  openPeek: (id, item = null, query) => set({ peek: { id, item, query }, create: null, projectHighlight: [] }),
  closePeek: () => set({ peek: null }),
  setAsk: (askHighlight, askFocus, answer) => set({ askHighlight, askFocus, answer }),
  setAnswer: (answer) => set({ answer }),
  clearAsk: () => set({ askHighlight: [], askFocus: null, answer: null }),
  setSearchOpen: (searchOpen) =>
    set(
      searchOpen
        ? { searchOpen, browse: null, create: null, projectHighlight: [] }
        : { searchOpen, browse: null, searchHighlight: [], searchQuery: '' },
    ),
  browseItems: (searchQuery = '', itemId) =>
    set({
      searchOpen: true,
      searchQuery,
      browse: itemId ? { itemId } : {},
      peek: null,
      create: null,
      projectHighlight: [],
    }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSearchHighlight: (searchHighlight) => set({ searchHighlight }),
  draftAsk: (text) => set({ askDraft: { text, nonce: ++nonce } }),
  flyTo: (target) => set({ fly: { ...target, nonce: ++nonce } }),
  clearFly: (n) => set((s) => (n === undefined || s.fly?.nonce === n ? { fly: null } : {})),
  openCreate: (mode, prefill = {}) =>
    set({
      create: { mode, name: prefill.name ?? '', query: prefill.query ?? '', nonce: ++nonce },
      searchOpen: false,
      browse: null,
      searchHighlight: [],
      searchQuery: '',
      peek: null,
      projectHighlight: [],
    }),
  closeCreate: () => set({ create: null, projectHighlight: [] }),
  setProjectHighlight: (projectHighlight) => set({ projectHighlight }),
  reset: () => set(initial),
}));

/** The ids the canvas highlights: the ask's matches win, then a proposed project's, then search's. */
export function activeHighlight(
  s: Pick<MapUiState, 'askHighlight' | 'searchHighlight' | 'searchOpen'> &
    Partial<Pick<MapUiState, 'projectHighlight'>>,
): string[] {
  if (s.askHighlight.length > 0) return s.askHighlight;
  if (s.projectHighlight && s.projectHighlight.length > 0) return s.projectHighlight;
  return s.searchOpen ? s.searchHighlight : [];
}
