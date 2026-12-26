import { type MeetingMode, THREAD_IDS } from '@opentruffle/shared';
import {
  Brain,
  CalendarPlus,
  ChatsCircle,
  Detective,
  Globe,
  type Icon,
  LightbulbFilament,
  MagnifyingGlass,
  Monitor,
  Notepad,
} from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Spinner } from '../components/ui/Spinner';
import { api } from '../lib/api';
import { useCreateSideThread } from '../lib/convo';
import { displayAudioSupported, useMeetingStore } from '../lib/meeting';
import { isTouchPrimary } from '../lib/platform';
import { qk } from '../lib/query';
import { useUiStore } from '../lib/stores';
import { errorMessage, toast } from '../lib/toast';

export interface QuickItem {
  id: string;
  label: string;
  icon: Icon;
  run: () => void | Promise<void>;
}

/**
 * The `+` quick menu (§5.2), standing in for the desktop tray: Create memory, Create schedule,
 * Search, Start meeting notes, New side chat, Toggle remote access, LEDs off. Bars can prepend
 * their own items (Convo adds attachments).
 */
export function QuickMenu({ open, onClose, lead }: { open: boolean; onClose: () => void; lead?: QuickItem[] }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const createSide = useCreateSideThread();
  const setSearch = useUiStore((s) => s.setSearch);
  const setMemory = useUiStore((s) => s.setMemoryDialog);
  const [busy, setBusy] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const el = ref.current;
      const t = e.target as HTMLElement;
      if (el && !el.contains(t) && !t.closest('[aria-label="Quick actions"]')) onClose();
    };
    const opener = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      onClose();
      // The menu took focus when it opened; Escape hands it back to the button that opened it.
      opener?.focus?.({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    const first = ref.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  // Online meetings record a shared tab's audio, which only desktop browsers offer.
  const onlineMeetings = displayAudioSupported() && !isTouchPrimary();

  /** Starts capture inside the click (tab sharing needs it), then opens the meeting's thread. */
  const startMeeting = async (mode: MeetingMode) => {
    const m = await useMeetingStore.getState().start(mode);
    await qc.invalidateQueries({ queryKey: qk.threads });
    if (m.thread_id !== null) {
      void navigate({ to: '/convo/$threadId', params: { threadId: String(m.thread_id) } });
    }
  };

  const items: QuickItem[] = [
    ...(lead ?? []),
    { id: 'memory', label: 'Create memory', icon: Brain, run: () => setMemory(true) },
    {
      id: 'schedule',
      label: 'Create schedule',
      icon: CalendarPlus,
      run: () => void navigate({ to: '/settings/schedules', search: { new: 1 } }),
    },
    { id: 'search', label: 'Search', icon: MagnifyingGlass, run: () => setSearch(true) },
    {
      id: 'meeting',
      label: 'Start meeting notes',
      icon: Notepad,
      run: () => startMeeting('in_person'),
    },
    ...(onlineMeetings
      ? [
          {
            id: 'meeting-online',
            label: 'Start online meeting notes',
            icon: Monitor,
            run: () => startMeeting('online'),
          } satisfies QuickItem,
        ]
      : []),
    {
      id: 'side',
      label: 'New side chat',
      icon: ChatsCircle,
      run: async () => {
        const { thread } = await createSide.mutateAsync({});
        void navigate({ to: '/convo/$threadId', params: { threadId: String(thread.id) } });
      },
    },
    {
      id: 'private',
      label: 'Private chat',
      icon: Detective,
      run: () => void navigate({ to: '/convo/$threadId', params: { threadId: String(THREAD_IDS.private) } }),
    },
    {
      id: 'remote',
      label: 'Toggle remote access',
      icon: Globe,
      run: async () => {
        const cur = await api.call('GET /system/remote');
        const next = await api.call('POST /system/remote', { body: { on: !cur.on } });
        qc.setQueryData(qk.remote, next);
        if (next.on) {
          toast.success('Remote access is on', {
            body: next.url ?? (next.login_url ? 'Finish signing in to Tailscale to get your address.' : undefined),
          });
        } else {
          toast.success('Remote access is off', { body: 'The box is reachable only on your local network.' });
        }
      },
    },
    {
      id: 'leds',
      label: 'LEDs off',
      icon: LightbulbFilament,
      run: async () => {
        await api.call('POST /ambient', { body: { state: 'off' } });
        toast.success('LEDs are off');
      },
    },
  ];

  const run = async (item: QuickItem) => {
    setBusy(item.id);
    try {
      await item.run();
      onClose();
    } catch (e) {
      toast.error(`${item.label} failed`, { body: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const els = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    const next = els[(i + (e.key === 'ArrowDown' ? 1 : -1) + els.length) % els.length];
    next?.focus();
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={ref}
          role="menu"
          aria-label="Quick actions"
          onKeyDown={onMenuKey}
          initial={{ opacity: 0, y: 10, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 6, scale: 0.98, transition: { duration: 0.12 } }}
          transition={{ type: 'spring', stiffness: 520, damping: 36 }}
          style={{ transformOrigin: 'bottom left' }}
          className="glass-strong absolute bottom-[calc(100%+10px)] left-0 z-40 max-h-[calc(var(--viewport-h)-env(safe-area-inset-top)-var(--keyboard-inset,0px)-6.5rem)] w-[min(300px,calc(100vw-max(24px,env(safe-area-inset-left)+env(safe-area-inset-right))))] overflow-y-auto overscroll-contain rounded-[24px] p-1.5 [@media(min-width:640px)_and_(max-height:680px)]:grid [@media(min-width:640px)_and_(max-height:680px)]:w-[min(520px,calc(100vw-max(24px,env(safe-area-inset-left)+env(safe-area-inset-right))))] [@media(min-width:640px)_and_(max-height:680px)]:grid-cols-2 [@media(min-width:640px)_and_(max-height:680px)]:gap-x-1"
        >
          {items.map((item, i) => (
            <MenuRow
              key={item.id}
              item={item}
              busy={busy === item.id}
              onRun={run}
              divider={lead && i === lead.length}
            />
          ))}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function MenuRow({
  item,
  busy,
  onRun,
  divider,
}: {
  item: QuickItem;
  busy: boolean;
  onRun: (i: QuickItem) => void;
  divider?: boolean | undefined;
}): ReactNode {
  const I = item.icon;
  return (
    <>
      {divider ? <div className="col-span-full mx-3 my-1 h-px bg-line" /> : null}
      <button
        type="button"
        role="menuitem"
        disabled={busy}
        onClick={() => onRun(item)}
        className="flex w-full items-center gap-3 rounded-[18px] px-3 py-2.5 text-left text-[15px] text-ink outline-none transition-colors hover:bg-accent-soft focus-visible:bg-accent-soft [@media(max-height:680px)]:py-2"
      >
        <span className="flex size-8 items-center justify-center rounded-full bg-accent-soft text-accent">
          {busy ? <Spinner size={15} /> : <I size={17} weight="duotone" />}
        </span>
        {item.label}
      </button>
    </>
  );
}
