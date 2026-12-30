import type { Card, Settings } from '@opentruffle/shared';
import { ArrowClockwise, ArrowRight, CalendarPlus, ChatsCircle, MoonStars } from '@phosphor-icons/react';
import { Link, useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { AnimatePresence } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buttonClass } from '../../components/ui/Button';
import { useAssistantName, useSettings } from '../../lib/auth';
import { useThreads } from '../../lib/convo';
import { unreadTotal } from '../../lib/convo-cache';
import { useEvent } from '../../lib/events';
import { useUiStore } from '../../lib/stores';
import { errorMessage, toast } from '../../lib/toast';
import { ThreadDrawer } from '../convo/ThreadDrawer';
import { CardCanvas } from './CardCanvas';
import { CardFocus } from './CardFocus';
import { engageCard, useDismissCard, useHomeCards, useHomeLiveUpdates } from './data';
import { formatLongDate, greeting } from './format';
import { useNow } from './hooks';
import { CANVAS_MAX, staggerFor } from './layout';
import { MeetingStartDialog } from './MeetingStartDialog';
import { parseMeetingStart, withoutMeetingStart } from './meeting-link';
import { removalPhrase, visibleCards } from './model';
import { useUserTimeZone } from './zone';
import './home.css';

/** Both destinations stay labelled even on the outer display. */
function HomeShortcuts() {
  const setDrawer = useUiStore((s) => s.setDrawer);
  const { data: threads } = useThreads();
  const unread = unreadTotal(threads);
  const shortcut =
    'relative flex min-h-11 min-w-14 flex-col items-center justify-center gap-0.5 rounded-[18px] px-2 text-[11px] font-medium text-ink transition-colors hover:bg-accent-soft active:bg-accent-soft min-[520px]:flex-row min-[520px]:gap-2 min-[520px]:px-4 min-[520px]:text-[14px]';
  return (
    <nav aria-label="Shortcuts" className="glass flex shrink-0 items-center rounded-[21px] p-0.5">
      <Link to="/dream" className={shortcut}>
        <MoonStars size={19} weight="duotone" className="text-accent" />
        Dream
      </Link>
      <span className="h-5 w-px bg-line" aria-hidden="true" />
      <button type="button" className={shortcut} aria-haspopup="dialog" onClick={() => setDrawer(true)}>
        <ChatsCircle size={19} weight="duotone" className="text-accent" />
        Chats
        {unread > 0 ? (
          <span className="absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-[11px] font-semibold text-accent-ink">
            <span aria-hidden="true">{unread > 99 ? '99+' : unread}</span>
            <span className="sr-only">{unread} unread</span>
          </span>
        ) : null}
      </button>
    </nav>
  );
}

function Greeting({ now }: { now: number }) {
  const { data } = useSettings();
  const user = (data as Settings | undefined)?.user_name?.trim();
  const timeZone = useUserTimeZone();
  const date = formatLongDate(now, undefined, timeZone);
  return (
    <header className="mb-4 flex items-center justify-between gap-2 px-1 sm:mb-6 [@media(max-height:680px)]:mb-3">
      <div className="min-w-0">
        <p className="text-[11.5px] font-medium tracking-[0.06em] text-ink-2 uppercase sm:text-[12.5px]">{date}</p>
        <h1 className="mt-1 font-serif text-[clamp(23px,6.6vw,34px)] leading-[1.1] tracking-[-0.02em] text-balance text-ink [overflow-wrap:anywhere]">
          {greeting(now, timeZone)}
          {user ? `, ${user}` : ''}
        </h1>
      </div>
      <HomeShortcuts />
    </header>
  );
}

/**
 * Home with no cards: where the first card will sit, one quiet card in its shape that says what
 * will turn up here and how to give it something to notice. It goes when a card arrives.
 */
function EmptyHome() {
  const name = useAssistantName();
  return (
    <section
      aria-labelledby="home-empty-title"
      className="glass flex max-w-[32rem] flex-col items-start rounded-[24px] p-5"
      data-testid="home-empty"
    >
      <h2 id="home-empty-title" className="font-serif text-[20px] leading-[1.22] tracking-[-0.01em] text-ink">
        Nothing needs you right now
      </h2>
      <p className="mt-1 text-pretty text-[14px] leading-[1.5] text-ink-2">
        {name} will show updates from your connected apps and schedules here, including upcoming meetings and replies
        waiting for you.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Link to="/settings/apps" className={buttonClass('primary', 'md')}>
          Connect an app in Settings <ArrowRight size={14} weight="bold" />
        </Link>
        <Link to="/settings/schedules" search={{ new: 1 }} className={buttonClass('ghost', 'md')}>
          <CalendarPlus size={17} /> Create a schedule
        </Link>
      </div>
    </section>
  );
}

