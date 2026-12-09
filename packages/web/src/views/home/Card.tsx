import type { Card, CardKind } from '@opentruffle/shared';
import { WarningCircle, X } from '@phosphor-icons/react';
import { type ComponentType, memo, useId, useMemo } from 'react';
import { Button, IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { formatRelative, formatSeparator } from '../../lib/time';
import { CardActions, useActionRunner } from './CardActions';
import { CardBoundary } from './CardBoundary';
import { CARD_RENDERERS, type CardRendererProps } from './cards';
import { appLabel, isValidTime } from './format';
import { useNow } from './hooks';
import { AppBadge, namedIcon } from './icons';
import { bodyRepeatsMarkdown, isLive, parseCardData, playerControls } from './model';
import { useUserTimeZone } from './zone';

/** Elements inside a card that handle their own clicks (the rest of the card opens it). */
const INTERACTIVE = 'a,button,input,textarea,select,label,video,audio,[role="alertdialog"],[data-no-open]';

export interface CardViewProps {
  card: Card;
  /** Lifted out of the canvas into the focus layer. */
  focused?: boolean;
  /** Open the card (focus it): its title, or a click anywhere that is not a control. */
  onOpen?: (card: Card) => void;
  onDismiss?: (card: Card) => void;
}

function LiveBadge() {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--rose)_18%,transparent)] px-2 py-0.5 text-[11px] font-semibold tracking-[0.04em] text-ink-2 uppercase"
      data-testid="live-badge"
    >
      <span className="ot-live-dot size-1.5 rounded-full bg-[var(--rose)]" aria-hidden="true" />
      Live
    </span>
  );
}

function CardTime({ ts, now, timeZone }: { ts: number; now: number; timeZone: string | undefined }) {
  if (!isValidTime(ts)) return null;
  return (
    <time dateTime={new Date(ts).toISOString()} title={formatSeparator(ts, now, undefined, timeZone)}>
      {formatRelative(ts, now, undefined, timeZone)}
    </time>
  );
}

function InvalidCard({ kind }: { kind: CardKind }) {
  return (
    <p
      className="flex items-center gap-2 rounded-[16px] bg-stop-soft px-3 py-2.5 text-[13px] text-ink-2"
      data-testid="card-invalid"
    >
      <WarningCircle size={16} className="shrink-0 text-stop" />
      This {kind} card arrived in a shape this app cannot show yet.
    </p>
  );
}

/**
 * What is left of a card whose shell itself failed to render: its title, the invalid notice and,
 * so it can still be cleared away, the dismiss button.
 */
function BrokenCard({ card, onDismiss }: Pick<CardViewProps, 'card' | 'onDismiss'>) {
  return (
    <article
      data-testid="home-card"
      data-card-id={card.id}
      data-kind={card.kind}
      data-broken="true"
      className="glass relative flex flex-col gap-2 overflow-hidden rounded-[26px] px-4 py-3.5 text-left"
    >
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 font-serif text-[20px] leading-[1.22] tracking-[-0.01em] text-ink [overflow-wrap:anywhere]">
          {typeof card.title === 'string' ? card.title : ''}
        </h3>
        {onDismiss ? (
          <IconButton
            label="Dismiss"
            size="sm"
            onClick={() => onDismiss(card)}
            className="-mr-1.5 size-7"
            data-testid="card-dismiss"
          >
            <X size={14} weight="bold" />
          </IconButton>
        ) : null}
      </div>
      <InvalidCard kind={card.kind} />
    </article>
  );
}

/**
 * The card shell (§5.3 `Card`): app badge, source and time, a live badge while the server keeps
 * polling it, the dismiss button, title and body, then the kind's renderer and the buttons. A
 * render error stays inside the card (CardBoundary) instead of blanking Home.
 */
export const CardView = memo(function CardView(props: CardViewProps) {
  return (
    <CardBoundary
      resetKey={props.card.updated_at}
      fallback={<BrokenCard card={props.card} onDismiss={props.onDismiss} />}
    >
      <CardShell {...props} />
    </CardBoundary>
  );
});

