import { type Node, type ServerTaskStatus, serverTaskOpen } from '@opentruffle/shared';
import { ArrowCounterClockwise, TerminalWindow } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { useEvent } from '../../lib/events';
import { useServerTask } from '../../lib/server-tasks';
import { errorMessage } from '../../lib/toast';

export const taskStatusLabels: Record<ServerTaskStatus, string> = {
  awaiting_approval: 'Review task',
  queued: 'Queued',
  running: 'Running',
  awaiting_input: 'Needs your input',
  done: 'Finished',
  failed: 'Failed',
  cancelled: 'Stopped',
};
const terminal =
  'mt-2 max-h-52 overflow-auto whitespace-pre-wrap rounded-xl bg-ink/5 p-3 font-mono text-[12px] leading-5 text-ink-2';

export function ServerTaskCard({ node }: { node: Node }) {
  const id = String(node.data?.server_task_id ?? '');
  return (
    <div data-node-id={node.id}>
      <ServerTaskDetail key={id} id={id} />
    </div>
  );
}

export function ServerTaskDetail({ id }: { id: string }) {
  const { query, action } = useServerTask(id);
  const [answer, setAnswer] = useState('');
  const [output, setOutput] = useState('');
  useEvent('server_task.updated', (e) => {
    if (e.payload.task.id === id) setOutput(e.payload.output ?? '');
  });
  if (!query.data)
    return (
      <div className="py-2 text-center text-sm text-ink-3">
        {query.isError ? (
          <Button onClick={() => void query.refetch()}>Retry · {errorMessage(query.error)}</Button>
        ) : (
          'Loading server task…'
        )}
      </div>
    );
  const { task, steps } = query.data;
  const waiting = task.status === 'awaiting_approval';
  const question = task.status === 'awaiting_input' ? steps.at(-1) : undefined;
  const open = serverTaskOpen(task);
  const changes = steps.filter((s) => s.change);
  const busy = action.isPending;
  return (
    <div className="flex min-w-0 justify-center">
      <section
        aria-label="Server task"
        data-testid="server-task"
        className="glass w-full min-w-0 max-w-[62ch] rounded-[22px] p-4 text-[14px] text-ink [overflow-wrap:anywhere]"
      >
        <header className="flex items-center gap-2 text-[13px] font-medium">
          <TerminalWindow size={18} className="text-accent" />
          Server task
          <span
            role="status"
            className={cx(
              'ml-auto flex items-center gap-2',
              task.status === 'failed' ? 'text-stop' : task.status === 'done' ? 'text-go' : 'text-ink-2',
            )}
          >
            {task.status === 'running' ? <Spinner size={13} /> : null}
            {taskStatusLabels[task.status]}
          </span>
        </header>
        <p className="mt-2 whitespace-pre-wrap text-[15px] font-medium">{task.goal}</p>
        {waiting ? (
          <p className="mt-1 text-[13px] text-ink-2">
            Allow this agent to run commands and change files as the OpenTruffle account for this task. Shell changes
            can be permanent.
          </p>
        ) : (
          <p className="mt-1 whitespace-pre-wrap text-ink-2">{task.message}</p>
        )}
        {task.status === 'running' && output ? <pre className={terminal}>{output}</pre> : null}
        {question?.tool === 'ask_user' ? (
          <form
            className="mt-3 flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (answer.trim())
                action.mutate({ type: 'answer', question_id: question.id, answer }, { onSuccess: () => setAnswer('') });
            }}
          >
            <input
              aria-label="Answer"
              className="min-w-0 flex-1 rounded-xl border border-line bg-transparent px-3 text-base"
              value={answer}
              maxLength={4000}
              placeholder="Reply without sharing secrets"
              onChange={(e) => setAnswer(e.target.value)}
            />
            <Button type="submit" variant="primary" disabled={busy || !answer.trim()}>
              Resume
            </Button>
          </form>
        ) : null}
        {open ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {waiting ? (
              <Button variant="primary" disabled={busy} onClick={() => action.mutate({ type: 'approve' })}>
                Allow task
              </Button>
            ) : null}
            <Button
              variant={waiting ? 'quiet' : 'stop'}
              disabled={busy}
              onClick={() => action.mutate({ type: 'cancel' })}
            >
              {waiting ? 'Decline' : 'Stop task'}
            </Button>
          </div>
        ) : null}
        {steps.length ? (
          <details className="mt-3 border-t border-line pt-2">
            <summary className="cursor-pointer text-[13px] font-medium text-ink-2">
              {steps.length} {steps.length === 1 ? 'step' : 'steps'}
              {changes.length ? ` · ${changes.length} file ${changes.length === 1 ? 'change' : 'changes'}` : ''}
            </summary>
            <ol className="mt-2 space-y-3">
              {steps.map((s) => (
                <li key={s.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <code
                      className={cx('min-w-0 whitespace-pre-wrap text-[12.5px]', s.failed ? 'text-stop' : 'text-ink')}
                    >
                      {s.failed ? 'Failed · ' : ''}
                      {s.label}
                    </code>
                    {s.change?.undone ? (
                      <span className="text-xs text-ink-3">Undone</span>
                    ) : s.change && !open ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        icon={<ArrowCounterClockwise size={14} />}
                        onClick={() => action.mutate({ type: 'undo', step_id: s.id })}
                      >
                        Undo
                      </Button>
                    ) : null}
                  </div>
                  {s.output ? <pre className={terminal}>{s.change?.diff ?? s.output}</pre> : null}
                </li>
              ))}
            </ol>
          </details>
        ) : null}
      </section>
    </div>
  );
}
