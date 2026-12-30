import type { Card, CardAction } from '@opentruffle/shared';
import { ArrowSquareOut, Check, ShieldCheck } from '@phosphor-icons/react';
import { useRouter } from '@tanstack/react-router';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { toast } from '../../lib/toast';
import { engageCard, useCardAction } from './data';
import { namedIcon } from './icons';
import { classifyHref } from './links';

/**
 * Card buttons (§4.8, H5). `tool` actions run through `POST /home/cards/:id/action` (the
 * permission gate decides: done, approval required, or error); `confirm: true` asks first.
 * `navigate` actions open in-app screens with the router, box pages and outside links in a new tab.
 */

export interface RunOptions {
  /** No success toast (transport controls show their result in the card itself). */
  quiet?: boolean;
  /** Called once the tool action settles: true only when it ran (`status: 'done'`). */
  onResult?: (ran: boolean) => void;
}

export interface ActionRunner {
  run(action: CardAction, o?: RunOptions): void;
  /** Id of the action whose request is in flight. */
  pendingId: string | null;
  /** The action waiting for the person to confirm. */
  confirming: CardAction | null;
  confirm(): void;
  cancel(): void;
  /** Ids that just finished, shown with a check for a moment. */
  doneId: string | null;
}

export function useActionRunner(card: Card): ActionRunner {
  const router = useRouter();
  const mutation = useCardAction(card.id);
  const [confirmingState, setConfirmingState] = useState<{ action: CardAction; options: RunOptions } | null>(null);
  const [doneId, setDoneId] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => (timer.current ? clearTimeout(timer.current) : undefined), []);

  const execute = useCallback(
    (action: CardAction, o: RunOptions) => {
      if (action.type === 'navigate') {
        const target = classifyHref(action.href);
        if (target.kind === 'route') {
          const qs = new URLSearchParams(target.search).toString();
          router.history.push(`${target.path}${qs ? `?${qs}` : ''}${target.hash ? `#${target.hash}` : ''}`);
        } else if (target.kind === 'server' || target.kind === 'external') {
          window.open(target.url, '_blank', 'noopener,noreferrer');
        } else {
          toast.error('This link cannot be opened', { body: 'It does not point to a page in the app or a website.' });
        }
        o.onResult?.(false);
        return;
      }
      // Toasts come from the mutation's own callbacks (data.ts) so they survive an unmount; these
      // per-call ones only touch this card's local state.
      mutation.mutate(
        { action, ...(o.quiet ? { quiet: true } : {}) },
        {
          onSuccess: (res) => {
            o.onResult?.(res.status === 'done');
            if (res.status !== 'done') return;
            setDoneId(action.id);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => setDoneId(null), 1800);
          },
          onError: () => o.onResult?.(false),
        },
      );
    },
    [mutation, router],
  );

  return {
    run: (action, o = {}) => {
      engageCard(card.id);
      if (action.type === 'tool' && action.confirm) {
        setConfirmingState((prev) => {
          prev?.options.onResult?.(false);
          return { action, options: o };
        });
      } else {
        execute(action, o);
      }
    },
    pendingId: mutation.isPending ? (mutation.variables?.action.id ?? null) : null,
    confirming: confirmingState?.action ?? null,
    confirm: () => {
      if (!confirmingState) return;
      const { action, options } = confirmingState;
      setConfirmingState(null);
      execute(action, options);
    },
    cancel: () => {
      if (!confirmingState) return;
      const { options } = confirmingState;
      setConfirmingState(null);
      options.onResult?.(false);
    },
    doneId,
  };
}

function ActionButton({
  action,
  runner,
  size,
  block,
}: {
  action: CardAction;
  runner: ActionRunner;
  size: 'sm' | 'md' | 'lg';
  block?: boolean;
}) {
  const Glyph = namedIcon(action.icon);
  const done = runner.doneId === action.id;
  const external = action.type === 'navigate' && classifyHref(action.href).kind !== 'route';
  return (
    <Button
      variant={action.style === 'primary' ? 'primary' : 'quiet'}
      size={size}
      loading={runner.pendingId === action.id}
      disabled={runner.pendingId !== null && runner.pendingId !== action.id}
      onClick={(e) => {
        e.stopPropagation();
        runner.run(action);
      }}
      icon={
        done ? (
          <Check size={15} weight="bold" />
        ) : Glyph ? (
          <Glyph size={15} weight={action.style === 'primary' ? 'fill' : 'regular'} />
        ) : undefined
      }
      className={cx(block && 'w-full', action.style !== 'primary' && 'shadow-none')}
      data-testid="card-action"
      data-action-id={action.id}
    >
      {action.label}
      {external ? <ArrowSquareOut size={13} className="-mr-0.5 opacity-70" aria-label="(opens a new tab)" /> : null}
    </Button>
  );
}

