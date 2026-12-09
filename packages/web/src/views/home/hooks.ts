import { useEffect, useState } from 'react';
import { create } from 'zustand';

/** Current time, re-read every `intervalMs` while `enabled` (countdowns, live progress). */
export function useNow(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, enabled]);
  return now;
}

interface ImageConsent {
  /** Hosts the person allowed images from during this session. */
  hosts: readonly string[];
  allow(host: string): void;
  reset(): void;
}

/**
 * Remote images on cards load only after the person asks (see links.ts `classifyImage`). One
 * "Show" covers the rest of the session for that host, never longer: nothing is persisted.
 */
export const useImageConsent = create<ImageConsent>((set) => ({
  hosts: [],
  allow: (host) => set((s) => (s.hosts.includes(host) ? s : { hosts: [...s.hosts, host] })),
  reset: () => set({ hosts: [] }),
}));
