import { createContext, useContext } from 'react';

/**
 * Whether the camera director has a flight in the air, shared with the overlays. Sigma's own
 * wheel and pinch zooms are camera animations too, so `camera.isAnimating()` cannot tell a
 * flight from a gesture; the constellation waits for flights to land before it measures.
 */
export class FlightTracker {
  private current = 0;
  private active = false;
  private readonly listeners = new Set<() => void>();

  get flying(): boolean {
    return this.active;
  }

  /** Starts a flight; returns its id for `land`. */
  start(): number {
    this.active = true;
    return ++this.current;
  }

  /** Ends flight `id` (ignored when a newer one has started) or, without an id, any flight. */
  land(id?: number): void {
    if (id !== undefined && id !== this.current) return;
    if (id === undefined) this.current++;
    const was = this.active;
    this.active = false;
    if (was || id === undefined) for (const fn of [...this.listeners]) fn();
  }

  onLand(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}

const idle = new FlightTracker();

export const FlightContext = createContext<FlightTracker>(idle);

export const useFlights = (): FlightTracker => useContext(FlightContext);
