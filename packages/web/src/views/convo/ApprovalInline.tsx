import { API_PREFIX, type Approval, type ApprovalNodeData, type Node } from '@opentruffle/shared';
import { ArrowSquareOut, Check, Paperclip, ShieldCheck, WarningCircle, X } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { useApproval, useDecideApproval } from '../../lib/convo';
import { formatBytes } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';
import { argPairs, humanizeTool, toolApp } from './format';

const ATTACHMENT_ARG_KEYS = new Set(['attachments', 'attachment_ids', 'attachment_id']);

function stripAttachmentArgs(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  return Object.fromEntries(
    Object.entries(args as Record<string, unknown>).filter(([k]) => !ATTACHMENT_ARG_KEYS.has(k)),
  );
}

type Shown = 'pending' | 'approved' | 'rejected' | 'expired' | 'decided';

export function approvalState(node: Node, approval: Approval | undefined): Shown {
  if (approval) return approval.state;
  // The approval node mirrors the decision (ApprovalNodeData.state) once it is made.
  const mirrored = (node.data as Partial<ApprovalNodeData> | null)?.state;
  if (mirrored) return mirrored;
  if (node.pending_user_response || node.status === 'pending') return 'pending';
  return 'decided';
}

/**
 * Inline approval (§1.2 C15, §4.3). The approval itself (tool, arguments, reason, reviewer
 * verdict) comes from `approval.created` / `approval.decided` events, or from
 * `GET /approvals/:id` on a cold load. While the details are unknown (loading, or the request
 * failed) the card never offers Approve: approving something whose arguments the person cannot
 * see would defeat the point of asking; rejecting is always safe.
 */
export function ApprovalInline({ node }: { node: Node }) {
  const id = (node.data as Partial<ApprovalNodeData> | null)?.approval_id ?? '';
  const { data: approval } = useApproval(id);
  const decide = useDecideApproval();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const state = approvalState(node, approval);
  const tool = approval?.tool;
  const attachments = approval?.attachments ?? [];
  const pairs = approval ? argPairs(attachments.length ? stripAttachmentArgs(approval.args) : approval.args) : [];
  const app = tool ? toolApp(tool) : null;
  const blind = !approval;

  const submit = (decision: 'approve' | 'reject') =>
    decide.mutate(
      { id, decision, ...(decision === 'reject' && note.trim() ? { note: note.trim() } : {}) },
      { onError: (e) => toast.error('Decision not saved', { body: errorMessage(e) }) },
    );

  return (
    <section
      aria-label="Approval request"
      data-testid="approval"
      data-state={state}
      className={cx(
        'glass-strong w-full max-w-[560px] rounded-[24px] p-4 sm:p-5',
        state === 'pending' && 'shadow-[0_0_0_1px_var(--amber),var(--shadow-float)]',
      )}
    >
      <header className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
          <ShieldCheck size={19} weight="duotone" />
        </span>
        <div className="min-w-0">
          <h3 className="font-serif text-[19px] leading-snug text-ink">
            {tool ? `${humanizeTool(tool)}?` : 'Your assistant is asking for approval'}
          </h3>
          {blind ? null : (
            <p className="mt-0.5 text-[13.5px] text-ink-2">
              {approval.reason}
              {app ? <span className="text-ink-3"> Through {app}.</span> : null}
            </p>
          )}
        </div>
      </header>

      {pairs.length > 0 ? (
        <dl className="mt-3 grid grid-cols-[minmax(84px,auto)_1fr] gap-x-4 gap-y-1.5 rounded-[16px] bg-accent-soft/60 px-3.5 py-3 text-[13.5px]">
          {pairs.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-ink-3 capitalize">{k}</dt>
              <dd className="min-w-0 break-words whitespace-pre-wrap text-ink">{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {attachments.length > 0 ? (
        <div
          className="mt-2.5 rounded-[16px] bg-accent-soft/60 px-3.5 py-3 text-[13px]"
          data-testid="approval-attachments"
        >
          <div className="mb-2 flex items-center gap-1.5 text-[12px] font-medium text-ink-3">
            <Paperclip size={14} weight="bold" />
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
                  className="rounded-[12px] border border-line bg-glass-strong/70 px-3 py-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {att.missing ? (
                      <span className="truncate font-medium text-ink">{name}</span>
                    ) : (
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-w-0 items-center gap-1 truncate font-medium text-accent hover:underline"
                      >
                        <span className="truncate">{name}</span>
                        <ArrowSquareOut size={13} className="shrink-0" />
                      </a>
                    )}
                    {att.missing ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-stop-soft px-2 py-0.5 text-[11.5px] font-medium text-stop">
                        <WarningCircle size={12} weight="fill" />
                        Missing file
                      </span>
                    ) : null}
                  </div>
                  {!att.missing || renamed ? (
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-3">
                      {!att.missing ? (
                        <>
                          <span>{formatBytes(att.bytes)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="break-all">{att.mime}</span>
                        </>
                      ) : null}
                      {renamed ? (
                        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-stop">
                          <WarningCircle size={12} weight="fill" />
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

      {blind && state === 'pending' ? (
        <div className="mt-3 rounded-[16px] bg-accent-soft/60 px-3.5 py-3 text-[13.5px]" data-testid="approval-blind">
          {node.content ? <p className="whitespace-pre-wrap break-words text-ink">{node.content}</p> : null}
          <p className={cx('text-ink-2', node.content && 'mt-2')}>
            The details of this request (what it would run, and with which arguments) did not load, so it cannot be
            approved from here. Reject it, or reopen the app while connected to see the full request.
          </p>
        </div>
      ) : null}

      {approval?.reviewer_verdict ? (
        <p className="mt-2 text-[12.5px] text-ink-3">Reviewer: {approval.reviewer_verdict.reason}</p>
      ) : null}

      {state === 'pending' ? (
        rejecting ? (
          <form
            className="mt-4 flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              submit('reject');
            }}
          >
            <label className="sr-only" htmlFor={`note-${id}`}>
              Tell it why (optional)
            </label>
            <input
              id={`note-${id}`}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Tell it why (optional)"
              // biome-ignore lint/a11y/noAutofocus: the field appears in response to pressing Reject
              autoFocus
              className="h-10 min-w-0 shrink-0 rounded-full border border-line bg-glass-strong px-4 text-ink outline-none focus:border-accent sm:flex-1"
            />
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setRejecting(false)}>
                Back
              </Button>
              <Button type="submit" variant="stop" loading={decide.isPending} icon={<X size={15} weight="bold" />}>
                Reject
              </Button>
            </div>
          </form>
        ) : (
          <div className="mt-4 flex gap-2">
            {blind ? null : (
              <Button
                variant="go"
                loading={decide.isPending && decide.variables?.decision === 'approve'}
                disabled={decide.isPending}
                onClick={() => submit('approve')}
                icon={<Check size={15} weight="bold" />}
              >
                Approve
              </Button>
            )}
            <Button variant="ghost" disabled={decide.isPending} onClick={() => setRejecting(true)}>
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
              : state === 'expired'
                ? 'Expired without a decision'
                : 'Already decided'}
        </p>
      )}
    </section>
  );
}
