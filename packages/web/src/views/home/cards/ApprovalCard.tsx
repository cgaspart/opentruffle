import { API_PREFIX, type Card } from '@opentruffle/shared';
import {
  ArrowClockwise,
  ArrowSquareOut,
  ArrowsOutSimple,
  Check,
  Paperclip,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Button, buttonClass } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import { Spinner } from '../../../components/ui/Spinner';
import { formatBytes } from '../../../lib/time';
import { humanizeTool, toolApp } from '../../convo/format';
import { useCardApproval, useDecideCardApproval } from '../data';
import { alreadySays, approvalArgRows } from '../format';
import { classifyHref } from '../links';
import type { CardRendererProps } from './types';

const ATTACHMENT_ARG_KEYS = new Set(['attachments', 'attachment_ids', 'attachment_id']);

function stripAttachmentArgs(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  return Object.fromEntries(
    Object.entries(args as Record<string, unknown>).filter(([k]) => !ATTACHMENT_ARG_KEYS.has(k)),
  );
}

/**
 * Where to review a request whose details did not load: the card's own Convo button when it has
 * one (`/convo?node=<approval node>`, shared/cards.ts), else the card's thread.
 */
export function approvalReview(
  card: Pick<Card, 'actions' | 'thread_id'>,
): { label: string; threadId: number | null } | null {
  for (const a of card.actions) {
    if (a.type !== 'navigate') continue;
    const t = classifyHref(a.href);
    if (t.kind === 'route' && (t.path === '/convo' || t.path.startsWith('/convo/')))
      return { label: a.label, threadId: null };
  }
  return card.thread_id !== null ? { label: 'Review in Convo', threadId: card.thread_id } : null;
}

/**
 * A proactive write waiting for a yes (H8: proactive writes default to an approval card).
 *
 * The approval's details (tool, arguments, reason) arrive with `approval.created` /
 * `approval.decided` events; when they are not cached the card loads `GET /approvals/:id`
 * (falling back to replaying the persisted approval events, approvalReplay.ts, on an older core).
 * As in Convo, Approve is offered only when the details are on screen;
 * otherwise the card says so, offers to look again, a way to review it in Convo, and Reject
 * (always safe).
 */
