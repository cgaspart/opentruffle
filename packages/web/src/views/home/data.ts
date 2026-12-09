import type { Approval, ApprovalDecision, Card, CardAction, RouteResponse } from '@opentruffle/shared';
import { type QueryClient, skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api } from '../../lib/api';
import { applySendResult, fetchApproval } from '../../lib/convo';
import { useEvent } from '../../lib/events';
import { qk } from '../../lib/query';
import { useConnectionStore } from '../../lib/stores';
import { errorMessage, toast } from '../../lib/toast';
import { replayApproval } from './approvalReplay';
import { CardJournal, reconcileSnapshot, removeCard, upsertCard } from './model';

/** Server state for Home (§3.4 Home routes) and its live patches (§4.8 `card.*` events). */

export const homeKeys = {
  cards: ['home', 'cards'] as const,
  approvalReplay: (id: string) => ['home', 'approval-replay', id] as const,
};

const journals = new WeakMap<QueryClient, CardJournal>();

/** The live-change journal for this query client (one per app; tests make their own clients). */
export function cardJournal(qc: QueryClient): CardJournal {
  let j = journals.get(qc);
  if (!j) {
    j = new CardJournal();
    journals.set(qc, j);
  }
  return j;
}

export function useHomeCards() {
  const qc = useQueryClient();
  return useQuery({
    queryKey: homeKeys.cards,
    queryFn: async ({ signal }) => {
      const journal = cardJournal(qc);
      const from = journal.seq;
      const { cards } = await api.call('GET /home/cards', { signal });
      // Live changes that arrived while the snapshot was in flight win over it.
      return reconcileSnapshot(cards, journal.since(from), journal.dismissing);
    },
    // Events patch the list only while Home is mounted: coming back always re-reads it (the
    // cached list shows meanwhile).
    staleTime: 5_000,
    refetchOnMount: 'always',
  });
}

/**
 * Patch the cards cache from the event stream while Home is mounted, and re-read the list after
 * the stream (re)opens: `card.*` events emitted while it was down are only replayed when the
 * cursor survived, and the first snapshot can race the stream opening. Every patch is also
 * journalled so a snapshot in flight cannot undo it.
 */
export function useHomeLiveUpdates(): void {
  const qc = useQueryClient();
  useEvent('card.upserted', (e) => {
    const journal = cardJournal(qc);
    const card = e.payload.card;
    journal.upsert(card);
    if (journal.dismissing.has(card.id)) return;
    qc.setQueryData<Card[]>(homeKeys.cards, (list) => (list ? upsertCard(list, card) : list));
  });
  useEvent('card.removed', (e) => {
    cardJournal(qc).remove(e.payload.id);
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

/**
 * Dismiss (optimistic). On failure only the dismissed card comes back (its newest copy), so
 * cards that arrived or changed meanwhile are kept; a card the server removed meanwhile stays gone.
 */
export function useDismissCard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.call('POST /home/cards/:id/dismiss', { params: { id } }),
    onMutate: (id) => {
      const journal = cardJournal(qc);
      journal.dismissing.add(id);
      const card = qc.getQueryData<Card[]>(homeKeys.cards)?.find((c) => c.id === id) ?? null;
      qc.setQueryData<Card[]>(homeKeys.cards, (l) => (l ? removeCard(l, id) : l));
      return { card, seq: journal.seq };
    },
    onSuccess: (_res, id) => {
      const journal = cardJournal(qc);
      journal.dismissing.delete(id);
      journal.remove(id);
    },
    onError: (e, id, ctx) => {
      const journal = cardJournal(qc);
      journal.dismissing.delete(id);
      if (ctx && !journal.removedSince(id, ctx.seq)) {
        const back = journal.latestSince(id, ctx.seq) ?? ctx.card;
        if (back) qc.setQueryData<Card[]>(homeKeys.cards, (l) => (l ? upsertCard(l, back) : l));
      }
      toast.error('Card not dismissed', { body: errorMessage(e) });
    },
  });
}

const engaged = new Set<string>();

/** Clear per-session engagement tracking (on sign-out / factory reset). */
export function resetEngagedCards(): void {
  engaged.clear();
}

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

export interface CardActionVars {
  action: Extract<CardAction, { type: 'tool' }>;
  /** No success toast (transport controls show their result in the card itself). */
  quiet?: boolean;
}

/**
 * Run a tool action. What the person must hear about (done, waiting for approval, failed) is
 * told from the mutation itself, so it still arrives when the card unmounts first (the focus
 * layer closed, or the server retired the card before the response).
 */
export function useCardAction(cardId: string) {
  return useMutation({
    mutationFn: ({ action }: CardActionVars) =>
      api.call('POST /home/cards/:id/action', { params: { id: cardId }, body: { action_id: action.id } }),
    onSuccess: (res, { action, quiet }) => {
      if (res.status === 'done') {
        if (!quiet) toast.success(`${action.label}: done`);
      } else if (res.status === 'approval_required') {
        toast.info('Waiting for your approval', {
          body: `${action.label} needs a yes from you before it runs. It is on Home and in Convo.`,
        });
      } else {
        toast.error(`${action.label} did not work`, { body: res.error ?? 'The app returned an error.' });
      }
    },
    onError: (e, { action }) => toast.error(`${action.label} did not work`, { body: errorMessage(e) }),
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
    // Told from here so it is not lost when the focus layer closes before the answer.
    onError: (e) => toast.error('Question not sent', { body: errorMessage(e) }),
  });
}

/**
 * Decide an approval card. Same request and cache write as Convo's `useDecideApproval`, with the
 * failure told from the mutation so it survives the card unmounting.
 */
export function useDecideCardApproval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string } & ApprovalDecision) =>
      (await api.call('POST /approvals/:id', { params: { id: v.id }, body: { decision: v.decision, note: v.note } }))
        .approval,
    onSuccess: (a: Approval) => qc.setQueryData(qk.approval(a.id), a),
    onError: (e) => toast.error('Decision not saved', { body: errorMessage(e) }),
  });
}

/**
 * The approval behind an approval card: from the cache when its events were seen, else recovered
 * by replaying approval events once (approvalReplay.ts). `recovering` while that runs.
 */
export function useCardApproval(id: string): {
  approval: Approval | undefined;
  recovering: boolean;
  retry: () => void;
} {
  const qc = useQueryClient();
  const cached = useQuery<Approval>({ queryKey: qk.approval(id), queryFn: skipToken });
  const replay = useQuery({
    queryKey: homeKeys.approvalReplay(id),
    // `GET /approvals/:id` first; replaying the persisted approval events stays as the fallback
    // for a core that predates the route.
    queryFn: async ({ signal }) => {
      try {
        const a = await fetchApproval(qc, id, signal);
        qc.setQueryData(qk.approval(id), a);
        return a;
      } catch (err) {
        if (signal.aborted) throw err;
        return (await replayApproval(qc, id, { signal })) ?? null;
      }
    },
    enabled: cached.data === undefined && id !== '',
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
  });
  return {
    approval: cached.data,
    recovering: cached.data === undefined && replay.isFetching,
    retry: () => void replay.refetch(),
  };
}
