import { ContextItemNodeData, type MessageNodeData, type Node, THREAD_IDS } from '@opentruffle/shared';
import {
  ArrowBendUpLeft,
  ArrowClockwise,
  BookOpenText,
  CaretDown,
  ChatsCircle,
  Copy,
  GitBranch,
  Microphone,
  Notepad,
  SquaresFour,
} from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import { memo, useMemo, useState } from 'react';
import { cx } from '../../components/ui/cx';
import { Dots } from '../../components/ui/Spinner';
import { liveContent, useCreateSideThread } from '../../lib/convo';
import { formatTokens, longJobHeading } from '../../lib/long-job-text';
import { closeOpenFence, renderMarkdown } from '../../lib/markdown';
import { useStreamBuffer } from '../../lib/stores';
import { formatClock, formatSeparator } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';
import { ActionChip } from './ActionChip';
import { ApprovalInline } from './ApprovalInline';
import type { Row } from './grouping';
import { AttachmentRow, LinkCard, QuotedSource, SourcesChip } from './Parts';
import { ServerTaskCard } from './ServerTaskCard';
import { useConvoUi } from './store';
import { Trace } from './Trace';
import { UserActionInline } from './UserActionInline';
import { userActionOf } from './user-action';

const msgData = (n: Node) => (n.data ?? {}) as Partial<MessageNodeData>;

/**
 * Time, Reply, Branch and Copy under a message. With a mouse the row only shows on hover or
 * focus; `tuck` then lets it sit in the gap to the next turn instead of holding an empty line
 * open under every message (touch screens always show it, so it keeps its own line there).
 */
function MessageActions({ node, align, tuck = false }: { node: Node; align: 'start' | 'end'; tuck?: boolean }) {
  const navigate = useNavigate();
  const setReplyTo = useConvoUi((s) => s.setReplyTo);
  const branch = useCreateSideThread();
  const btn =
    'inline-flex h-7 items-center gap-1 rounded-full px-2 text-[12.5px] text-ink-2 transition-colors hover:bg-accent-soft hover:text-ink [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:justify-center';
  return (
    <div
      className={cx(
        // On touch the buttons are 44px tall; the negative margin keeps the row its usual height.
        'flex gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:-my-2 [@media(pointer:coarse)]:items-center',
        align === 'end' && 'justify-end',
        tuck && '[@media(hover:hover)]:-mb-4',
      )}
    >
      <span className="self-center px-1.5 text-[11.5px] text-ink-3" title={formatSeparator(node.created_at)}>
        {formatClock(node.created_at)}
      </span>
      <button type="button" className={btn} onClick={() => setReplyTo(node.thread_id, node.id)} aria-label="Reply">
        <ArrowBendUpLeft size={16} /> <span className="max-[36rem]:sr-only">Reply</span>
      </button>
      {node.thread_id === THREAD_IDS.private ? null : (
        <button
          type="button"
          className={btn}
          aria-label="Branch into a side chat"
          disabled={branch.isPending}
          onClick={() =>
            branch.mutate(
              { parentNodeId: node.id },
              {
                onSuccess: ({ thread }) =>
                  void navigate({ to: '/convo/$threadId', params: { threadId: String(thread.id) } }),
                onError: (e) => toast.error('Side chat not created', { body: errorMessage(e) }),
              },
            )
          }
        >
          <GitBranch size={16} /> <span className="max-[36rem]:sr-only">Branch</span>
        </button>
      )}
      <button
        type="button"
        className={btn}
        aria-label="Copy"
        title="Copy"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(node.content);
            toast.success('Copied');
          } catch {
            toast.error('Copy is blocked in this browser');
          }
        }}
      >
        <Copy size={16} />
      </button>
    </div>
  );
}

export const UserMessage = memo(function UserMessage({ node, onJump }: { node: Node; onJump: (id: number) => void }) {
  const d = msgData(node);
  return (
    <article className="group flex flex-col items-end gap-1.5 pl-10 sm:pl-24" data-node-id={node.id} data-role="user">
      {node.reply_to ? <QuotedSource nodeId={node.reply_to} onJump={onJump} /> : null}
      {node.attachments?.length ? <AttachmentRow attachments={node.attachments} align="end" /> : null}
      {node.content ? (
        <div className="glass relative max-w-full rounded-[22px] rounded-br-[8px] px-4 py-2.5 text-[15.5px] leading-[1.5] wrap-anywhere whitespace-pre-wrap text-ink">
          {node.content}
        </div>
      ) : null}
      {d.mode === 'steer' || d.mode === 'queue' || d.voice ? (
        <p className="flex items-center gap-1.5 pr-1 text-[12px] text-ink-3">
          {d.voice ? <Microphone size={12} aria-label="Dictated" /> : null}
          {d.mode === 'steer' ? 'Steered the reply' : d.mode === 'queue' ? 'Queued' : null}
        </p>
      ) : null}
      <MessageActions node={node} align="end" tuck />
    </article>
  );
});

