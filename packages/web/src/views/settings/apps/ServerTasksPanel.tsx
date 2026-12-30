import type { Settings } from '@opentruffle/shared';
import { StopCircle } from '@phosphor-icons/react';
import { useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import { useSettings } from '../../../lib/auth';
import { useRecentServerTasks, useStopAllServerTasks } from '../../../lib/server-tasks';
import { ServerTaskDetail, taskStatusLabels } from '../../convo/ServerTaskCard';
import { usePatchSettings } from '../data';
import { Loaded, Panel } from '../ui';

const modes: { value: Settings['server_tasks']; label: string; hint: string }[] = [
  { value: 'off', label: 'Off', hint: 'Stop current tasks and block new ones.' },
  { value: 'ask', label: 'Ask once per task', hint: 'Review the goal in chat before work starts.' },
  { value: 'auto', label: 'Automatic', hint: 'Run direct owner requests without confirmation.' },
];

export function ServerTasksPanel() {
  const query = useSettings();
  const update = usePatchSettings();
  const stop = useStopAllServerTasks();
  const name = useId();
  const [expanded, setExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const recent = useRecentServerTasks(expanded);
  return (
    <Panel
      title="Server tasks"
      testId="server-tasks-policy"
      description="Background agents can run Bash, install software and change or delete files with the OpenTruffle account’s permissions."
      actions={
        <Button variant="stop" icon={<StopCircle size={17} />} loading={stop.isPending} onClick={() => stop.mutate()}>
          Stop all tasks
        </Button>
      }
    >
      <Loaded query={query}>
        {(settings) => (
          <>
            <div role="radiogroup" aria-label="Server access" className="grid gap-2 sm:grid-cols-3">
              {modes.map(({ value, label, hint }) => {
                const selected = settings.server_tasks === value;
                return (
                  <label
                    key={value}
                    className={cx(
                      'flex cursor-pointer flex-col gap-1 rounded-[18px] border px-3.5 py-3',
                      selected ? 'border-accent bg-accent-soft' : 'border-line hover:border-line-strong',
                    )}
                  >
                    <span className="flex items-center gap-2 text-[14.5px] font-medium text-ink">
                      <input
                        type="radio"
                        name={name}
                        checked={selected}
                        disabled={update.isPending}
                        onChange={() => update.mutate({ server_tasks: value })}
                        className="size-4 accent-[var(--accent)]"
                      />
                      {label}
                    </span>
                    <span className="text-[13px] text-ink-3">{hint}</span>
                  </label>
                );
              })}
            </div>
            <p className="mt-3 text-[13px] text-ink-2">
              {settings.airgap
                ? 'Air-gap mode stops active tasks and blocks new ones.'
                : settings.server_tasks === 'auto'
                  ? 'Automatic mode gives the agent shell access without review. Use it only if you trust the agent with this account.'
                  : 'Ask in Main or a side chat. File tools support Undo. Shell commands can make permanent changes.'}
            </p>
          </>
        )}
      </Loaded>
      <details className="mt-3 border-t border-line pt-3" onToggle={(e) => setExpanded(e.currentTarget.open)}>
        <summary className="cursor-pointer text-sm font-medium text-ink">Recent tasks</summary>
        {expanded ? (
          <Loaded query={recent}>
            {(tasks) => (
              <div className="mt-2 grid min-w-0 gap-1">
                {tasks.length === 0 ? <p className="text-sm text-ink-3">No server tasks yet.</p> : null}
                {tasks.map((t) => (
                  <div key={t.id} className="min-w-0">
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 rounded-xl px-2 py-2.5 text-left text-sm hover:bg-accent-soft"
                      aria-expanded={selectedId === t.id}
                      onClick={() => setSelectedId(selectedId === t.id ? undefined : t.id)}
                    >
                      <span className="flex-1 truncate text-ink">{t.goal}</span>
                      <span className="shrink-0 text-xs text-ink-2">{taskStatusLabels[t.status]}</span>
                    </button>
                    {selectedId === t.id ? <ServerTaskDetail id={t.id} /> : null}
                  </div>
                ))}
              </div>
            )}
          </Loaded>
        ) : null}
      </details>
    </Panel>
  );
}
