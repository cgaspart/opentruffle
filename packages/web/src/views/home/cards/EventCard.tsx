import { ArrowSquareOut, CheckCircle, Clock, MapPin, MinusCircle, Question, XCircle } from '@phosphor-icons/react';
import { cx } from '../../../components/ui/cx';
import { calendarTile, eventCountdown, formatEventTime, hostOf, hueOf, initials, NO_TIME } from '../format';
import { useNow } from '../hooks';
import { classifyHref } from '../links';
import type { CardRendererProps } from './types';

type Attendee = NonNullable<CardRendererProps<'event'>['data']['attendees']>[number];

const PREVIEW_ATTENDEES = 4;

const STATUS: Record<NonNullable<Attendee['status']>, { label: string; icon: typeof CheckCircle; cls: string }> = {
  accepted: { label: 'Going', icon: CheckCircle, cls: 'text-go' },
  declined: { label: 'Declined', icon: XCircle, cls: 'text-stop' },
  tentative: { label: 'Maybe', icon: Question, cls: 'text-ink-3' },
  needs_action: { label: 'No reply', icon: MinusCircle, cls: 'text-ink-3' },
};

function Avatar({ a }: { a: Attendee }) {
  const hue = hueOf(a.email ?? a.name);
  return (
    <span
      aria-hidden="true"
      className="flex size-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ring-2 ring-[var(--glass-strong)]"
      style={{
        background: `hsl(${hue} 70% 82%)`,
        color: `hsl(${hue} 45% 28%)`,
      }}
    >
      {initials(a.name)}
    </span>
  );
}

/** Calendar event with time, place, what changed and who is coming (H3 event/attendee rows). */
export function EventCard({ data, focused, timeZone }: CardRendererProps<'event'>) {
  const now = useNow(30_000);
  const tile = calendarTile(data.starts_at, undefined, timeZone);
  const countdown = eventCountdown(data.starts_at, data.ends_at, now);
  const attendees = data.attendees ?? [];
  const shown = focused ? attendees : attendees.slice(0, PREVIEW_ATTENDEES);
  const link = data.url ? classifyHref(data.url) : null;
  const going = attendees.filter((a) => a.status === 'accepted').length;

  return (
    <div data-testid="event-card">
      <div className="flex gap-3.5">
        <div
          className="flex w-[52px] shrink-0 flex-col items-center overflow-hidden rounded-[14px] border border-line bg-glass-strong"
          aria-hidden="true"
        >
          <span className="w-full bg-[var(--rose)] py-0.5 text-center text-[10.5px] font-semibold tracking-[0.06em] text-white uppercase">
            {tile?.month ?? NO_TIME}
          </span>
          <span className="py-1 font-serif text-[24px] leading-none text-ink">{tile?.day ?? NO_TIME}</span>
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-[15.5px] leading-snug text-ink">{data.title}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-[13.5px] text-ink-2">
            <Clock size={13} className="shrink-0" />
            <span>{formatEventTime(data.starts_at, data.ends_at, now, undefined, timeZone)}</span>
          </p>
          {data.location ? (
            <p className="mt-0.5 flex items-center gap-1.5 text-[13.5px] text-ink-2">
              <MapPin size={13} className="shrink-0" />
              <span className="truncate">{data.location}</span>
            </p>
          ) : null}
        </div>
      </div>

      {data.change || countdown ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {data.change ? (
            <span className="rounded-full bg-[color-mix(in_oklab,var(--amber)_22%,transparent)] px-2.5 py-1 text-[12.5px] font-medium text-ink">
              {data.change}
            </span>
          ) : null}
          {countdown ? (
            <span className="rounded-full bg-accent-soft px-2.5 py-1 text-[12.5px] font-medium text-accent">
              {countdown}
            </span>
          ) : null}
        </div>
      ) : null}

      {attendees.length > 0 ? (
        <div className="mt-3.5">
          <p className="mb-1.5 text-[11.5px] font-medium tracking-[0.02em] text-ink-3 uppercase">
            {attendees.length} {attendees.length === 1 ? 'guest' : 'guests'}
            {going > 0 ? ` · ${going} going` : ''}
          </p>
          <ul className="flex flex-col gap-1.5">
            {shown.map((a) => {
              const st = a.status ? STATUS[a.status] : null;
              return (
                <li key={a.email ?? a.name} className="flex items-center gap-2.5">
                  <Avatar a={a} />
                  <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">{a.name}</span>
                  {st ? (
                    <span className={cx('inline-flex items-center gap-1 text-[12px]', st.cls)}>
                      <st.icon size={13} weight="fill" /> {st.label}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {attendees.length > shown.length ? (
            <p className="mt-1.5 text-[12.5px] text-ink-3">and {attendees.length - shown.length} more</p>
          ) : null}
        </div>
      ) : null}

      {link && (link.kind === 'external' || link.kind === 'server') ? (
        <a
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="mt-3 inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:underline"
        >
          {link.kind === 'external' ? `Open in ${hostOf(link.url) ?? 'calendar'}` : 'Open event'}
          <ArrowSquareOut size={13} />
        </a>
      ) : null}
    </div>
  );
}
