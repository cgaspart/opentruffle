import type { LongJob } from '@opentruffle/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError, api } from '../../src/lib/api.ts';
import {
  formatTokens,
  longJobDetail,
  longJobEngineText,
  longJobHeading,
  longJobOpen,
  longJobStatusText,
} from '../../src/lib/long-job-text.ts';
import { isVisibleNode } from '../../src/views/convo/grouping.ts';
import { node } from './helpers.ts';

const job = (p: Partial<LongJob> = {}): LongJob => ({
  id: 'J1',
  thread_id: 0,
  run_id: null,
  title: 'Where does the novel take place?',
  instruction: 'Where does the novel take place?',
  sources: { attachment_ids: ['a'.repeat(64)], history: null },
  status: 'done',
  mode: 'long',
  input_tokens: 312_408,
  output_tokens: 900,
  result_node_id: 40,
  error: null,
  retry_at: null,
  created_at: Date.UTC(2026, 11, 8, 9, 0),
  started_at: Date.UTC(2026, 11, 8, 9, 0),
  ended_at: Date.UTC(2026, 11, 8, 9, 6),
  ...p,
});

const engine = { available: true, reason: null, active: false, max_tokens: 1_048_576, slot_tokens: 131_072 };

describe('long-context jobs (§1.4 L4)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows a job result in the conversation, other context nodes stay hidden', () => {
    expect(isVisibleNode(node({ role: 'context', kind: 'context_item', data: { purpose: 'long_job' } }))).toBe(true);
    expect(isVisibleNode(node({ role: 'context', kind: 'context_item', data: { purpose: 'bulletin_digest' } }))).toBe(
      false,
    );
    expect(longJobHeading({ title: 'Book', status: 'done' })).toBe('Long job · Book');
    expect(longJobHeading({ title: 'Book', status: 'failed' })).toBe('Long job failed · Book');
    expect(longJobHeading(null)).toBe('Long job');
  });

  it('describes jobs and the engine', () => {
    expect(formatTokens(312_408)).toBe('312K tokens');
    expect(formatTokens(8_400)).toBe('8.4K tokens');
    expect(formatTokens(1_048_576)).toBe('1M tokens');
    expect(formatTokens(950)).toBe('950 tokens');
    expect(longJobDetail(job())).toBe('312K tokens · long-context mode');
    expect(longJobDetail(job({ status: 'waiting', mode: null, input_tokens: null, error: 'Dream is training' }))).toBe(
      'Dream is training',
    );
    expect(longJobStatusText(job({ status: 'starting' }))).toBe('Restarting the model with a long context');
    expect(longJobOpen(job({ status: 'waiting' }))).toBe(true);
    expect(longJobOpen(job({ status: 'cancelled' }))).toBe(false);
    expect(longJobEngineText(engine)).toMatch(/^Up to 1M tokens in one pass\. Material over 131K tokens restarts/);
    expect(longJobEngineText({ ...engine, available: false, reason: 'the turbo profile runs Gufo' })).toBe(
      'Only material up to 131K tokens can be read in one pass (the turbo profile runs Gufo).',
    );
    expect(longJobEngineText({ ...engine, active: true })).toMatch(/running a long job now/);
  });

  it('lists and cancels jobs over the typed client, surfacing its errors', async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET' });
      if (url.endsWith('/cancel')) {
        return new Response(
          JSON.stringify({ error: { code: 'conflict', message: 'long job J1 already ended (done)' } }),
          { status: 409 },
        );
      }
      return new Response(JSON.stringify({ jobs: [job()], engine }), { status: 200 });
    });
    const list = await api.call('GET /long-jobs', { query: { limit: 10 } });
    expect(list.jobs[0]?.id).toBe('J1');
    expect(calls[0]).toEqual({ url: '/api/long-jobs?limit=10', method: 'GET' });
    const err = await api.call('POST /long-jobs/:id/cancel', { params: { id: 'J1' } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err).toMatchObject({ status: 409, code: 'conflict', message: 'long job J1 already ended (done)' });
    expect(calls[1]).toEqual({ url: '/api/long-jobs/J1/cancel', method: 'POST' });
  });
});
