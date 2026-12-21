import { type ChatEngine, SLOTS } from '@opentruffle/shared';

/**
 * Every model call shares one GPU, so work in the background slows down a chat that is being
 * answered. `background` is the engine for such work: its calls wait while a chat is being
 * answered, and one that a chat interrupts starts again afterwards. `chat` is for everything else.
 */
export function chatFirst(engine: ChatEngine): { chat: ChatEngine; background: ChatEngine } {
  let answering = 0;
  const waiting = new Set<() => void>();
  const interruptible = new Set<AbortController>();

  // A queued job may be cancelled while the user is still chatting.
  function waitForChat(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        waiting.delete(done);
        signal?.removeEventListener('abort', done);
        if (signal?.aborted) reject(signal.reason);
        else resolve();
      };
      waiting.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  const same: ChatEngine = {
    chat: (req, o) => engine.chat(req, o),
    complete: (req, o) => engine.complete(req, o),
    saveSlot: (slot, name) => engine.saveSlot(slot, name),
    restoreSlot: (slot, name) => engine.restoreSlot(slot, name),
    setAdapterScales: (scales) => engine.setAdapterScales(scales),
    health: () => engine.health(),
  };

  return {
    chat: {
      ...same,
      async *chat(req, o) {
        if (o?.slot === SLOTS.worker) return yield* engine.chat(req, o);
        answering++;
        for (const call of interruptible) call.abort();
        try {
          yield* engine.chat(req, o);
        } finally {
          if (--answering === 0) for (const done of waiting) done();
        }
      },
    },
    background: {
      ...same,
      async complete(req, o) {
        for (;;) {
          o?.signal?.throwIfAborted();
          while (answering > 0) {
            await waitForChat(o?.signal);
            o?.signal?.throwIfAborted();
          }
          const call = new AbortController();
          interruptible.add(call);
          try {
            const signal = o?.signal ? AbortSignal.any([o.signal, call.signal]) : call.signal;
            return await engine.complete(req, { ...o, signal });
          } catch (err) {
            if (!call.signal.aborted || o?.signal?.aborted) throw err;
          } finally {
            interruptible.delete(call);
          }
        }
      },
    },
  };
}
