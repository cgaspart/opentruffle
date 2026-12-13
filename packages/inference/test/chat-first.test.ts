import type { ChatChunk, ChatEngine, ChatRequest, ChatResult, SlotId } from '@opentruffle/shared';
import { expect, it } from 'vitest';
import { chatFirst } from '../src/index.js';

const req: ChatRequest = { messages: [{ role: 'user', content: 'x' }] };

/** An engine whose calls last until the test ends them. */
function heldEngine() {
  const calls: { end: () => void; signal?: AbortSignal | undefined }[] = [];
  const held = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason));
      calls.push({ end: resolve, signal });
    });
  const engine = {
    async *chat(_req: ChatRequest, o?: { signal?: AbortSignal; slot?: SlotId }): AsyncIterable<ChatChunk> {
      await held(o?.signal);
      yield { type: 'text', delta: 'hi' } as ChatChunk;
    },
    complete: async (_req: ChatRequest, o?: { signal?: AbortSignal }) => {
      await held(o?.signal);
      return { text: 'done' } as ChatResult;
    },
  } as ChatEngine;
  return { calls, ...chatFirst(engine) };
}

const read = async (chunks: AsyncIterable<ChatChunk>) => {
  for await (const _ of chunks);
};

it('background calls wait for the chat being answered', async () => {
  const { calls, chat, background } = heldEngine();
  const answer = read(chat.chat(req, { slot: 0 }));
  const job = background.complete(req, { slot: 3 });
  expect(calls).toHaveLength(1);
  calls[0]!.end();
  await answer;
  expect(calls).toHaveLength(2);
  calls[1]!.end();
  await expect(job).resolves.toMatchObject({ text: 'done' });
});

it('a chat interrupts a background call, which runs again after it', async () => {
  const { calls, chat, background } = heldEngine();
  const job = background.complete(req, { slot: 3 });
  const answer = read(chat.chat(req, { slot: 2 }));
  expect(calls[0]!.signal!.aborted).toBe(true);
  expect(calls).toHaveLength(2);
  calls[1]!.end();
  await answer;
  calls[2]!.end();
  await expect(job).resolves.toMatchObject({ text: 'done' });
});

it('only an answer to the user goes first, and a stopped job stays stopped', async () => {
  const { calls, chat, background } = heldEngine();
  const stop = new AbortController();
  const job = background.complete(req, { slot: 3, signal: stop.signal });
  // A run on the worker slot is background work too.
  const worker = read(chat.chat(req, { slot: 3 }));
  expect(calls[0]!.signal!.aborted).toBe(false);
  stop.abort(new Error('cancelled'));
  await expect(job).rejects.toThrow('cancelled');
  calls[1]!.end();
  await worker;
});

it('cancels a queued completion before the chat finishes', async () => {
  const { calls, chat, background } = heldEngine();
  const answer = read(chat.chat(req, { slot: 0 }));
  const stop = new AbortController();
  const job = background.complete(req, { slot: 3, signal: stop.signal });
  stop.abort(new Error('cancelled while waiting'));
  await expect(job).rejects.toThrow('cancelled while waiting');
  calls[0]!.end();
  await answer;
  expect(calls).toHaveLength(1);
});

it('waits until both active chats finish', async () => {
  const { calls, chat, background } = heldEngine();
  const first = read(chat.chat(req, { slot: 0 }));
  const second = read(chat.chat(req, { slot: 2 }));
  const job = background.complete(req, { slot: 3 });
  calls[0]!.end();
  await first;
  expect(calls).toHaveLength(2);
  calls[1]!.end();
  await second;
  expect(calls).toHaveLength(3);
  calls[2]!.end();
  await job;
});
