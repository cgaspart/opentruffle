import type { Card, RouteResponse } from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api } from '../../lib/api';
import { applySendResult } from '../../lib/convo';
import { useEvent } from '../../lib/events';
import { qk } from '../../lib/query';
import { useConnectionStore } from '../../lib/stores';
import { errorMessage, toast } from '../../lib/toast';
import { removeCard, upsertCard } from './model';

/** Server state for Home (§3.4 Home routes) and its live patches (§4.8 `card.*` events). */

export const homeKeys = {
  cards: ['home', 'cards'] as const,
};

export function useHomeCards() {
  return useQuery({
    queryKey: homeKeys.cards,
    queryFn: async ({ signal }) => (await api.call('GET /home/cards', { signal })).cards,
    // Events keep the list fresh while Home is open; coming back to Home re-reads it.
    staleTime: 5_000,
  });
}

/**
 * Patch the cards cache from the event stream while Home is mounted, and re-read the list after
 * the stream (re)opens: `card.*` events emitted while it was down are only replayed when the
 * cursor survived, and the first snapshot can race the stream opening.
 */
export function useHomeLiveUpdates(): void {
  const qc = useQueryClient();
  useEvent('card.upserted', (e) => {
    qc.setQueryData<Card[]>(homeKeys.cards, (list) => (list ? upsertCard(list, e.payload.card) : list));
  });
  useEvent('card.removed', (e) => {
    qc.setQueryData<Card[]>(homeKeys.cards, (list) => (list ? removeCard(list, e.payload.id) : list));
  });
  const stream = useConnectionStore((s) => s.stream);
  const prev = useRef(stream);
  useEffect(() => {
    const was = prev.current;
    prev.current = stream;
    if (stream === 'open' && was !== 'open') void qc.invalidateQueries({ queryKey: homeKeys.cards });
  }, [stream, qc]);
}

export function useDismissCard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.call('POST /home/cards/:id/dismiss', { params: { id } }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: homeKeys.cards });
      const before = qc.getQueryData<Card[]>(homeKeys.cards);
      qc.setQueryData<Card[]>(homeKeys.cards, (l) => (l ? removeCard(l, id) : l));
      return { before };
    },
    onError: (e, _id, ctx) => {
      if (ctx?.before) qc.setQueryData(homeKeys.cards, ctx.before);
      toast.error('Card not dismissed', { body: errorMessage(e) });
    },
  });
}

const engaged = new Set<string>();

/**
 * Record engagement once per card per app session (§4.8: engagement rates by kind feed the
 * reflector). Failures are ignored: engagement is a signal, not something the person did wrong.
 */
export function engageCard(id: string): void {
  if (engaged.has(id)) return;
  engaged.add(id);
  api.call('POST /home/cards/:id/engage', { params: { id } }).catch(() => {
    engaged.delete(id);
  });
}

export type CardActionResult = RouteResponse<'POST /home/cards/:id/action'>;

export function useCardAction(cardId: string) {
  return useMutation({
    mutationFn: (actionId: string) =>
      api.call('POST /home/cards/:id/action', { params: { id: cardId }, body: { action_id: actionId } }),
  });
}

/**
 * Ask about a card (§4.8 card threads): the server creates or reuses the card's `kind='card'`
 * thread, seeds it with the card and starts a run. The reply streams over SSE like any thread.
 */
export function useCardAsk(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (text: string) => api.call('POST /home/cards/:id/ask', { params: { id: cardId }, body: { text } }),
    onSuccess: async (res) => {
      qc.setQueryData<Card[]>(homeKeys.cards, (l) =>
        l?.map((c) => (c.id === cardId && c.thread_id !== res.thread_id ? { ...c, thread_id: res.thread_id } : c)),
      );
      await applySendResult(qc, res.thread_id, res);
      void qc.invalidateQueries({ queryKey: qk.threads });
    },
  });
}
