import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OrbMark } from '../../components/ui/OrbMark';
import { api, isApiError } from '../../lib/api';
import { useAssistantName, useSettings } from '../../lib/auth';
import { useInterrupt, useMarkRead, useNodes, useSendMessage, useThread, useThreads } from '../../lib/convo';
import { latestReadableId } from '../../lib/convo-cache';
import { qk } from '../../lib/query';
import { unlockAudio } from '../../lib/speech';
import { isActiveRun, useRunStore, useUiStore } from '../../lib/stores';
import { errorMessage, toast } from '../../lib/toast';
import { BottomBarFrame } from '../../shell/BottomBar';
import { SpeakingBar, useAutoSpeak } from './AutoSpeak';
import { Composer } from './Composer';
import { buildRows, FAILED_RUN_STATUSES, type FailedRun, type FailedRunStatus, isVisibleNode } from './grouping';
import { MeetingSlot } from './MeetingBar';
import { type JumpTarget, MessageList } from './MessageList';
import { useConvoUi } from './store';
import { ThreadDrawer } from './ThreadDrawer';
import { ThreadHeader } from './ThreadHeader';
import './convo.css';

function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 5) return 'Still up';
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function EmptyThread({ kind }: { kind: string | undefined }) {
  const name = useAssistantName();
  const { data: settings } = useSettings();
  const who = settings?.user_name?.trim();
  return (
    <div
      className="safe-x-page mx-auto flex w-full max-w-[640px] flex-col items-start gap-4"
      data-testid="empty-thread"
    >
      <OrbMark size={52} />
      <h2 className="font-serif text-[clamp(30px,6vw,44px)] leading-[1.08] tracking-[-0.02em] text-ink">
        {kind === 'private'
          ? 'A private chat.'
          : kind === 'side'
            ? 'A quiet side chat.'
            : `${greeting()}${who ? `, ${who}` : ''}.`}
      </h2>
      <p className="max-w-[46ch] text-[16px] text-ink-2">
        {kind === 'private'
          ? `${name} can look things up in memory and your apps, but keeps nothing said here. It ends when you close it, or after an hour without a message.`
          : kind === 'side'
            ? 'Work through something here without cluttering Main. It still remembers everything.'
            : `${name} is listening. Ask anything, paste a photo, or hold the mic to talk.`}
      </p>
    </div>
  );
}

