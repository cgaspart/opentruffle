import type { Node, ToolCallNodeData, ToolResultNodeData } from '@opentruffle/shared';
import { ArrowSquareOut, CaretRight, Sparkle, XCircle } from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { useId, useState } from 'react';
import { cx } from '../../components/ui/cx';
import { liveContent } from '../../lib/convo';
import { useStreamBuffer } from '../../lib/stores';
import { humanizeTool, listPhrase, prettyJson } from './format';
import { ToolIcon, useToolIcons } from './ToolIcon';
import { signInLinkOf } from './tool-icons';

function TraceThinkingItem({ node }: { node: Node }) {
  const buf = useStreamBuffer(node.id);
  const text = liveContent(node, buf?.thinking || buf?.text);
  return (
    <li className="font-serif text-[15.5px] leading-relaxed whitespace-pre-wrap text-ink-2 italic">{text || '…'}</li>
  );
}

function TraceToolCallItem({
  node,
  result,
  icons,
}: {
  node: Node;
  result: Node | undefined;
  icons: Record<string, string> | undefined;
}) {
  const buf = useStreamBuffer(node.id);
  const d = (node.data ?? {}) as Partial<ToolCallNodeData>;
  const rd = (result?.data ?? {}) as Partial<ToolResultNodeData>;
  const argsLive = buf?.tool_args;
  const hasSavedArgs =
    d.args !== undefined &&
    d.args !== null &&
    (typeof d.args !== 'object' || Object.keys(d.args as Record<string, unknown>).length > 0);
  const argsText = argsLive ? (hasSavedArgs ? `${prettyJson(d.args)}${argsLive}` : argsLive) : prettyJson(d.args);
  const signIn = rd.is_error ? null : signInLinkOf(rd.result, window.location.origin);
  return (
    <li className="text-[13px]" data-testid="trace-call">
      <p className="flex items-center gap-1.5 font-medium text-ink">
        <span className="text-accent">
          <ToolIcon name={d.name ?? 'tool'} args={d.args} icons={icons} />
        </span>
        {humanizeTool(d.name ?? 'tool')} <code className="font-mono text-[11.5px] text-ink-3">{d.name}</code>
      </p>
      <pre className="mt-1 max-h-48 overflow-auto rounded-[12px] bg-accent-soft px-3 py-2 font-mono text-[12px] whitespace-pre-wrap text-ink-2">
        {argsText}
      </pre>
      {result ? (
        <pre
          className={cx(
            'mt-1.5 max-h-48 overflow-auto rounded-[12px] px-3 py-2 font-mono text-[12px] whitespace-pre-wrap',
            rd.is_error ? 'bg-stop-soft text-stop' : 'bg-go-soft text-ink-2',
          )}
        >
          {prettyJson(rd.result ?? result.content, 1600)}
        </pre>
      ) : null}
      {signIn ? (
        <a
          href={signIn}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-accent-soft px-3 py-1 text-[12.5px] font-medium text-accent hover:underline"
          data-testid="trace-sign-in"
        >
          Open the sign-in page <ArrowSquareOut size={12} />
        </a>
      ) : null}
    </li>
  );
}

/**
 * Thinking and tool calls, collapsed above the answer (§1.2 C16). One line summarises what
 * happened; expanding shows the reasoning text and each call with its arguments and result.
 */
export function Trace({ nodes, active }: { nodes: Node[]; active: boolean }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const icons = useToolIcons();
  if (nodes.length === 0) return null;

  const thinking = nodes.filter((n) => n.kind === 'thinking');
  const calls = nodes.filter((n) => n.kind === 'tool_call');
  const results = new Map<string, Node>();
  for (const n of nodes) {
    if (n.kind !== 'tool_result') continue;
    const d = n.data as Partial<ToolResultNodeData> | null;
    if (d?.tool_call_id) results.set(d.tool_call_id, n);
  }
  const streamingThought = thinking.some((n) => n.status === 'streaming');
  const pendingCall = calls.some((c) => {
    const id = (c.data as Partial<ToolCallNodeData> | null)?.tool_call_id;
    return c.status === 'streaming' || (id ? !results.has(id) : false);
  });
  const toolNames = calls.map((c) => humanizeTool((c.data as Partial<ToolCallNodeData> | null)?.name ?? 'tool'));
  const failed = [...results.values()].some((r) => (r.data as Partial<ToolResultNodeData> | null)?.is_error);

  let summary: string;
  if (active && streamingThought) summary = 'Thinking';
  else if (active && pendingCall) summary = `Using ${listPhrase(toolNames.slice(-1))}`;
  else if (calls.length > 0)
    summary =
      thinking.length > 0 ? `Thought it through, then used ${listPhrase(toolNames)}` : `Used ${listPhrase(toolNames)}`;
  else summary = 'Thought it through';

  const working = active && (streamingThought || pendingCall);

  return (
    <div className="mb-2" data-testid="trace">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="group -ml-2 inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-1 text-[13.5px] text-ink-3 transition-colors hover:bg-accent-soft hover:text-ink-2"
      >
        {calls.length > 0 ? (
          <ToolIcon
            name={(calls.at(-1)?.data as Partial<ToolCallNodeData> | null)?.name ?? 'tool'}
            args={(calls.at(-1)?.data as Partial<ToolCallNodeData> | null)?.args}
            icons={icons}
          />
        ) : (
          <Sparkle size={14} weight="duotone" />
        )}
        <span className={cx('truncate', working && 'ot-shimmer')}>{summary}</span>
        {failed ? <XCircle size={14} className="text-stop" weight="fill" aria-label="A tool failed" /> : null}
        <CaretRight size={12} className={cx('shrink-0 transition-transform', open && 'rotate-90')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            id={panelId}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <ol className="mt-1 ml-1 flex flex-col gap-3 border-l border-line py-1 pl-4">
              {nodes.map((n) => {
                if (n.kind === 'thinking') {
                  return <TraceThinkingItem key={n.id} node={n} />;
                }
                if (n.kind === 'tool_call') {
                  const d = (n.data ?? {}) as Partial<ToolCallNodeData>;
                  const res = d.tool_call_id ? results.get(d.tool_call_id) : undefined;
                  return <TraceToolCallItem key={n.id} node={n} result={res} icons={icons} />;
                }
                return null;
              })}
            </ol>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
