import type { ActionNodeData, Node } from '@opentruffle/shared';
import { CheckCircle, WarningCircle } from '@phosphor-icons/react';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { useStreamBuffer } from '../../lib/stores';
import { ToolIcon, useToolIcons } from './ToolIcon';

/** Inline status chip for an action ("Booking a table for 7pm", §1.2 C8). */
export function ActionChip({ node }: { node: Node }) {
  const d = (node.data ?? {}) as Partial<ActionNodeData>;
  const buf = useStreamBuffer(node.id);
  const status = d.status ?? (node.status === 'error' ? 'error' : node.status === 'streaming' ? 'running' : 'ok');
  const progress = buf?.progress || d.progress;
  const icons = useToolIcons();
  return (
    <div
      className={cx(
        'inline-flex max-w-full items-center gap-2 rounded-full border py-1.5 pr-3.5 pl-2 text-[13.5px]',
        status === 'error' ? 'border-stop/30 bg-stop-soft text-stop' : 'border-line bg-glass text-ink',
      )}
      data-testid="action-chip"
      data-status={status}
    >
      <span
        className={cx(
          'flex size-6 shrink-0 items-center justify-center rounded-full',
          status === 'running' && 'bg-accent-soft text-accent',
          status === 'ok' && 'bg-go-soft text-go',
        )}
      >
        {status === 'running' ? (
          <Spinner size={13} />
        ) : status === 'ok' ? (
          <CheckCircle size={16} weight="fill" />
        ) : (
          <WarningCircle size={16} weight="fill" />
        )}
      </span>
      {d.tool ? (
        <span className="text-ink-3" title={d.tool}>
          <ToolIcon name={d.tool} icons={icons} size={13} />
        </span>
      ) : null}
      <span className="truncate font-medium">{d.label ?? (node.content || 'Working')}</span>
      {progress && status === 'running' ? <span className="truncate text-ink-3">{progress}</span> : null}
    </div>
  );
}