function Skeleton() {
  const heights = [220, 160, 280, 180, 240, 150];
  return (
    <div
      className="flex w-full items-start gap-[18px]"
      role="status"
      aria-busy="true"
      aria-label="Loading Home"
      data-testid="home-loading"
    >
      {[0, 1, 2].map((col) => (
        <div
          key={col}
          className="flex min-w-0 flex-1 flex-col gap-[18px] max-[559px]:[&:nth-child(n+2)]:hidden max-[959px]:[&:nth-child(3)]:hidden"
          style={{ paddingTop: staggerFor(col, 3) }}
        >
          {heights.slice(col * 2, col * 2 + 2).map((h) => (
            <div
              key={h}
              className="glass animate-pulse rounded-[26px] opacity-60 motion-reduce:animate-none"
              style={{ height: h }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * Home (§1.1, §5.3): the proactive feed as floating cards on the canvas. Opening a card lifts it
 * into a focus layer with its own Ask bar (`/?card=<id>` so Back closes it and links can open
 * one). With no cards, Home is just the canvas and the shell's Ask bar.
 */
export function HomeView() {
  useHomeLiveUpdates();
  const q = useHomeCards();
  const dismiss = useDismissCard();
  const navigate = useNavigate();
  const router = useRouter();
  const search = useSearch({ strict: false }) as Record<string, unknown> & { card?: string };
  const focusId = search.card ?? null;
  const meetingStart = useMemo(() => parseMeetingStart(search), [search]);
  const closeMeetingStart = useCallback(
    () => void navigate({ to: '/', search: withoutMeetingStart(search), replace: true }),
    [navigate, search],
  );
  const now = useNow(60_000);
  const cards = useMemo(() => visibleCards(q.data ?? [], now), [q.data, now]);

  // The focused card stays on screen if it leaves Home while open (its thread is still useful).
  const [snapshot, setSnapshot] = useState<Card | null>(null);
  const [removed, setRemoved] = useState<{ id: string; note: string } | null>(null);
  const live = focusId ? (cards.find((c) => c.id === focusId) ?? null) : null;
  useEffect(() => {
    if (live) setSnapshot(live);
  }, [live]);
  const focused = live ?? (snapshot && snapshot.id === focusId ? snapshot : null);

  useEvent('card.removed', (e) => {
    if (e.payload.id === focusId) setRemoved({ id: e.payload.id, note: removalPhrase(e.payload.reason) });
  });
  useEffect(() => {
    if (focusId && live) engageCard(focusId);
  }, [focusId, live]);

  // Whether the open card was pushed from here (so closing can simply go Back).
  const pushed = useRef(false);
  const open = useCallback(
    (card: Card) => {
      pushed.current = true;
      setSnapshot(card);
      setRemoved(null);
      void navigate({ to: '/', search: { card: card.id } });
    },
    [navigate],
  );
  const close = useCallback(() => {
    if (pushed.current) {
      pushed.current = false;
      router.history.back();
    } else {
      void navigate({ to: '/', search: {}, replace: true });
    }
  }, [navigate, router]);

  // A deep link to a card that is not (or no longer) on Home.
  useEffect(() => {
    if (!focusId || !q.isSuccess || focused) return;
    toast.info('That card is no longer on Home');
    void navigate({ to: '/', search: {}, replace: true });
  }, [focusId, q.isSuccess, focused, navigate]);

  const onDismiss = useCallback(
    (card: Card) => {
      dismiss.mutate(card.id);
      if (card.id === focusId) close();
    },
    [dismiss.mutate, focusId, close],
  );

  const empty = q.isSuccess && cards.length === 0;

  return (
    <main
      className="mx-auto min-h-[var(--viewport-h)] w-full pt-[max(1.5rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-[calc(10rem+var(--bar-notice,0px))] pl-[max(0.75rem,env(safe-area-inset-left))] sm:pt-[max(1.75rem,env(safe-area-inset-top))] sm:pr-[max(1.5rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] [@media(max-height:680px)]:pt-[max(1rem,env(safe-area-inset-top))]"
      style={{ maxWidth: CANVAS_MAX + 48 }}
      data-testid="home"
      data-state={q.isLoading ? 'loading' : q.isError && !q.data ? 'error' : empty ? 'empty' : 'ready'}
    >
      {empty ? (
        <>
          <Greeting now={now} />
          <EmptyHome />
        </>
      ) : q.isError && !q.data ? (
        <div className="flex min-h-[60dvh] items-center justify-center">
          <div className="glass-strong flex max-w-sm flex-col items-start gap-2 rounded-[24px] p-5" role="alert">
            <h1 className="font-serif text-[22px] leading-tight text-ink">Home did not load</h1>
            <p className="text-[14px] text-ink-2">{errorMessage(q.error)}</p>
            <button
              type="button"
              onClick={() => void q.refetch()}
              className="mt-1 inline-flex items-center gap-1.5 font-medium text-[14px] text-accent hover:underline"
            >
              <ArrowClockwise size={14} weight="bold" /> Try again
            </button>
          </div>
        </div>
      ) : (
        <>
          <Greeting now={now} />
          {q.isLoading ? (
            <Skeleton />
          ) : (
            <CardCanvas cards={cards} focusedId={focused?.id ?? null} onOpen={open} onDismiss={onDismiss} />
          )}
        </>
      )}
      <AnimatePresence>
        {focused ? (
          <CardFocus
            key={focused.id}
            card={focused}
            removedNote={removed?.id === focused.id ? removed.note : null}
            onClose={close}
            onDismiss={onDismiss}
          />
        ) : null}
      </AnimatePresence>
      {/* No conversation is open on Home, so none in the list is the current one. */}
      <ThreadDrawer currentId={Number.NaN} />
      <MeetingStartDialog request={meetingStart} onClose={closeMeetingStart} />
    </main>
  );
}