function AssistantMessage({ node, active, last }: { node: Node; active: boolean; last: boolean }) {
  const buf = useStreamBuffer(node.id);
  const content = liveContent(node, buf?.text);
  const streaming = node.status === 'streaming';
  const html = useMemo(() => renderMarkdown(streaming ? closeOpenFence(content) : content), [content, streaming]);
  const d = msgData(node);
  return (
    <div className="group flex flex-col gap-2.5" data-node-id={node.id} data-role="assistant" data-status={node.status}>
      {node.reply_to ? <QuotedSource nodeId={node.reply_to} /> : null}
      {content ? (
        <div
          className={cx('prose-ot max-w-[68ch]', streaming && 'ot-caret')}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by DOMPurify in renderMarkdown
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : streaming || active ? (
        <Dots className="h-7" />
      ) : null}
      {node.attachments?.length ? <AttachmentRow attachments={node.attachments} /> : null}
      {d.link_previews?.length ? (
        <div className="flex flex-col gap-2">
          {d.link_previews.map((p) => (
            <LinkCard key={p.url} preview={p} />
          ))}
        </div>
      ) : null}
      {node.status === 'interrupted' ? <p className="text-[13px] text-ink-3">Stopped.</p> : null}
      {node.status === 'error' || node.status === 'timeout' || node.status === 'fence_lost' ? (
        <p className="text-[13px] text-stop">
          {node.status === 'timeout'
            ? 'This reply took too long and was stopped.'
            : node.status === 'fence_lost'
              ? 'The engine restarted while answering. It will retry once.'
              : 'This reply failed.'}
        </p>
      ) : null}
      {!streaming && (d.citations?.length || content) ? (
        <div className="flex flex-wrap items-center gap-2">
          {d.citations?.length ? <SourcesChip citations={d.citations} /> : null}
          {content ? <MessageActions node={node} align="start" tuck={last && !d.citations?.length} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function RefChip({ node }: { node: Node }) {
  const icon =
    node.kind === 'card_ref' ? (
      <SquaresFour size={14} />
    ) : node.kind === 'meeting' ? (
      <Notepad size={14} />
    ) : (
      <ChatsCircle size={14} />
    );
  return (
    <div className="inline-flex max-w-full items-center gap-2 rounded-full border border-line bg-glass px-3 py-1.5 text-[13px] text-ink-2">
      {icon}
      <span className="truncate">{node.content || (node.kind === 'card_ref' ? 'Home card' : 'Reference')}</span>
    </div>
  );
}

export const AssistantTurn = memo(function AssistantTurn({
  row,
  active,
}: {
  row: Extract<Row, { kind: 'assistant' }>;
  active: boolean;
}) {
  const hasItems = row.items.length > 0;
  return (
    <article className="flex flex-col gap-3 pr-2 sm:pr-10" data-run-id={row.runId ?? undefined} data-role="turn">
      <Trace nodes={row.trace} active={active} />
      {row.items.map((n, i) => {
        switch (n.kind) {
          case 'message':
            return <AssistantMessage key={n.id} node={n} active={active} last={i === row.items.length - 1} />;
          case 'action': {
            const prompt = userActionOf(n);
            return (
              <div key={n.id} data-node-id={n.id}>
                {prompt ? <UserActionInline node={n} prompt={prompt} /> : <ActionChip node={n} />}
              </div>
            );
          }
          case 'approval':
            return (
              <div key={n.id} data-node-id={n.id}>
                <ApprovalInline node={n} />
              </div>
            );
          case 'card_ref':
          case 'meeting':
          case 'lesson_ref':
            return (
              <div key={n.id} data-node-id={n.id}>
                <RefChip node={n} />
              </div>
            );
          default:
            return null;
        }
      })}
      {!hasItems && active ? <Dots className="h-7" /> : null}
    </article>
  );
});

export function SummaryRow({ node }: { node: Node }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-center gap-2" data-node-id={node.id}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] text-ink-3 hover:bg-accent-soft hover:text-ink-2"
      >
        Earlier conversation, summarised
        <CaretDown size={11} className={cx('transition-transform', open && 'rotate-180')} />
      </button>
      {open ? (
        <div className="glass max-w-[62ch] rounded-[20px] px-4 py-3 font-serif text-[15.5px] whitespace-pre-wrap text-ink-2">
          {node.content}
        </div>
      ) : null}
    </div>
  );
}

export function EventRow({ node }: { node: Node }) {
  // A prompt no run owns (an app that needs sign-in, an approved call that needs setup).
  const prompt = userActionOf(node);
  if (prompt) {
    return (
      <div className="flex justify-center" data-node-id={node.id}>
        <UserActionInline node={node} prompt={prompt} />
      </div>
    );
  }
  return (
    <p className="text-center text-[12.5px] text-ink-3" data-node-id={node.id}>
      {node.content}
    </p>
  );
}

/** A long-context job's answer: Markdown, not clamped (it is the job's whole result). */
function LongJobRow({ node }: { node: Node }) {
  const html = useMemo(() => renderMarkdown(node.content), [node.content]);
  const parsed = ContextItemNodeData.safeParse(node.data ?? {});
  const d: ContextItemNodeData = parsed.success ? parsed.data : {};
  const failed = d.status === 'failed';
  return (
    <article
      className="glass max-w-[68ch] rounded-[18px] px-4 py-3"
      data-node-id={node.id}
      data-testid="long-job-result"
    >
      <header className="flex items-center gap-1.5 text-[13px] font-medium text-ink-2">
        <BookOpenText size={15} weight="duotone" aria-hidden />
        <span className={cx(failed ? 'text-stop' : 'text-ink')}>{longJobHeading(d)}</span>
        {!failed && typeof d.input_tokens === 'number' ? (
          <span className="font-normal text-ink-3">
            · {formatTokens(d.input_tokens)}
            {d.mode === 'long' ? ', long context' : ''}
          </span>
        ) : null}
      </header>
      {failed ? (
        <p className="mt-1 whitespace-pre-wrap text-[14px] text-ink-2">{node.content}</p>
      ) : (
        <div
          className="prose-ot mt-1.5"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by DOMPurify in renderMarkdown
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
    </article>
  );
}

export function ContextRow({ node }: { node: Node }) {
  const purpose = (node.data as { purpose?: string } | null)?.purpose;
  if (purpose === 'long_job') return <LongJobRow node={node} />;
  if (purpose === 'server_task') return <ServerTaskCard node={node} />;
  return (
    <div className="flex justify-center" data-node-id={node.id}>
      <div className="glass max-w-[62ch] rounded-[18px] px-4 py-2.5 text-[13.5px] text-ink-2">
        <span className="font-medium text-ink">
          {purpose === 'card_seed'
            ? 'From your Home card'
            : purpose === 'onboarding'
              ? 'Getting to know you'
              : 'Context'}
        </span>
        <p className="mt-0.5 line-clamp-4 whitespace-pre-wrap">{node.content}</p>
      </div>
    </div>
  );
}

export function SeparatorRow({ ts }: { ts: number }) {
  return (
    <div className="flex items-center justify-center py-1" data-testid="separator">
      <span className="text-[12px] font-medium tracking-[0.01em] text-ink-3">{formatSeparator(ts)}</span>
    </div>
  );
}

export function PendingRow() {
  return (
    <div className="flex h-8 items-center" data-testid="pending">
      <Dots />
    </div>
  );
}

const RUN_STATUS_TEXT: Record<Extract<Row, { kind: 'run_status' }>['status'], string> = {
  error: 'This reply failed.',
  timeout: 'This reply took too long and was stopped.',
  fence_lost: 'The engine restarted before answering. It will retry once.',
  interrupted: 'Stopped before replying.',
};

/** A run that ended without a reply of its own: say so, and offer to ask again. */
export function RunStatusRow({
  row,
  onRetry,
}: {
  row: Extract<Row, { kind: 'run_status' }>;
  onRetry?: (() => void) | undefined;
}) {
  const failed = row.status === 'error' || row.status === 'timeout';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="run-status" data-status={row.status}>
      <p className={cx('text-[13.5px]', failed ? 'text-stop' : 'text-ink-3')}>
        {RUN_STATUS_TEXT[row.status]}
        {failed && row.error ? <span className="text-ink-3"> {row.error}</span> : null}
      </p>
      {failed && onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[13px] font-medium text-accent hover:bg-accent-soft"
        >
          <ArrowClockwise size={13} weight="bold" /> Try again
        </button>
      ) : null}
    </div>
  );
}
