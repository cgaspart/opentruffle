import { create } from 'zustand';

export type ToastTone = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  title: string;
  body?: string;
  tone: ToastTone;
  /** In-app path opened when the toast is activated. */
  link?: string;
  action?: { label: string; run: () => void };
  /** Milliseconds on screen; `Infinity` keeps it until dismissed. */
  ttl: number;
}

interface ToastState {
  toasts: Toast[];
  push(t: Omit<Toast, 'id' | 'ttl' | 'tone'> & { tone?: ToastTone; ttl?: number }): number;
  dismiss(id: number): void;
  /** Drop every toast (sign-out: they can quote replies and notifications). */
  clear(): void;
}

let nextId = 1;

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (t) => {
    const id = nextId++;
    const toast: Toast = { tone: 'info', ttl: t.tone === 'error' ? 8000 : 5000, ...t, id };
    set((s) => ({ toasts: [...s.toasts.slice(-3), toast] }));
    return id;
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  clear: () => set({ toasts: [] }),
}));

export const toast = {
  info: (title: string, o: Partial<Pick<Toast, 'body' | 'link' | 'action' | 'ttl'>> = {}) =>
    useToastStore.getState().push({ title, ...o }),
  success: (title: string, o: Partial<Pick<Toast, 'body' | 'link' | 'action' | 'ttl'>> = {}) =>
    useToastStore.getState().push({ title, tone: 'success', ...o }),
  error: (title: string, o: Partial<Pick<Toast, 'body' | 'link' | 'action' | 'ttl'>> = {}) =>
    useToastStore.getState().push({ title, tone: 'error', ...o }),
};

/** Human-readable message for any thrown value. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  return 'Something went wrong.';
}
