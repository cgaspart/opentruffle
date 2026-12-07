import type { Thread } from '@opentruffle/shared';
import {
  ArrowCounterClockwise,
  ChatCircle,
  ChatsCircle,
  EyeSlash,
  GitBranch,
  Notepad,
  Plus,
  SquaresFour,
} from '@phosphor-icons/react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Drawer } from '../../components/ui/Overlay';
import { useCreateSideThread, useHideThread, useVisibleThreads } from '../../lib/convo';
import { threadTitle } from '../../lib/convo-cache';
import { useRunStore, useUiStore } from '../../lib/stores';
import { formatRelative } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';

function KindIcon({ t }: { t: Thread }) {
  const cls = 'shrink-0';
  switch (t.kind) {
    case 'main':
      return <ChatCircle size={18} weight="duotone" className={cls} />;
    case 'side':
      return <GitBranch size={18} weight="duotone" className={cls} />;
    case 'card':
      return <SquaresFour size={18} weight="duotone" className={cls} />;
    case 'meeting':
      return <Notepad size={18} weight="duotone" className={cls} />;
    default:
      return <ChatsCircle size={18} weight="duotone" className={cls} />;
  }
}

/** Side-chat switcher (§5.3): unread badges, hide/restore, new side chat. */
export function ThreadDrawer({ currentId }: { currentId: number }) {
  const open = useUiStore((s) => s.drawerOpen);
  const setOpen = useUiStore((s) => s.setDrawer);
  const [showHidden, setShowHidden] = useState(false);
  const threads = useVisibleThreads(showHidden);
  const runs = useRunStore((s) => s.byThread);
  const hide = useHideThread();
  const create = useCreateSideThread();
  const navigate = useNavigate();

  const toggleHidden = (t: Thread) =>
    hide.mutate(
      { id: t.id, hidden: !t.hidden },
      {
        onSuccess: () => {
          if (!t.hidden) {
            toast.info(`${threadTitle(t)} hidden`, {
              action: { label: 'Undo', run: () => hide.mutate({ id: t.id, hidden: false }) },
            });
            if (t.id === currentId) void navigate({ to: '/convo' });
          }
        },
        onError: (e) => toast.error('Could not update the conversation', { body: errorMessage(e) }),
      },
    );

  return (
    <Drawer open={open} onClose={() => setOpen(false)} title="Conversations">
      <div className="px-4 pb-2">
        <Button
          variant="primary"
          size="md"
          className="w-full"
          loading={create.isPending}
          icon={<Plus size={16} weight="bold" />}
          onClick={() =>
            create.mutate(
              {},
              {
                onSuccess: ({ thread }) => {
                  setOpen(false);
                  void navigate({ to: '/convo/$threadId', params: { threadId: String(thread.id) } });
                },
                onError: (e) => toast.error('Side chat not created', { body: errorMessage(e) }),
              },
            )
          }
        >
          New side chat
        </Button>
      </div>
      <nav aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto px-2">
        <ul className="flex flex-col gap-0.5">
          {threads.map((t) => {
            const running = runs[t.id]?.status === 'running' || t.running === true;
            const active = t.id === currentId;
            return (
              <li key={t.id} className="group relative" data-testid="thread-row" data-thread-id={t.id}>
                <Link
                  to="/convo/$threadId"
                  params={{ threadId: String(t.id) }}
                  onClick={() => setOpen(false)}
                  aria-current={active ? 'page' : undefined}
                  className={cx(
                    'flex items-center gap-3 rounded-[18px] py-2.5 pr-12 pl-3 transition-colors',
                    active ? 'bg-accent-soft text-ink' : 'text-ink-2 hover:bg-accent-soft/60 hover:text-ink',
                    t.hidden && 'opacity-60',
                  )}
                >
                  <KindIcon t={t} />
                  <span className="min-w-0 flex-1">
                    <span className={cx('block truncate text-[15px]', t.unread_count > 0 && 'font-semibold text-ink')}>
                      {threadTitle(t)}
                    </span>
                    <span className="block text-[12px] text-ink-3">
                      {running ? <span className="ot-shimmer">Answering</span> : formatRelative(t.updated_at)}
                      {t.hidden ? ' · hidden' : ''}
                    </span>
                  </span>
                  {t.unread_count > 0 ? (
                    <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-[11px] font-semibold text-accent-ink">
                      <span aria-hidden="true" data-testid="unread">
                        {t.unread_count}
                      </span>
                      <span className="sr-only">{t.unread_count} unread</span>
                    </span>
                  ) : null}
                </Link>
                {t.kind !== 'main' ? (
                  <button
                    type="button"
                    onClick={() => toggleHidden(t)}
                    aria-label={t.hidden ? `Restore ${threadTitle(t)}` : `Hide ${threadTitle(t)}`}
                    title={t.hidden ? 'Restore' : 'Hide'}
                    className="absolute top-1/2 right-2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full text-ink-3 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-accent-soft hover:text-ink [@media(hover:none)]:opacity-100"
                  >
                    {t.hidden ? <ArrowCounterClockwise size={15} /> : <EyeSlash size={15} />}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="border-t border-line px-5 pt-3">
        <label className="flex cursor-pointer items-center justify-between gap-3 text-[14px] text-ink-2">
          Show hidden conversations
          <input
            type="checkbox"
            checked={showHidden}
            onChange={(e) => setShowHidden(e.target.checked)}
            className="size-4 accent-[var(--accent)]"
          />
        </label>
      </div>
    </Drawer>
  );
}
