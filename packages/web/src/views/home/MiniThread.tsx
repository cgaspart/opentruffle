import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo } from 'react';
import { Spinner } from '../../components/ui/Spinner';
import { useMarkRead, useNodes, useThread } from '../../lib/convo';
import { latestReadableId } from '../../lib/convo-cache';
import { qk } from '../../lib/query';
import { isActiveRun, isTerminalRunStatus, useRunStore, useUiStore } from '../../lib/stores';
import { errorMessage } from '../../lib/toast';
import { buildRows, FAILED_RUN_STATUSES, type FailedRun, type FailedRunStatus } from '../convo/grouping';
import { AssistantTurn, EventRow, PendingRow, RunStatusRow } from '../convo/Message';
import { trimRows } from './model';

/** Rows kept inline; the full history is one tap away in Convo. */
const MINI_THREAD_ROWS = 8;

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end pl-10" data-role="user">
      <div className="glass max-w-full rounded-[20px] rounded-br-[8px] [overflow-wrap:anywhere] px-3.5 py-2 text-[15px] leading-[1.5] whitespace-pre-wrap text-ink">
        {text}
      </div>
    </div>
  );
}

/**
 * The card's thread, inline under the focused card (§5.3: "its Ask bar opens an inline
 * mini-thread that streams below the card and can expand to full Convo"). It reads the same
 * caches as Convo, so the stream, approvals and run status behave identically.
 */
export function MiniThread({ threadId }: { threadId: number }) {
  const qc = useQueryClient();
  const nodesQ = useNodes(threadId);
  const thread = useThread(threadId);
  const markRead = useMarkRead();
  const run = useRunStore((s) => s.byThread[threadId]);
  const active = isActiveRun(run);
  const status = run?.status;
  const runId = run?.runId;

  // Report the inline card thread as currently viewed (suppresses duplicate global error toasts
  // and keeps presence pings aware of the thread).
  useEffect(() => {
    useUiStore.getState().setViewingThread(threadId);
    return () => {
      if (useUiStore.getState().viewingThreadId === threadId) {
        useUiStore.getState().setViewingThread(null);
      }
    };
  }, [threadId]);

  // A `node.completed` that raced the first snapshot of this thread would leave a reply
  // streaming forever; re-read the thread once its run is over.
  useEffect(() => {
    if (runId !== undefined && status && isTerminalRunStatus(status))
      void qc.invalidateQueries({ queryKey: qk.nodes(threadId) });
  }, [status, runId, threadId, qc]);

  const { rows, hidden } = useMemo(() => {
    const failed: FailedRun | null =
      run?.runId && FAILED_RUN_STATUSES.includes(run.status)
        ? { runId: run.runId, status: run.status as FailedRunStatus, error: run.error }
        : null;
    return trimRows(buildRows(nodesQ.nodes, { pending: active, failedRun: failed }), MINI_THREAD_ROWS);
  }, [nodesQ.nodes, active, run]);

  // Reading it here counts as reading it (the drawer's unread badge).
  const latest = latestReadableId(nodesQ.nodes);
  useEffect(() => {
    if (!thread || latest === null || active) return;
    if ((thread.last_read_node_id ?? 0) >= latest) return;
    if (document.visibilityState !== 'visible') return;
    markRead.mutate({ id: threadId, nodeId: latest });
  }, [thread, latest, active, threadId, markRead.mutate]);

  if (nodesQ.isLoading) {
    return (
      <div className="flex justify-center py-4 text-ink-3" data-testid="mini-thread">
        <Spinner size={18} />
      </div>
    );
  }
  if (nodesQ.isError && !nodesQ.data) {
    return (
      <p className="px-1 text-[13.5px] text-stop" data-testid="mini-thread">
        This conversation did not load. {errorMessage(nodesQ.error)}
      </p>
    );
  }
  if (rows.length === 0) return null;

  return (
    <section
      aria-label="Conversation about this card"
      aria-live="polite"
      data-testid="mini-thread"
      className="flex flex-col gap-4 [&_.prose-ot]:text-[17px]"
    >
      {hidden > 0 ? (
        <Link
          to="/convo/$threadId"
          params={{ threadId: String(threadId) }}
          className="self-center rounded-full px-3 py-1 text-[12.5px] text-ink-3 hover:bg-accent-soft hover:text-ink-2"
        >
          {hidden} earlier {hidden === 1 ? 'message' : 'messages'} in Convo
        </Link>
      ) : null}
      {rows.map((r) => {
        switch (r.kind) {
          case 'user':
            return <UserBubble key={r.key} text={r.node.content} />;
          case 'assistant':
            return <AssistantTurn key={r.key} row={r} active={active && r.runId === runId} />;
          case 'pending':
            return <PendingRow key={r.key} />;
          case 'run_status':
            return <RunStatusRow key={r.key} row={r} />;
          case 'summary':
          case 'event':
            return <EventRow key={r.key} node={r.node} />;
          default:
            return null;
        }
      })}
    </section>
  );
}