/** Convo (§5.3): one thread with its header, the message list and the composer. */
export function ConvoView({ threadId, jumpNode }: { threadId: number; jumpNode?: number | undefined }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const thread = useThread(threadId);
  const threadsQ = useThreads();
  const nodesQ = useNodes(threadId);
  const run = useRunStore((s) => s.byThread[threadId]);
  const runActive = isActiveRun(run);
  const setViewing = useUiStore((s) => s.setViewingThread);
  const jump = useConvoUi((s) => (s.jump && s.jump.threadId === threadId ? s.jump : null));
  const jumpTo = useConvoUi((s) => s.jumpTo);
  const clearJump = useConvoUi((s) => s.clearJump);
  const interrupt = useInterrupt(threadId);
  const markRead = useMarkRead();
  const [atBottom, setAtBottom] = useState(true);
  const listRef = useRef<{ showLatest: () => void }>(null);
  const [topInset, setTopInset] = useState(96);
  const [bottomInset, setBottomInset] = useState(120);

  useEffect(() => {
    setViewing(threadId);
    return () => setViewing(null);
  }, [threadId, setViewing]);

  // Deep links (`?node=`) from search, citations and push notifications.
  useEffect(() => {
    if (jumpNode === undefined) return;
    jumpTo(threadId, jumpNode);
    void navigate({ to: '.', search: {}, replace: true });
  }, [jumpNode, threadId, jumpTo, navigate]);

  const failedRun = useMemo<FailedRun | null>(
    () =>
      run && run.runId !== '' && FAILED_RUN_STATUSES.includes(run.status)
        ? { runId: run.runId, status: run.status as FailedRunStatus, error: run.error }
        : null,
    [run],
  );
  const rows = useMemo(
    () => buildRows(nodesQ.nodes, { pending: runActive && run?.status !== 'interaction_required', failedRun }),
    [nodesQ.nodes, runActive, run?.status, failedRun],
  );

  // "Try again" after a failed run: ask the last question again, as it was asked.
  const send = useSendMessage(threadId);
  const lastAsk = useMemo(() => {
    for (let i = nodesQ.nodes.length - 1; i >= 0; i--) {
      const n = nodesQ.nodes[i]!;
      if (n.role === 'user' && n.kind === 'message') return n;
    }
    return null;
  }, [nodesQ.nodes]);
  const onRetry = useMemo(() => {
    if (!lastAsk || !failedRun) return undefined;
    return () => {
      unlockAudio();
      send.mutate(
        {
          text: lastAsk.content,
          attachmentIds: (lastAsk.attachments ?? []).map((a) => a.id),
          ...(lastAsk.reply_to ? { replyTo: lastAsk.reply_to } : {}),
        },
        { onError: (e) => toast.error('Message not sent', { body: errorMessage(e) }) },
      );
    };
  }, [lastAsk, failedRun, send.mutate]);

  useAutoSpeak(threadId);

  // Resolve a jump before paging: the node may sit in another thread, be gone, or have no row
  // of its own (internal context), in which case the nearest row is shown instead.
  const [target, setTarget] = useState<JumpTarget | null>(null);
  const nodesRef = useRef(nodesQ.nodes);
  nodesRef.current = nodesQ.nodes;
  useEffect(() => {
    if (!jump) {
      setTarget(null);
      return;
    }
    const local = nodesRef.current.find((n) => n.id === jump.nodeId);
    if (local) {
      setTarget({ nodeId: jump.nodeId, seq: jump.seq, exact: isVisibleNode(local) });
      return;
    }
    let cancelled = false;
    qc.fetchQuery({
      queryKey: qk.node(jump.nodeId),
      queryFn: async ({ signal }) => (await api.call('GET /nodes/:id', { params: { id: jump.nodeId }, signal })).node,
      staleTime: 60_000,
    }).then(
      (node) => {
        if (cancelled) return;
        if (node.thread_id !== threadId) {
          clearJump();
          void navigate({
            to: '/convo/$threadId',
            params: { threadId: String(node.thread_id) },
            search: { node: node.id },
          });
          return;
        }
        setTarget({ nodeId: jump.nodeId, seq: jump.seq, exact: isVisibleNode(node) });
      },
      (e: unknown) => {
        if (cancelled) return;
        if (isApiError(e, 404)) toast.info('That message is no longer in this conversation');
        else toast.error('Could not open that message', { body: errorMessage(e) });
        clearJump();
      },
    );
    return () => {
      cancelled = true;
    };
  }, [jump, threadId, qc, navigate, clearJump]);

  const activeRunId = useMemo(() => {
    if (!runActive) return null;
    if (run?.runId) return run.runId;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      if (r.kind === 'assistant') return r.runId;
      if (r.kind === 'user') break;
    }
    return null;
  }, [runActive, run?.runId, rows]);

  // Mark read while the newest message is on screen.
  const latest = latestReadableId(nodesQ.nodes);
  useEffect(() => {
    if (!thread || latest === null || !atBottom) return;
    if (thread.unread_count === 0 && (thread.last_read_node_id ?? 0) >= latest) return;
    if (document.visibilityState !== 'visible') return;
    const t = setTimeout(() => markRead.mutate({ id: threadId, nodeId: latest }), 500);
    return () => clearTimeout(t);
  }, [thread, latest, atBottom, threadId, markRead.mutate]);

  const onJump = useCallback((nodeId: number) => jumpTo(threadId, nodeId), [jumpTo, threadId]);
  const onJumpDone = useCallback(() => clearJump(), [clearJump]);

  const missing =
    (isApiError(nodesQ.error, 404) || (threadsQ.isSuccess && !thread && threadId !== 0)) && !nodesQ.isLoading;

  return (
    <div className="min-h-[var(--viewport-h)]" data-testid="convo" data-thread-id={threadId}>
      <ThreadHeader thread={thread} threadId={threadId} onHeight={setTopInset} />
      {missing ? (
        <div className="flex min-h-[var(--viewport-h)] items-center justify-center px-6 text-center">
          <div>
            <h2 className="font-serif text-[28px] text-ink">This conversation is gone</h2>
            <p className="mt-2 text-ink-2">It may have been reset. Main is always here.</p>
            <button
              type="button"
              onClick={() => void navigate({ to: '/convo' })}
              className="mt-4 font-medium text-accent underline underline-offset-4"
            >
              Open Main
            </button>
          </div>
        </div>
      ) : nodesQ.isError && !nodesQ.data ? (
        <div className="flex min-h-[var(--viewport-h)] items-center justify-center px-6 text-center">
          <div>
            <h2 className="font-serif text-[26px] text-ink">Messages did not load</h2>
            <p className="mt-2 text-ink-2">{errorMessage(nodesQ.error)}</p>
            <button
              type="button"
              onClick={() => void nodesQ.refetch()}
              className="mt-4 font-medium text-accent underline underline-offset-4"
            >
              Try again
            </button>
          </div>
        </div>
      ) : (
        <MessageList
          key={threadId}
          ref={listRef}
          rows={rows}
          activeRunId={activeRunId}
          runActive={runActive}
          hasMore={!!nodesQ.hasNextPage}
          loadingOlder={nodesQ.isFetchingNextPage}
          ready={nodesQ.isSuccess}
          oldestLoadedId={nodesQ.nodes[0]?.id ?? null}
          loadOlder={nodesQ.loadOlder}
          jump={target}
          onJumpDone={onJumpDone}
          onJump={onJump}
          topInset={topInset}
          bottomInset={bottomInset}
          onAtBottomChange={setAtBottom}
          onRetry={onRetry}
          empty={nodesQ.isLoading ? null : <EmptyThread kind={thread?.kind} />}
        />
      )}
      <BottomBarFrame
        frost
        above={
          <>
            <MeetingSlot threadId={threadId} />
            <SpeakingBar />
          </>
        }
      >
        <MeasuredComposer onHeight={(h) => setBottomInset(h + 24)}>
          <Composer
            threadId={threadId}
            onSent={() => listRef.current?.showLatest()}
            runActive={runActive}
            interrupting={interrupt.isPending}
            onInterrupt={() =>
              interrupt.mutate(undefined, {
                onError: (e) => toast.error('Could not stop the reply', { body: errorMessage(e) }),
              })
            }
          />
        </MeasuredComposer>
      </BottomBarFrame>
      <ThreadDrawer currentId={threadId} />
    </div>
  );
}

/** Reports the bottom bar's height so the list can keep its last message above it. */
function MeasuredComposer({ children, onHeight }: { children: React.ReactNode; onHeight: (h: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const cb = useRef(onHeight);
  cb.current = onHeight;
  useLayoutEffect(() => {
    const el = ref.current;
    const bar = el?.closest('.safe-bottom') as HTMLElement | null;
    if (!bar) return;
    const ro = new ResizeObserver(() => cb.current(bar.getBoundingClientRect().height));
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
  return <div ref={ref}>{children}</div>;
}
