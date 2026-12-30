import {
  ContextItemNodeData,
  type Node,
  type ServerTask,
  type ServerTaskFileChange,
  type ServerTaskStep,
  serverTaskOpen,
} from '@opentruffle/shared';
import {
  ArrowCounterClockwise,
  ArrowSquareOut,
  CaretDown,
  Check,
  CheckCircle,
  Cpu,
  Key,
  ShieldCheck,
  StopCircle,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { useState } from 'react';
import { Button, buttonClass } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { isHttpUrl } from '../../lib/markdown';
import {
  useApproveServerTask,
  useCancelServerTask,
  useRejectServerTask,
  useServerTaskDetail,
  useUndoServerTask,
} from '../../lib/server-tasks';
import { formatBytes } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';

function statusTone(status: ServerTask['status']): string {
  switch (status) {
    case 'done':
      return 'text-go';
    case 'failed':
    case 'uncertain':
      return 'text-stop';
    case 'awaiting_approval':
    case 'awaiting_login':
      return 'text-accent';
    case 'cancelled':
      return 'text-ink-3';
    default:
      return 'text-ink-2';
  }
}

function statusBadgeText(task: ServerTask): string {
  if (task.bytes_total && task.bytes_total > 0 && task.status === 'running') {
    return `${formatBytes(task.bytes_done ?? 0)} of ${formatBytes(task.bytes_total)}`;
  }
  if (task.progress_label) return task.progress_label;
  switch (task.status) {
    case 'queued':
      return 'Queued';
    case 'inspecting':
      return 'Inspecting machine';
    case 'awaiting_approval':
      return task.needs_enable ? 'Enable Server tasks to continue' : 'Waiting for approval';
    case 'awaiting_login':
      return task.login_label ?? 'Waiting for sign-in';
    case 'running':
      return 'Running';
    case 'verifying':
      return 'Verifying';
    case 'stopping':
      return 'Stopping after current package finishes';
    case 'done':
      return 'Done';
    case 'cancelled':
      return 'Stopped';
    case 'uncertain':
      return 'Needs verification';
    case 'failed':
      return 'Failed';
  }
}

function ApprovalBlock({ task }: { task: ServerTask }) {
  const approve = useApproveServerTask();
  const reject = useRejectServerTask();
  const plan = task.plan;
  const [selectedOptions, setSelectedOptions] = useState<string[]>(() =>
    (plan?.options ?? []).filter((o) => o.default_selected).map((o) => o.id),
  );
  const [remember, setRemember] = useState(false);

  if (!plan) return null;

  const toggleOption = (id: string) =>
    setSelectedOptions((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  const onApprove = () => {
    approve.mutate(
      {
        id: task.id,
        ...(task.needs_enable ? { enable_server_tasks: true } : {}),
        selected_options: selectedOptions,
        remember,
        plan_revision: plan.revision,
      },
      { onError: (e) => toast.error('Could not allow task', { body: errorMessage(e) }) },
    );
  };

  const onCancel = () => {
    reject.mutate({ id: task.id }, { onError: (e) => toast.error('Could not cancel task', { body: errorMessage(e) }) });
  };

  return (
    <div className="mt-3 rounded-[16px] bg-accent-soft/60 px-3.5 py-3 text-[13.5px]" data-testid="server-task-plan">
      <p className="font-medium text-ink">{plan.summary}</p>
      {plan.approval_reason ? <p className="mt-0.5 text-[12.5px] text-ink-2">{plan.approval_reason}</p> : null}

      <ul className="mt-2 space-y-1 text-[13px] text-ink-2">
        {plan.operations.map((op) => (
          <li key={op.op_id} className="flex items-start gap-2">
            <span className="mt-1 size-1.5 shrink-0 rounded-full bg-accent" />
            <span className={cx(op.already_satisfied && 'text-ink-3 line-through')}>
              {op.summary}
              {op.already_satisfied ? ' (already done)' : ''}
              {op.estimated_bytes ? ` · ${formatBytes(op.estimated_bytes)}` : ''}
            </span>
          </li>
        ))}
      </ul>

      {plan.options.length > 0 ? (
        <div className="mt-2.5 space-y-1.5 border-t border-line pt-2.5">
          {plan.options.map((opt) => (
            <label key={opt.id} className="flex cursor-pointer items-start gap-2 text-[13px] text-ink">
              <input
                type="checkbox"
                checked={selectedOptions.includes(opt.id)}
                onChange={() => toggleOption(opt.id)}
                className="mt-0.5 size-4 accent-[var(--accent)]"
              />
              <span>
                <span className="font-medium">{opt.label}</span>
                {opt.detail ? <span className="block text-[12px] text-ink-3">{opt.detail}</span> : null}
              </span>
            </label>
          ))}
        </div>
      ) : null}

      {plan.remember_key && plan.remember_label ? (
        <label className="mt-2.5 flex cursor-pointer items-center gap-2 border-t border-line pt-2.5 text-[13px] text-ink-2">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            className="size-4 accent-[var(--accent)]"
          />
          <span>Remember: {plan.remember_label}</span>
        </label>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant="go"
          loading={approve.isPending}
          disabled={approve.isPending || reject.isPending}
          onClick={onApprove}
          icon={<Check size={15} weight="bold" />}
          data-testid="server-task-allow"
        >
          {task.needs_enable ? 'Enable & allow this task' : 'Allow this task'}
        </Button>
        <Button
          variant="ghost"
          loading={reject.isPending}
          disabled={approve.isPending || reject.isPending}
          onClick={onCancel}
          icon={<X size={15} weight="bold" />}
          data-testid="server-task-decline"
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

function ChildTaskRow({ child }: { child: ServerTask }) {
  const cancel = useCancelServerTask();
  return (
    <div className="rounded-[14px] border border-line bg-glass px-3 py-2.5" data-testid="server-task-child">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="block truncate text-[13.5px] font-medium text-ink">{child.title}</span>
          <span className={cx('block text-[12.5px]', statusTone(child.status))}>{statusBadgeText(child)}</span>
        </div>
        {serverTaskOpen(child) ? (
          <Button variant="ghost" size="sm" loading={cancel.isPending} onClick={() => cancel.mutate(child.id)}>
            Stop
          </Button>
        ) : null}
      </div>
      {child.status === 'awaiting_approval' ? <ApprovalBlock task={child} /> : null}
      {child.status === 'awaiting_login' && child.login_url && isHttpUrl(child.login_url) ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <a
            href={child.login_url}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClass('primary')}
            data-testid="server-task-login"
          >
            <ArrowSquareOut size={15} /> {child.login_label ?? 'Sign in'}
          </a>
          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-3">
            <Spinner size={12} /> Resumes automatically after sign-in
          </span>
        </div>
      ) : null}
    </div>
  );
}

function StepsAndChanges({
  steps,
  fileChanges,
  task,
}: {
  steps: ServerTaskStep[];
  fileChanges: ServerTaskFileChange[];
  task: ServerTask;
}) {
  return (
    <div className="mt-3 space-y-2.5 border-t border-line pt-3 text-[13px]" data-testid="server-task-details">
      {steps.length > 0 ? (
        <div>
          <p className="mb-1 text-[12px] font-medium text-ink-3 uppercase">Steps</p>
          <ul className="space-y-1">
            {steps.map((s) => (
              <li key={s.id} className="flex items-start gap-2 text-ink-2">
                <span className="shrink-0 font-mono text-[11.5px] text-ink-3">[{s.status}]</span>
                <span className="min-w-0 break-words">
                  {s.title}
                  {s.progress_text ? <span className="text-ink-3"> — {s.progress_text}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {fileChanges.length > 0 ? (
        <div>
          <p className="mb-1 text-[12px] font-medium text-ink-3 uppercase">Files changed</p>
          <ul className="space-y-1.5">
            {fileChanges.map((fc) => (
              <li key={fc.id} className="rounded-[12px] bg-accent-soft/50 px-2.5 py-2">
                <div className="flex items-center gap-2 font-mono text-[12px] text-ink">
                  <span className="uppercase text-ink-3">{fc.action}</span>
                  <span className="truncate">{fc.path}</span>
                  {fc.undone_at ? <span className="text-ink-3">(undone)</span> : null}
                </div>
                {fc.diff_preview ? (
                  <pre className="mt-1 max-h-32 overflow-x-auto whitespace-pre-wrap font-mono text-[11.5px] text-ink-2">
                    {fc.diff_preview}
                  </pre>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {task.verification ? (
        <div>
          <p className="mb-1 text-[12px] font-medium text-ink-3 uppercase">Verification</p>
          <ul className="space-y-1">
            {task.verification.checks.map((c) => (
              <li key={c.name} className="flex items-center gap-1.5 text-ink-2">
                {c.ok ? (
                  <CheckCircle size={14} weight="fill" className="shrink-0 text-go" />
                ) : (
                  <WarningCircle size={14} weight="fill" className="shrink-0 text-stop" />
                )}
                <span>
                  <strong className="font-medium text-ink">{c.name}</strong>: {c.detail}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {task.recovery_actions.length > 0 ? (
        <div>
          <p className="mb-1 text-[12px] font-medium text-ink-3 uppercase">Recovery</p>
          <ul className="list-disc pl-4 text-ink-2">
            {task.recovery_actions.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Single Convo card tracking a background server task (docs/server-tasks.md).
 * Shows live progress + Stop while running, bounded one-decision approval inline,
 * external sign-in links that auto-resume, Undo for file edits, and expandable details.
 */
export function ServerTaskCard({ node }: { node: Node }) {
  const parsed = ContextItemNodeData.safeParse(node.data ?? {});
  const data = parsed.success ? parsed.data : {};
  const taskId = data.server_task_id;
  const { data: detail } = useServerTaskDetail(taskId);
  const cancel = useCancelServerTask();
  const undo = useUndoServerTask();
  const [expanded, setExpanded] = useState(false);

  const task = detail?.task;
  const title = task?.title ?? data.title ?? 'Server task';
  const status = task?.status ?? data.server_task_status ?? 'queued';
  const active = task ? serverTaskOpen(task) : !['done', 'failed', 'cancelled', 'uncertain'].includes(status);
  const needsAttention = status === 'awaiting_approval' || status === 'awaiting_login';
  const pct =
    task?.bytes_total && task.bytes_total > 0
      ? Math.min(100, Math.round(((task.bytes_done ?? 0) / task.bytes_total) * 100))
      : null;

  return (
    <section
      aria-label="Server task"
      data-testid="server-task-card"
      data-task-id={taskId}
      data-status={status}
      className={cx(
        'glass-strong w-full max-w-[600px] rounded-[22px] p-4',
        needsAttention && 'shadow-[0_0_0_1px_var(--amber),var(--shadow-float)]',
      )}
    >
      <header className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
            {status === 'awaiting_approval' ? (
              <ShieldCheck size={17} weight="duotone" />
            ) : status === 'awaiting_login' ? (
              <Key size={17} weight="duotone" />
            ) : (
              <Cpu size={17} weight="duotone" />
            )}
          </span>
          <div className="min-w-0">
            <h3 className="text-[15px] font-semibold leading-snug text-ink">{title}</h3>
            <p className={cx('mt-0.5 flex items-center gap-1.5 text-[13px]', statusTone(status))}>
              {active && !needsAttention ? <Spinner size={12} /> : null}
              <span>{task ? statusBadgeText(task) : node.content}</span>
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {active && task ? (
            <Button
              variant="ghost"
              size="sm"
              loading={cancel.isPending}
              onClick={() =>
                cancel.mutate(task.id, {
                  onError: (e) => toast.error('Could not stop task', { body: errorMessage(e) }),
                })
              }
              icon={<StopCircle size={15} />}
              data-testid="server-task-stop"
            >
              Stop
            </Button>
          ) : null}
          {task?.can_undo ? (
            <Button
              variant="ghost"
              size="sm"
              loading={undo.isPending}
              onClick={() =>
                undo.mutate(
                  { id: task.id },
                  {
                    onSuccess: (r) =>
                      r.restored.length
                        ? toast.success(`Restored ${r.restored.length} file(s)`)
                        : toast.error('Nothing restored', { body: r.skipped.map((s) => s.reason).join('; ') }),
                    onError: (e) => toast.error('Undo failed', { body: errorMessage(e) }),
                  },
                )
              }
              icon={<ArrowCounterClockwise size={14} />}
              data-testid="server-task-undo"
            >
              Undo
            </Button>
          ) : null}
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((e) => !e)}
            className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[12.5px] font-medium text-ink-3 hover:bg-accent-soft hover:text-ink"
            data-testid="server-task-expand"
          >
            Details
            <CaretDown size={12} className={cx('transition-transform', expanded && 'rotate-180')} />
          </button>
        </div>
      </header>

      {pct !== null && active ? (
        <div
          className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-line"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${pct}%` }} />
        </div>
      ) : null}

      {task?.summary && !active ? <p className="mt-2 text-[13.5px] text-ink-2">{task.summary}</p> : null}
      {task?.error && status === 'failed' ? <p className="mt-1.5 text-[13px] text-stop">{task.error}</p> : null}

      {task?.status === 'awaiting_approval' && task.kind !== 'composite' ? <ApprovalBlock task={task} /> : null}

      {task?.status === 'awaiting_login' && task.login_url && isHttpUrl(task.login_url) ? (
        <div className="mt-3 flex flex-wrap items-center gap-2.5">
          <a
            href={task.login_url}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClass('primary')}
            data-testid="server-task-login"
          >
            <ArrowSquareOut size={15} /> {task.login_label ?? 'Sign in'}
          </a>
          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-3">
            <Spinner size={12} /> Resumes automatically once signed in
          </span>
        </div>
      ) : null}

      {detail?.children.length ? (
        <div className="mt-3 space-y-2">
          {detail.children.map((ch) => (
            <ChildTaskRow key={ch.id} child={ch} />
          ))}
        </div>
      ) : null}

      {expanded && detail ? (
        <StepsAndChanges steps={detail.steps} fileChanges={detail.file_changes} task={detail.task} />
      ) : null}
    </section>
  );
}
