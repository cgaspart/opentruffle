/**
 * Resource lock manager for background server tasks (docs/server-tasks.md).
 *
 * Serializes conflicting host mutations (package manager, specific systemd service,
 * specific target file, Tailscale state, active engine) while allowing unrelated
 * reads and downloads to run concurrently. Acquires multi-key locks in sorted order
 * to avoid deadlocks and respects AbortSignal so Stop releases waiters immediately.
 */

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

export class ResourceLockManager {
  private readonly held = new Set<string>();
  private readonly queues = new Map<string, Waiter[]>();

  private acquireOne(key: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted waiting for lock'));
    }
    if (!this.held.has(key)) {
      this.held.add(key);
      return Promise.resolve(() => this.releaseOne(key));
    }
    return new Promise<() => void>((resolve, reject) => {
      const q = this.queues.get(key) ?? [];
      const waiter: Waiter = {
        resolve: () => {
          waiter.cleanup?.();
          resolve(() => this.releaseOne(key));
        },
        reject: (err) => {
          waiter.cleanup?.();
          reject(err);
        },
      };
      if (signal) {
        const onAbort = () => {
          const list = this.queues.get(key);
          if (list) {
            const idx = list.indexOf(waiter);
            if (idx >= 0) list.splice(idx, 1);
            if (list.length === 0) this.queues.delete(key);
          }
          waiter.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted waiting for lock'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      q.push(waiter);
      this.queues.set(key, q);
    });
  }

  private releaseOne(key: string): void {
    const q = this.queues.get(key);
    if (q && q.length > 0) {
      const next = q.shift()!;
      if (q.length === 0) this.queues.delete(key);
      next.resolve();
      return;
    }
    this.held.delete(key);
  }

  /** Acquire all `keys` in canonical sorted order, run `fn`, and release in reverse order. */
  async withLocks<T>(keys: readonly string[], fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const sorted = [...new Set(keys)].sort();
    const releases: (() => void)[] = [];
    try {
      for (const key of sorted) {
        releases.push(await this.acquireOne(key, signal));
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]!();
      }
    }
  }

  isLocked(key: string): boolean {
    return this.held.has(key);
  }
}