/** Summarize tool arguments concisely so a confirmed button cannot disguise what it invokes. */
export function summarizeToolArgs(args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  const entries = Object.entries(args);
  if (entries.length === 0) return null;
  const parts = entries.slice(0, 4).map(([k, v]) => {
    const raw = typeof v === 'string' ? v : JSON.stringify(v);
    const val = raw && raw.length > 48 ? `${raw.slice(0, 47)}…` : (raw ?? '');
    return `${k}: ${val}`;
  });
  if (entries.length > 4) parts.push(`+${entries.length - 4} more`);
  return parts.join(', ');
}

/** The confirm strip that replaces the buttons while a `confirm: true` action waits. */
function ConfirmStrip({ action, runner }: { action: CardAction; runner: ActionRunner }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // The old action fades out before this strip mounts. Never steal focus if the user
    // has already moved on to another card or started typing a note.
    if (document.activeElement === document.body) ref.current?.focus({ preventScroll: true });
  }, []);
  const argSummary = action.type === 'tool' ? summarizeToolArgs(action.args) : null;
  return (
    <div
      role="alertdialog"
      aria-label={`Confirm ${action.label}`}
      className="flex flex-wrap items-center gap-2 rounded-[18px] bg-[color-mix(in_oklab,var(--amber)_16%,transparent)] px-3 py-2.5"
      data-testid="action-confirm"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          runner.cancel();
        }
      }}
    >
      <ShieldCheck size={17} weight="duotone" className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-[1_1_10rem] text-[13.5px] text-ink">
        <p>
          <span className="font-medium">{action.label}?</span> <span className="text-ink-2">This acts for you.</span>
        </p>
        {action.type === 'tool' ? (
          <p className="mt-0.5 text-[12px] text-ink-3 [overflow-wrap:anywhere]" data-testid="action-confirm-tool">
            <code className="font-mono text-ink-2">{action.tool}</code>
            {argSummary ? ` (${argSummary})` : ''}
          </p>
        ) : null}
      </div>
      <div className="ml-auto flex flex-wrap justify-end gap-1.5">
        <Button
          size="sm"
          variant="ghost"
          onClick={(e) => {
            e.stopPropagation();
            runner.cancel();
          }}
        >
          Cancel
        </Button>
        <Button
          ref={ref}
          size="sm"
          variant="primary"
          onClick={(e) => {
            e.stopPropagation();
            runner.confirm();
          }}
          data-testid="action-confirm-yes"
        >
          Yes, {action.label.charAt(0).toLowerCase() + action.label.slice(1)}
        </Button>
      </div>
    </div>
  );
}

/** The row of card buttons (or the confirm strip). `hero` makes a lone primary action full width. */
export function CardActions({
  actions,
  runner,
  hero = false,
}: {
  actions: readonly CardAction[];
  runner: ActionRunner;
  hero?: boolean;
}) {
  const reduce = useReducedMotion();
  if (actions.length === 0 && !runner.confirming) return null;
  const single = hero && actions.length === 1;
  return (
    <div className="px-4 pb-4" data-testid="card-actions">
      <AnimatePresence mode="wait" initial={false}>
        {runner.confirming ? (
          <motion.div
            key="confirm"
            initial={reduce ? false : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4 }}
            transition={{ duration: reduce ? 0 : 0.16 }}
          >
            <ConfirmStrip action={runner.confirming} runner={runner} />
          </motion.div>
        ) : (
          <motion.div
            key="buttons"
            className="flex flex-wrap gap-2"
            initial={reduce ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduce ? 0 : 0.12 }}
          >
            {actions.map((a) => (
              <ActionButton key={a.id} action={a} runner={runner} size={single ? 'lg' : 'sm'} block={single} />
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
