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
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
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

// Only scroll the menu. WebKit's scrollIntoView can move the page instead during a fold.
function revealItem(menu: HTMLElement, item: HTMLElement) {
  const top = item.offsetTop;
  const bottom = top + item.offsetHeight;
  if (top < menu.scrollTop) menu.scrollTop = top;
  else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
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
  const reduce = useReducedMotion();
  // The composer re-renders as it streams. Keep the current row focused across those renders.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const el = ref.current;
      const t = e.target as HTMLElement;
      if (el && !el.contains(t) && !t.closest('[aria-label="Quick actions"]')) closeRef.current();
    };
    const opener = ref.current?.parentElement?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        closeRef.current();
        return;
      }
      if (e.key !== 'Escape') return;
      e.preventDefault();
      closeRef.current();
      // The menu took focus when it opened; Escape hands it back to the button that opened it.
      opener?.focus?.({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    const menu = ref.current;
    const first = menu?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus({ preventScroll: true });
    // Rotation and keyboard changes can shrink the menu after WebKit has focused a row.
    const observer = new ResizeObserver(() => {
      const current = document.activeElement;
      if (menu && current instanceof HTMLElement && menu.contains(current)) revealItem(menu, current);
    });
    if (menu) observer.observe(menu);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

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

  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const els = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:enabled')];
    const i = els.indexOf(document.activeElement as HTMLElement);
    const vertical = e.key === 'ArrowDown' || e.key === 'ArrowUp';
    const current = els[i];
    const lane = vertical && current ? els.filter((el) => el.offsetLeft === current.offsetLeft) : els;
    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
    const at = lane.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === 'Home' ? els[0] : e.key === 'End' ? els.at(-1) : lane[(at + step + lane.length) % lane.length];
    next?.focus({ preventScroll: true });
    if (next) revealItem(e.currentTarget, next);
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={ref}
          role="menu"
          aria-label="Quick actions"
          onKeyDown={onMenuKey}
          initial={reduce ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduce ? 0 : 0.13 }}
          className="quick-menu glass-strong z-40 overflow-y-auto overscroll-contain rounded-[24px] p-1.5"
        >
          {items.map((item, i) => (
            <MenuRow
              key={item.id}
              item={item}
              busy={busy === item.id}
              onRun={run}
              divider={item.id === 'remote' || (lead && i === lead.length)}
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
      {divider ? <hr className="col-span-full mx-3 my-1 border-line" /> : null}
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        disabled={busy}
        onClick={() => onRun(item)}
        className="flex w-full items-center gap-3 rounded-[18px] px-3 py-2.5 text-left text-[15px] text-ink outline-none transition-colors hover:bg-accent-soft focus-visible:bg-accent-soft [@media(max-height:680px)]:py-2"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
          {busy ? <Spinner size={15} /> : <I size={17} weight="duotone" />}
        </span>
        {item.label}
      </button>
    </>
  );
}