export function ApprovalCard({ card, data }: CardRendererProps<'approval'>) {
  const id = data.approval_id;
  const { approval, recovering, retry } = useCardApproval(id);
  const decide = useDecideCardApproval();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const state = approval?.state ?? 'pending';
  const attachments = approval?.attachments ?? [];
  const pairs = approval
    ? approvalArgRows(attachments.length ? stripAttachmentArgs(approval.args) : approval.args, 6)
    : [];
  const app = approval ? toolApp(approval.tool) : null;
  const toolName = approval ? humanizeTool(approval.tool) : '';
  // The card's own title and body usually name the tool and give the reason already (the
  // server writes them from the approval): say each thing once.
  const showTool = !!approval && !alreadySays(card.title, toolName);
  const showReason = !!approval?.reason && !alreadySays(card.body, approval.reason);

  const review = approval ? null : approvalReview(card);

  const submit = (decision: 'approve' | 'reject') =>
    decide.mutate({ id, decision, ...(decision === 'reject' && note.trim() ? { note: note.trim() } : {}) });

  return (
    <div data-testid="approval-card" data-state={state} data-blind={!approval && !recovering}>
      {approval ? (
        <>
          {showTool ? (
            <p className="text-[14px] font-medium text-ink" data-testid="approval-card-tool">
              {toolName}
              {app ? <span className="font-normal text-ink-3"> · {app}</span> : null}
            </p>
          ) : null}
          {showReason ? (
            <p className={cx('text-[13.5px] text-ink-2', showTool && 'mt-0.5')} data-testid="approval-card-reason">
              {approval.reason}
            </p>
          ) : null}
          {pairs.length > 0 ? (
            <dl
              className={cx(
                'grid grid-cols-[minmax(72px,auto)_1fr] gap-x-3 gap-y-1 rounded-[16px] bg-accent-soft/60 px-3 py-2.5 text-[13px]',
                (showTool || showReason) && 'mt-2.5',
              )}
              data-testid="approval-card-args"
            >
              {pairs.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-ink-3">{k}</dt>
                  <dd className="min-w-0 break-words whitespace-pre-wrap text-ink">{v}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {attachments.length > 0 ? (
            <div
              className={cx(
                'rounded-[16px] bg-accent-soft/60 px-3 py-2.5 text-[12.5px]',
                (showTool || showReason || pairs.length > 0) && 'mt-2',
              )}
              data-testid="approval-card-attachments"
            >
              <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
                <Paperclip size={13} weight="bold" />
                <span>Attachments ({attachments.length})</span>
              </div>
              <ul className="space-y-1.5">
                {attachments.map((att) => {
                  const name = att.filename || 'attachment';
                  const renamed = Boolean(att.stored_filename && att.filename && att.stored_filename !== att.filename);
                  const href = `${API_PREFIX}/attachments/${encodeURIComponent(att.id)}`;
                  return (
                    <li
                      key={`${att.id}:${att.filename ?? ''}`}
                      className="rounded-[12px] border border-line bg-glass-strong/70 px-2.5 py-1.5"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        {att.missing ? (
                          <span className="truncate font-medium text-ink">{name}</span>
                        ) : (
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex min-w-0 items-center gap-1 truncate font-medium text-accent hover:underline"
                          >
                            <span className="truncate">{name}</span>
                            <ArrowSquareOut size={12} className="shrink-0" />
                          </a>
                        )}
                        {att.missing ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-stop-soft px-2 py-0.5 text-[11px] font-medium text-stop">
                            <WarningCircle size={11} weight="fill" />
                            Missing file
                          </span>
                        ) : null}
                      </div>
                      {!att.missing || renamed ? (
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-3">
                          {!att.missing ? (
                            <>
                              <span>{formatBytes(att.bytes)}</span>
                              <span aria-hidden="true">·</span>
                              <span className="break-all">{att.mime}</span>
                            </>
                          ) : null}
                          {renamed ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-stop">
                              <WarningCircle size={11} weight="fill" />
                              stored as {att.stored_filename}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          {approval.reviewer_verdict ? (
            <p className="mt-1.5 text-[12px] text-ink-3">Reviewer: {approval.reviewer_verdict.reason}</p>
          ) : null}
        </>
      ) : recovering ? (
        <p
          className="flex items-center gap-2 rounded-[16px] bg-accent-soft/60 px-3 py-2.5 text-[13px] text-ink-2"
          role="status"
          data-testid="approval-card-loading"
        >
          <Spinner size={14} /> Loading the details of this request…
        </p>
      ) : (
        <div
          className="rounded-[16px] bg-accent-soft/60 px-3 py-2.5 text-[13px] text-ink-2"
          data-testid="approval-card-blind"
        >
          <p>
            The details of this request (what it would run, and with which arguments) did not load, so it cannot be
            approved from here.{' '}
            {review && review.threadId === null
              ? `Use “${review.label}” to see it in context, look again, or reject it.`
              : 'Look again, or reject it.'}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button
              size="sm"
              variant="quiet"
              className="shadow-none"
              onClick={(e) => {
                e.stopPropagation();
                retry();
              }}
              icon={<ArrowClockwise size={13} weight="bold" />}
              data-testid="approval-card-retry"
            >
              Look again
            </Button>
            {review && review.threadId !== null ? (
              <Link
                to="/convo/$threadId"
                params={{ threadId: String(review.threadId) }}
                className={buttonClass('quiet', 'sm', 'shadow-none')}
                onClick={(e) => e.stopPropagation()}
                data-testid="approval-card-review"
              >
                <ArrowsOutSimple size={13} weight="bold" /> {review.label}
              </Link>
            ) : null}
          </div>
        </div>
      )}

      {state === 'pending' ? (
        rejecting ? (
          <form
            className="mt-3 flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              submit('reject');
            }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <label className="sr-only" htmlFor={`card-note-${id}`}>
              Tell it why (optional)
            </label>
            <input
              id={`card-note-${id}`}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Tell it why (optional)"
              // biome-ignore lint/a11y/noAutofocus: the field appears in response to pressing Reject
              autoFocus
              className="h-10 min-w-0 rounded-full border border-line bg-glass-strong px-4 text-ink outline-none focus:border-accent"
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setRejecting(false)}>
                Back
              </Button>
              <Button
                size="sm"
                type="submit"
                variant="stop"
                loading={decide.isPending}
                icon={<X size={14} weight="bold" />}
              >
                Reject
              </Button>
            </div>
          </form>
        ) : (
          <div className="mt-3 flex gap-2">
            {approval ? (
              <Button
                size="sm"
                variant="go"
                loading={decide.isPending && decide.variables?.decision === 'approve'}
                disabled={decide.isPending}
                onClick={(e) => {
                  e.stopPropagation();
                  submit('approve');
                }}
                icon={<Check size={14} weight="bold" />}
                data-testid="approval-card-approve"
              >
                Approve
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={decide.isPending}
              onClick={(e) => {
                e.stopPropagation();
                setRejecting(true);
              }}
            >
              Reject
            </Button>
          </div>
        )
      ) : (
        <p
          className={cx(
            'mt-3 inline-flex items-center gap-1.5 text-[13.5px] font-medium',
            state === 'approved' ? 'text-go' : state === 'rejected' ? 'text-stop' : 'text-ink-3',
          )}
          data-testid="approval-card-decided"
        >
          {state === 'approved' ? (
            <Check size={14} weight="bold" />
          ) : state === 'rejected' ? (
            <X size={14} weight="bold" />
          ) : null}
          {state === 'approved'
            ? 'Approved'
            : state === 'rejected'
              ? `Rejected${approval?.note ? `: ${approval.note}` : ''}`
              : 'Expired without a decision'}
        </p>
      )}
    </div>
  );
}
