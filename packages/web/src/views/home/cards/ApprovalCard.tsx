import type { Approval } from '@opentruffle/shared';
import { Check, X } from '@phosphor-icons/react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import { useDecideApproval } from '../../../lib/convo';
import { qk } from '../../../lib/query';
import { errorMessage, toast } from '../../../lib/toast';
import { argPairs, humanizeTool, toolApp } from '../../convo/format';
import type { CardRendererProps } from './types';

/**
 * A proactive write waiting for a yes (H8: proactive writes default to an approval card).
 *
 * The approval's details (tool, arguments, reason) arrive only with `approval.created` /
 * `approval.decided` events: the contract has no `GET /approvals/:id`. As in Convo, Approve is
 * offered only when those details are on screen; otherwise the card explains and offers Reject
 * (always safe) plus its own buttons (typically a link to the approval in Convo).
 */
export function ApprovalCard({ data }: CardRendererProps<'approval'>) {
  const id = data.approval_id;
  const { data: approval } = useQuery<Approval>({ queryKey: qk.approval(id), queryFn: skipToken });
  const decide = useDecideApproval();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const state = approval?.state ?? 'pending';
  const pairs = approval ? argPairs(approval.args, 6) : [];
  const app = approval ? toolApp(approval.tool) : null;

  const submit = (decision: 'approve' | 'reject') =>
    decide.mutate(
      { id, decision, ...(decision === 'reject' && note.trim() ? { note: note.trim() } : {}) },
      { onError: (e) => toast.error('Decision not saved', { body: errorMessage(e) }) },
    );

  return (
    <div data-testid="approval-card" data-state={state} data-blind={!approval}>
      {approval ? (
        <>
          <p className="text-[14px] font-medium text-ink">
            {humanizeTool(approval.tool)}
            {app ? <span className="font-normal text-ink-3"> · {app}</span> : null}
          </p>
          {approval.reason ? <p className="mt-0.5 text-[13.5px] text-ink-2">{approval.reason}</p> : null}
          {pairs.length > 0 ? (
            <dl className="mt-2.5 grid grid-cols-[minmax(72px,auto)_1fr] gap-x-3 gap-y-1 rounded-[16px] bg-accent-soft/60 px-3 py-2.5 text-[13px]">
              {pairs.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-ink-3 capitalize">{k}</dt>
                  <dd className="min-w-0 break-words whitespace-pre-wrap text-ink">{v}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {approval.reviewer_verdict ? (
            <p className="mt-1.5 text-[12px] text-ink-3">Reviewer: {approval.reviewer_verdict.reason}</p>
          ) : null}
        </>
      ) : (
        <p
          className="rounded-[16px] bg-accent-soft/60 px-3 py-2.5 text-[13px] text-ink-2"
          data-testid="approval-card-blind"
        >
          The details of this request (what it would run, and with which arguments) did not load, so it cannot be
          approved from here. Reject it, or reopen the app while connected to see the full request.
        </p>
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
