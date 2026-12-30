import type { Thread } from '@opentruffle/shared';
import {
  ArrowCounterClockwise,
  ChatCircle,
  ChatsCircle,
  EyeSlash,
  GitBranch,
  MagnifyingGlass,
  Notepad,
  Plus,
  SquaresFour,
  X,
} from '@phosphor-icons/react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { Button, IconButton } from '../../components/ui/Button';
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
  const [filter, setFilter] = useState('');
  const threads = useVisibleThreads(showHidden);
  const term = filter.trim().toLocaleLowerCase();
  const visible = term ? threads.filter((t) => threadTitle(t).toLocaleLowerCase().includes(term)) : threads;
  const close = () => {
    setOpen(false);
    setFilter('');
  };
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
    <Drawer
      open={open}
      onClose={close}
      title="Conversations"
      hideTitle
      className="max-h-[calc(var(--viewport-h)-var(--keyboard-inset,0px))]"
    >
      <div className="flex items-center justify-between gap-2 pt-1 pr-3 pb-2 pl-5">
        <span aria-hidden="true" className="font-serif text-[22px]">
          Conversations
        </span>
        <IconButton label="Close conversations" onClick={close} data-dialog-close="">
          <X size={18} />
        </IconButton>
      </div>
      <div className="flex flex-col gap-2 px-4 pb-2">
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
                  close();
                  void navigate({ to: '/convo/$threadId', params: { threadId: String(thread.id) } });
                },
                onError: (e) => toast.error('Side chat not created', { body: errorMessage(e) }),
              },
            )
          }
        >
          New side chat
        </Button>
        <div className="flex items-center gap-2 rounded-full border border-line-strong bg-glass pr-1 pl-3.5 text-ink-3 focus-within:border-accent">
          <MagnifyingGlass size={17} className="shrink-0" />
          <input
            type="search"
            placeholder="Filter by title"
            aria-label="Filter by title"
            value={filter}
            autoComplete="off"
            enterKeyHint="go"
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape' && filter) {
                e.preventDefault();
                setFilter('');
              }
              if (e.key === 'Enter' && term && visible[0]) {
                e.preventDefault();
                close();
                void navigate({ to: '/convo/$threadId', params: { threadId: String(visible[0].id) } });
              }
            }}
            className="h-10 min-w-0 flex-1 bg-transparent pr-2 text-[16px] text-ink outline-none placeholder:text-ink-3"
          />
        </div>
      </div>
      <nav aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2">
        {term && !visible.length ? (
          <p role="status" className="px-3 py-5 text-center text-[14px] text-ink-2">
            No matching conversations
          </p>
        ) : null}
        <ul className="flex flex-col gap-0.5">
          {visible.map((t) => {
            const running = runs[t.id]?.status === 'running' || t.running === true;
            const active = t.id === currentId;
            return (
              <li key={t.id} className="group relative" data-testid="thread-row" data-thread-id={t.id}>
                <Link
                  to="/convo/$threadId"
                  params={{ threadId: String(t.id) }}
                  onClick={close}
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
                    className="absolute top-1/2 right-1 flex size-11 -translate-y-1/2 items-center justify-center rounded-full text-ink-3 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-accent-soft hover:text-ink [@media(hover:none)]:opacity-100"
                  >
                    {t.hidden ? <ArrowCounterClockwise size={15} /> : <EyeSlash size={15} />}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="border-t border-line px-5">
        <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-[14px] text-ink-2">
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