function CardShell({ card, focused = false, onOpen, onDismiss }: CardViewProps) {
  const titleId = useId();
  const parsed = useMemo(() => parseCardData(card), [card]);
  const runner = useActionRunner(card);
  const now = useNow(30_000, card.live !== null || card.expires_at !== null);
  const timeZone = useUserTimeZone();
  const live = isLive(card, now);
  const Renderer = CARD_RENDERERS[card.kind] as ComponentType<CardRendererProps<CardKind>>;
  // The player shows its transport controls itself; the shell renders the rest.
  const actions = card.kind === 'player' ? playerControls(card.actions, false).rest : card.actions;
  const TextIcon = card.kind === 'text' && parsed.ok ? namedIcon((parsed.data as { icon?: string }).icon) : null;
  const pendingApproval = card.kind === 'approval';
  const source = card.app_id ? appLabel(card.app_id) : null;
  // A text card's body that only repeats the start of its Markdown (shown right below) is left out.
  const showBody =
    !!card.body &&
    !(
      card.kind === 'text' &&
      parsed.ok &&
      bodyRepeatsMarkdown(card.body, (parsed.data as { markdown?: string }).markdown)
    );

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: a pointer shortcut; the title button is the keyboard path
    <article
      aria-labelledby={titleId}
      data-testid="home-card"
      data-card-id={card.id}
      data-kind={card.kind}
      className={cx(
        'glass group/card relative flex flex-col overflow-hidden rounded-[26px] text-left',
        !focused && 'cursor-pointer transition-[box-shadow,background] duration-200 hover:bg-glass-strong',
        focused && 'glass-strong',
        // The amber edge of a card waiting for a decision. It replaces the glass shadow, so it
        // carries the float too.
        pendingApproval && 'shadow-[0_0_0_1px_var(--amber),var(--shadow-float)]',
      )}
      onClick={(e) => {
        if (focused || !onOpen) return;
        if ((e.target as HTMLElement).closest(INTERACTIVE)) return;
        onOpen(card);
      }}
    >
      <header className="relative z-[1] flex items-center gap-2.5 px-4 pt-3.5">
        {TextIcon ? (
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
            <TextIcon size={15} weight="duotone" />
          </span>
        ) : (
          <AppBadge appId={card.app_id} kind={card.kind} />
        )}
        <p className="min-w-0 flex-1 truncate text-[12.5px] text-ink-3">
          {source ? <span className="font-medium text-ink-2">{source}</span> : null}
          {source && isValidTime(card.updated_at) ? ' · ' : null}
          <CardTime ts={card.updated_at} now={now} timeZone={timeZone} />
        </p>
        {live ? <LiveBadge /> : null}
        {onDismiss && focused ? (
          // In the focus view an X here would read as "close this", next to the X that does close
          // it, and a dismissed card does not come back. So the word, not the glyph.
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onDismiss(card)}
            className="-mr-3"
            data-testid="card-dismiss"
          >
            Dismiss
          </Button>
        ) : onDismiss ? (
          <IconButton
            label="Dismiss"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              onDismiss(card);
            }}
            className="-mr-1.5 size-7 opacity-0 transition-opacity group-focus-within/card:opacity-100 group-hover/card:opacity-100 [@media(hover:none)]:opacity-100"
            data-testid="card-dismiss"
          >
            <X size={14} weight="bold" />
          </IconButton>
        ) : null}
      </header>

      <div className="px-4 pt-2">
        {/* `anywhere`, not `break-word`: the title button is sized by its longest word, so one long
            unbroken word (a file name, a link) made every line of the title run off the card. */}
        <h3
          id={titleId}
          className="font-serif text-[20px] leading-[1.22] tracking-[-0.01em] text-ink [overflow-wrap:anywhere]"
        >
          {onOpen && !focused ? (
            <button
              type="button"
              onClick={() => onOpen(card)}
              className="text-left outline-none after:absolute after:inset-0 after:rounded-[26px] focus-visible:after:outline-2 focus-visible:after:outline-offset-[-2px] focus-visible:after:outline-[var(--accent)]"
              data-testid="card-open"
            >
              {card.title}
            </button>
          ) : (
            card.title
          )}
        </h3>
        {showBody ? (
          <p
            className={cx(
              'mt-1 text-[14px] leading-[1.5] whitespace-pre-line text-ink-2 [overflow-wrap:anywhere]',
              !focused && 'line-clamp-4',
            )}
            data-testid="card-body"
          >
            {card.body}
          </p>
        ) : null}
      </div>

      {/* Lifted above the title button's full-card hit area so controls stay clickable. */}
      <div className="relative z-[1] px-4 pt-3 pb-4 empty:hidden">
        {parsed.ok ? (
          <CardBoundary resetKey={card.updated_at} fallback={<InvalidCard kind={card.kind} />}>
            <Renderer card={card} data={parsed.data} runner={runner} focused={focused} timeZone={timeZone} />
          </CardBoundary>
        ) : (
          <InvalidCard kind={card.kind} />
        )}
      </div>

      <div className="relative z-[1]">
        <CardActions actions={actions} runner={runner} hero={card.kind === 'action'} />
      </div>
    </article>
  );
}
