import type { CardDraft, ContextItemDraft, MemoryCreate, Settings } from '@opentruffle/shared';
import {
  ATLAS_STATUS,
  ATLAS_THREADS,
  COFFEE_EXTRAS,
  COFFEE_RECEIPT,
  fill,
  type MailTemplate,
  TRAINING_PLANS,
} from './content.js';
import { MEDIA, mediaByKey, type SeedMedia } from './media.js';
import { PEOPLE, PERSONA, type Person, type Persona, PLACES, PROJECTS, type ProjectKey, SCRIPT } from './persona.js';
import { createRng, type Rng } from './rng.js';
import {
  addDays,
  DAY,
  HOUR,
  humanRange,
  isoDate,
  type LocalDate,
  localDate,
  MINUTE,
  rfc2822,
  zonedTime,
} from './time.js';

/**
 * The devworld generator (§7.3): a deterministic fictional persona with N days of email, Slack,
 * calendar, images and documents, memories, side conversations, evenings of chat in Main, Home
 * cards and two past dreams. Same options → byte-identical world. Pure data: `seedDevworld` writes it into a box.
 */

export interface DevworldOptions {
  /** PRNG seed (default 1). */
  seed?: number;
  /** "Today" for the world, unix ms (default Date.now()). Everything is placed relative to it. */
  now?: number;
  /** History length in days (default 90, at least 14). */
  days?: number;
  /** Days of evening chat in Main, ending yesterday (default 60, capped by `days`). */
  eveningDays?: number;
  /**
   * The past dreams, as "days ago" of the evening before each night, oldest first (default
   * [5, 2]). A night trains on lessons from corrections since the previous night and is judged on
   * the user's messages from held-out days in the 30 days before it (§4.7.5).
   */
  dreamNights?: readonly number[];
}

/** Evening chat in Main before the default dreams start this many days back. */
export const DEFAULT_EVENING_DAYS = 60;
export const DEFAULT_DREAM_NIGHTS: readonly number[] = [5, 2];

export interface Address {
  name: string;
  email: string;
}

export interface MailMessage {
  id: string;
  /** Conversation key: replies share their root's thread. */
  thread: string;
  at: number;
  from: Address;
  to: Address[];
  subject: string;
  body: string;
  message_id: string;
  in_reply_to: string | null;
  project: ProjectKey | null;
  priority: 'low' | 'normal' | 'high';
}

export interface CalendarEvent {
  id: string;
  title: string;
  start: number;
  end: number;
  location: string | null;
  attendees: Address[];
  notes: string | null;
  /** When the invite arrived (the context item's occurred_at; never after `now`). */
  created_at: number;
  project: ProjectKey | null;
}

export interface ChatMessage {
  id: string;
  channel: string;
  channel_id: string;
  at: number;
  /** Slack ts (`<seconds>.<micros>`). */
  ts: string;
  /** The thread root's ts (its own for a root). */
  thread_ts: string;
  author: Address & { handle: string };
  text: string;
}

export interface SeedMemory {
  at: number;
  memory: MemoryCreate;
}

export interface SeedConversation {
  id: string;
  title: string;
  /** `attachments`: keys of `Devworld.media` the message carries (uploaded when it is written). */
  messages: { role: 'user' | 'assistant'; text: string; at: number; attachments?: string[] }[];
}

export interface SeedExchange {
  text: string;
  answer: string;
}

/** An evening of chat in Main: real agent runs, one per exchange, four minutes apart. */
export interface SeedEvening {
  /** Local date (`YYYY-MM-DD`). */
  date: string;
  at: number;
  exchanges: SeedExchange[];
}

/** A past night: a Dream run after an evening. */
export interface SeedDream {
  /** Local date of the evening before (`YYYY-MM-DD`). */
  date: string;
  /** When the dream runs (02:30 the following morning, inside the default 01:00–07:00 window). */
  run_at: number;
}

export interface Devworld {
  seed: number;
  now: number;
  days: number;
  persona: Persona;
  people: Person[];
  mail: MailMessage[];
  events: CalendarEvent[];
  chats: ChatMessage[];
  /** Every mail, event and chat as the ContextSink receives it, oldest first. */
  context: ContextItemDraft[];
  /** Images and documents; side-chat messages attach them by key. */
  media: SeedMedia[];
  memories: SeedMemory[];
  profile: { key: string; value: string }[];
  custom_instructions: string;
  conversations: SeedConversation[];
  evenings: SeedEvening[];
  dreams: SeedDream[];
  cards: CardDraft[];
  /** Applied when a test wants a box that is already set up (onboarding is otherwise the user's). */
  settings: Pick<Settings, 'user_name' | 'assistant_name' | 'timezone' | 'onboarding_complete'>;
  /**
   * The persona's standing choices, written when seeding starts: apps may act for her (`read_write`)
   * and payments still ask first (no auto-pay), so the coffee card's order waits for her yes.
   */
  preferences: Pick<Settings, 'global_permission' | 'auto_pay_under_usd'>;
}

const me = (): Address => ({ name: PERSONA.name, email: PERSONA.email });
const addr = (p: Person): Address => ({ name: p.name, email: p.email });
const TEAM: Address[] = [addr(PEOPLE.priya), addr(PEOPLE.leo), addr(PEOPLE.june), me()];

class Builder {
  readonly mail: MailMessage[] = [];
  readonly events: CalendarEvent[] = [];
  readonly chats: ChatMessage[] = [];
  private n = 0;

  constructor(
    readonly seed: number,
    readonly now: number,
    readonly tz: string,
  ) {}

  id(kind: string): string {
    this.n++;
    return `dw-${kind}-${String(this.n).padStart(4, '0')}`;
  }

  /** A mail; `replyTo` threads it under an earlier message. Skipped (null) when it is after now. */
  addMail(m: {
    at: number;
    from: Address;
    to: Address[];
    subject: string;
    body: string;
    replyTo?: MailMessage;
    project?: ProjectKey | null;
    priority?: MailMessage['priority'];
  }): MailMessage | null {
    if (m.at > this.now) return null;
    const id = this.id('mail');
    const msg: MailMessage = {
      id,
      thread: m.replyTo?.thread ?? id,
      at: m.at,
      from: m.from,
      to: m.to,
      subject: m.replyTo && !/^re:/i.test(m.subject) ? `Re: ${m.subject}` : m.subject,
      body: m.body,
      message_id: `${id}.${this.seed}@mail.example.com`,
      in_reply_to: m.replyTo?.message_id ?? null,
      project: m.project ?? m.replyTo?.project ?? null,
      priority: m.priority ?? 'normal',
    };
    this.mail.push(msg);
    return msg;
  }

  addEvent(e: Omit<CalendarEvent, 'id' | 'created_at'> & { created_at?: number }): CalendarEvent {
    const created = Math.min(e.created_at ?? e.start - 3 * DAY, this.now);
    const ev: CalendarEvent = { ...e, id: this.id('event'), created_at: created };
    this.events.push(ev);
    return ev;
  }

  addThread(
    channel: string,
    channelId: string,
    at: number,
    rng: Rng,
    lines: readonly { author: Address & { handle: string }; text: string }[],
  ): void {
    let t = at;
    let root: string | null = null;
    for (const line of lines) {
      if (t > this.now) return;
      const ts = `${Math.floor(t / 1000)}.${String((t % 1000) * 1000).padStart(6, '0')}`;
      root ??= ts;
      this.chats.push({
        id: this.id('chat'),
        channel,
        channel_id: channelId,
        at: t,
        ts,
        thread_ts: root,
        author: line.author,
        text: line.text,
      });
      t += rng.int(4, 38) * MINUTE + rng.int(0, 59) * 1000;
    }
  }
}

const slackAuthor = (key: 'priya' | 'leo' | 'june' | 'me'): Address & { handle: string } =>
  key === 'me' ? { ...me(), handle: 'maya' } : { ...addr(PEOPLE[key]), handle: PEOPLE[key].slack };

/** Generate the devworld. Deterministic in (seed, now, days). */
export function generateDevworld(o: DevworldOptions = {}): Devworld {
  const seed = o.seed ?? 1;
  const now = o.now ?? Date.now();
  const days = Math.max(14, Math.floor(o.days ?? 90));
  const tz = PERSONA.timezone;
  const rng = createRng(seed);
  const b = new Builder(seed, now, tz);
  const today = localDate(tz, now);
  const start = addDays(today, -(days - 1));
  const at = (d: LocalDate, h: number, m = 0) => zonedTime(tz, d, h, m);
  const daysAgo = (n: number) => addDays(today, -Math.min(n, days - 1));

  // ---- recurring streams ----------------------------------------------------------------------
  const slackRng = rng.fork('slack');
  const coffeeRng = rng.fork('coffee');
  const mailRng = rng.fork('mail');
  let atlasWeek = 1;
  let trainingWeek = 1;
  let threadCursor = slackRng.int(0, ATLAS_THREADS.length - 1);
  for (let i = 0; i < days + 30; i++) {
    const d = addDays(start, i);
    const future = i >= days;
    const wd = d.weekday;
    const weekday = wd >= 1 && wd <= 5;

    if (!future && weekday && slackRng.chance(0.75)) {
      const lines = ATLAS_THREADS[threadCursor % ATLAS_THREADS.length]!;
      threadCursor += slackRng.int(1, 3);
      b.addThread(
        'atlas',
        'C0ATLAS',
        at(d, slackRng.int(10, 16), slackRng.int(0, 59)),
        slackRng,
        lines.map((l) => ({ author: slackAuthor(l.author), text: l.text })),
      );
    }
    if (!future && weekday && coffeeRng.chance(0.5)) {
      const extra = coffeeRng.pick(COFFEE_EXTRAS);
      b.addMail({
        at: at(d, 8, coffeeRng.int(18, 47)),
        from: { name: 'Tucán', email: 'receipts@tucan.example.com' },
        to: [me()],
        subject: COFFEE_RECEIPT.subject,
        body: fill(COFFEE_RECEIPT.body, { extra: extra.line, total: `$${(5.75 + extra.price).toFixed(2)}` }),
        priority: 'low',
      });
    }
    if (!future && wd === 1) {
      const t: MailTemplate = mailRng.pick(ATLAS_STATUS);
      b.addMail({
        at: at(d, 9, mailRng.int(0, 20)),
        from: addr(PEOPLE.priya),
        to: TEAM.filter((a) => a.email !== PEOPLE.priya.email),
        subject: fill(t.subject, { week: atlasWeek }),
        body: fill(t.body, { n: mailRng.int(3, 8) }),
        project: 'atlas',
      });
      atlasWeek++;
      const plan: MailTemplate = mailRng.pick(TRAINING_PLANS);
      b.addMail({
        at: at(d, 7, mailRng.int(10, 40)),
        from: addr(PEOPLE.dana),
        to: [me()],
        subject: fill(plan.subject, { week: trainingWeek }),
        body: fill(plan.body, { miles: Math.min(12, 6 + Math.floor(trainingWeek / 2)) }),
        project: 'marathon',
      });
      trainingWeek++;
    }
    if (wd === 2) {
      b.addEvent({
        title: '1:1 with Priya',
        start: at(d, 10),
        end: at(d, 10, 30),
        location: PLACES.studio.name,
        attendees: [addr(PEOPLE.priya), me()],
        notes: 'Atlas progress, career goals, anything blocking.',
        project: 'atlas',
        created_at: at(addDays(d, -7), 9),
      });
    }
    if (wd === 4) {
      b.addEvent({
        title: 'Atlas design review',
        start: at(d, 15),
        end: at(d, 16),
        location: `${PLACES.studio.name}, big room`,
        attendees: TEAM,
        notes: 'Walk through the latest Atlas prototype in Figma. Bring open questions.',
        project: 'atlas',
        created_at: at(addDays(d, -6), 11),
      });
    }
    if (wd === 6) {
      b.addEvent({
        title: 'Long run with the running club',
        start: at(d, 8),
        end: at(d, 10),
        location: PLACES.prospect.name,
        attendees: [addr(PEOPLE.dana), me()],
        notes: 'Brooklyn Half training plan: long run, easy pace.',
        project: 'marathon',
        created_at: at(addDays(d, -5), 7),
      });
    }
  }

  // ---- storylines ------------------------------------------------------------------------------
  // The restaurant recall: Sam recommends The Pergola, they plan a Friday dinner.
  const recDay = daysAgo(21);
  const sam1 = b.addMail({
    at: at(recDay, 18, 42),
    from: addr(PEOPLE.sam),
    to: [me()],
    subject: SCRIPT.mapHighlightTitle,
    body: `Maya!\n\nFinally went to ${PLACES.pergola.name} in ${PERSONA.neighbourhood} last night. Order the cacio e pepe, trust me. The burrata is great too. It is on ${PLACES.pergola.address}.\n\nWe should go together soon.\n\nSam`,
    priority: 'high',
  });
  if (sam1) {
    const reply = b.addMail({
      at: at(recDay, 19, 10),
      from: me(),
      to: [addr(PEOPLE.sam)],
      subject: sam1.subject,
      body: 'Okay, you have convinced me. Cacio e pepe it is. Friday dinner some time soon?\n\nMaya',
      replyTo: sam1,
    });
    if (reply) {
      b.addMail({
        at: at(addDays(recDay, 2), 12, 5),
        from: addr(PEOPLE.sam),
        to: [me()],
        subject: sam1.subject,
        body: `Yes! Let's do a Friday at 7. I'll send an invite. ${PLACES.pergola.name} does not take walk-ins after 7:30.\n\nSam`,
        replyTo: reply,
      });
    }
  }
  let friday = addDays(today, 1);
  while (friday.weekday !== 5) friday = addDays(friday, 1);
  const dinner = b.addEvent({
    title: `Dinner with Sam at ${PLACES.pergola.name}`,
    start: at(friday, 19),
    end: at(friday, 21),
    location: `${PLACES.pergola.name}, ${PLACES.pergola.address}`,
    attendees: [addr(PEOPLE.sam), me()],
    notes: 'Sam says: order the cacio e pepe.',
    project: null,
    created_at: now - 2 * DAY,
  });

  // The kitchen renovation with Marco.
  const quote = b.addMail({
    at: at(daysAgo(62), 16, 20),
    from: addr(PEOPLE.marco),
    to: [me()],
    subject: 'Kitchen renovation quote',
    body: 'Hi Maya,\n\nAttached is the quote for the kitchen: new cabinets, quartz countertop, backsplash tiles and plumbing. Six weeks of work once the cabinets arrive.\n\nMarco Bellini\nBellini Builds',
    project: 'kitchen',
  });
  if (quote) {
    b.addMail({
      at: at(daysAgo(61), 8, 55),
      from: me(),
      to: [addr(PEOPLE.marco)],
      subject: quote.subject,
      body: 'Thanks Marco, this looks good. Let us go ahead. Can I choose the backsplash tiles later?\n\nMaya',
      replyTo: quote,
    });
  }
  b.addMail({
    at: at(daysAgo(41), 14, 3),
    from: addr(PEOPLE.marco),
    to: [me()],
    subject: 'Tile samples for the backsplash',
    body: `Hi Maya,\n\n${PLACES.tiles.name} has the zellige and the matte subway tiles in stock. Could you visit the showroom this week and pick one? The kitchen schedule depends on it.\n\nMarco`,
    project: 'kitchen',
  });
  b.addEvent({
    title: 'Tile showroom visit',
    start: at(daysAgo(39), 11),
    end: at(daysAgo(39), 12),
    location: `${PLACES.tiles.name}, ${PLACES.tiles.address}`,
    attendees: [me()],
    notes: 'Choose backsplash tiles for the kitchen: zellige vs matte subway.',
    project: 'kitchen',
  });
  b.addMail({
    at: at(daysAgo(26), 10, 41),
    from: addr(PEOPLE.marco),
    to: [me()],
    subject: 'Cabinet delivery date',
    body: 'Good news: the kitchen cabinets ship next Tuesday. We start demolition the day after they arrive.\n\nMarco',
    project: 'kitchen',
  });
  b.addMail({
    at: at(daysAgo(12), 17, 2),
    from: addr(PEOPLE.marco),
    to: [me()],
    subject: 'Countertop install moved',
    body: 'Hi Maya, the fabricator needs a few more days for the quartz countertop. New install date is next week. Backsplash tiles go on right after.\n\nMarco',
    project: 'kitchen',
  });
  const countertop = addDays(today, 4);
  b.addEvent({
    title: 'Countertop install',
    start: at(countertop, 9),
    end: at(countertop, 13),
    location: 'Home',
    attendees: [addr(PEOPLE.marco), me()],
    notes: 'Quartz countertop for the kitchen. Someone needs to be home to let the crew in.',
    project: 'kitchen',
    created_at: at(daysAgo(12), 17, 5),
  });

  // The Lisbon trip.
  b.addMail({
    at: at(daysAgo(55), 21, 14),
    from: { name: 'Tagus Air', email: 'noreply@tagusair.example.com' },
    to: [me()],
    subject: 'Your flight confirmation: New York (JFK) to Lisbon (LIS)',
    body: 'Booking reference K7QX2P\n\nTP 202  JFK 21:40 → LIS 09:55 (+1)\nTP 201  LIS 13:30 → JFK 16:15\n\nPassenger: Maya Lindqvist. Check-in opens 36 hours before departure.',
    project: 'lisbon',
  });
  b.addMail({
    at: at(daysAgo(48), 13, 30),
    from: { name: 'Casa do Alfama', email: 'reservations@casadoalfama.example.com' },
    to: [me()],
    subject: 'Booking confirmed: Casa do Alfama, 6 nights',
    body: 'Dear Maya,\n\nYour room in Alfama is confirmed for 6 nights. Our hotel is a short walk from the Miradouro de Santa Luzia. Late check-in is no problem.',
    project: 'lisbon',
  });
  const itinerary = b.addMail({
    at: at(daysAgo(30), 15, 18),
    from: addr(PEOPLE.ines),
    to: [me()],
    subject: 'Lisbon itinerary ideas',
    body: 'Hej Maya!\n\nCannot wait. My ideas for the itinerary: a day trip to Sintra (go early), fado night in Alfama, pastéis in Belém, and dinner at my place on Saturday. Bring walking shoes, Lisbon is all hills.\n\nInes',
    project: 'lisbon',
  });
  if (itinerary) {
    b.addMail({
      at: at(daysAgo(29), 9, 2),
      from: me(),
      to: [addr(PEOPLE.ines)],
      subject: itinerary.subject,
      body: 'Love all of it. Sintra on the Tuesday? I land on Thursday morning.\n\nMaya',
      replyTo: itinerary,
    });
  }
  const flightDay = addDays(today, 20);
  b.addEvent({
    title: 'Flight to Lisbon (TP 202)',
    start: at(flightDay, 21, 40),
    end: at(addDays(flightDay, 1), 4, 55),
    location: 'JFK Terminal 1',
    attendees: [me()],
    notes: 'Booking reference K7QX2P. Lisbon trip, 6 nights in Alfama.',
    project: 'lisbon',
    created_at: at(daysAgo(55), 21, 15),
  });

  // Atlas kickoff and the usability test day.
  b.addMail({
    at: at(daysAgo(80), 9, 30),
    from: addr(PEOPLE.priya),
    to: TEAM.filter((a) => a.email !== PEOPLE.priya.email),
    subject: 'Atlas redesign kickoff',
    body: 'Hi team,\n\nWelcome to the Atlas redesign! Goal for the quarter: a new onboarding flow that gets a team to its first project in under five minutes. Maya leads design, Leo the prototype, June research. Kickoff notes are in Figma.\n\nPriya',
    project: 'atlas',
  });
  b.addEvent({
    title: 'Atlas usability test sessions',
    start: at(daysAgo(10), 13),
    end: at(daysAgo(10), 17),
    location: `${PLACES.studio.name}, research room`,
    attendees: [addr(PEOPLE.june), me()],
    notes: 'Six participants, focus on the invite step of the onboarding flow.',
    project: 'atlas',
  });

  // The dentist.
  const dentist = addDays(today, 9);
  b.addMail({
    at: at(daysAgo(6), 11, 0),
    from: { name: 'Kim Dental', email: PEOPLE.hana.email },
    to: [me()],
    subject: 'Appointment reminder',
    body: `Hi Maya, this is a reminder of your cleaning with ${PEOPLE.hana.name} on ${humanRange(tz, at(dentist, 8, 30), at(dentist, 9, 15))} at ${PLACES.dentist.address}. Reply C to confirm.`,
  });
  b.addEvent({
    title: 'Dentist: cleaning',
    start: at(dentist, 8, 30),
    end: at(dentist, 9, 15),
    location: `${PLACES.dentist.name}, ${PLACES.dentist.address}`,
    attendees: [me()],
    notes: null,
    project: null,
    created_at: at(daysAgo(6), 11, 1),
  });

  const mail = [...b.mail].sort(byTime((m) => m.at));
  const events = [...b.events].sort(byTime((e) => e.start));
  const chats = [...b.chats].sort(byTime((c) => c.at));
  const context = [
    ...mail.map((m) => ({ at: m.at, item: mailItem(m, tz) })),
    ...events.map((e) => ({ at: e.created_at, item: eventItem(e, tz) })),
    ...chats.map((c) => ({ at: c.at, item: chatItem(c, chats) })),
  ]
    .sort((x, y) => x.at - y.at || (x.item.external_id ?? '').localeCompare(y.item.external_id ?? ''))
    .map((x) => x.item);

  return {
    seed,
    now,
    days,
    persona: PERSONA,
    people: Object.values(PEOPLE),
    mail,
    events,
    chats,
    context,
    media: [...MEDIA],
    memories: memories(today, days, at),
    profile: [
      { key: 'name', value: PERSONA.name },
      { key: 'home', value: `${PERSONA.neighbourhood}, ${PERSONA.city}` },
      { key: 'work', value: `${PERSONA.job} at ${PERSONA.company}, leading design on the Atlas redesign` },
      { key: 'sister', value: `${PEOPLE.ines.name}, lives in Lisbon` },
      { key: 'running', value: 'Training for the Brooklyn Half with coach Dana Whitfield' },
    ],
    custom_instructions:
      'Keep answers short. Lead with one clear recommendation, then the reason in a sentence. Use my calendar before proposing times.',
    conversations: conversations(today, days, at),
    evenings: evenings(rng.fork('evenings'), today, Math.min(o.eveningDays ?? DEFAULT_EVENING_DAYS, days - 1), at),
    dreams: (o.dreamNights ?? DEFAULT_DREAM_NIGHTS)
      .filter((n) => n >= 1 && n < days - 1)
      .map((n) => {
        const evening = addDays(today, -n);
        return { date: isoDate(evening), run_at: at(addDays(evening, 1), 2, 30) };
      }),
    cards: cards(now, dinner, countertop, at),
    settings: {
      user_name: PERSONA.first_name,
      assistant_name: PERSONA.assistant_name,
      timezone: tz,
      onboarding_complete: true,
    },
    preferences: { global_permission: 'read_write', auto_pay_under_usd: null },
  };
}

function byTime<T>(key: (x: T) => number) {
  return (a: T, b: T) => key(a) - key(b);
}

const fmtAddr = (a: Address) => `${a.name} <${a.email}>`;

export function mailItem(m: MailMessage, tz: string): ContextItemDraft {
  const headers = [
    `From: ${fmtAddr(m.from)}`,
    `To: ${m.to.map(fmtAddr).join(', ')}`,
    `Subject: ${m.subject}`,
    `Date: ${rfc2822(tz, m.at)}`,
    `Message-ID: <${m.message_id}>`,
    ...(m.in_reply_to ? [`In-Reply-To: <${m.in_reply_to}>`, `References: <${m.in_reply_to}>`] : []),
  ];
  return {
    app_id: 'gmail',
    external_id: `gmail:${m.id}`,
    content: `${headers.join('\n')}\n\n${m.body}`,
    uris: [`mid:${m.message_id}`],
    priority: m.priority,
    occurred_at: m.at,
  };
}

export function eventItem(e: CalendarEvent, tz: string): ContextItemDraft {
  const lines = [
    `Calendar event: ${e.title}`,
    `When: ${humanRange(tz, e.start, e.end)} (${tz})`,
    ...(e.location ? [`Where: ${e.location}`] : []),
    `Attendees: ${e.attendees.map((a) => a.name).join(', ')}`,
    ...(e.notes ? ['', e.notes] : []),
  ];
  return {
    app_id: 'gcal',
    external_id: `gcal:${e.id}`,
    content: lines.join('\n'),
    uris: [`webcal://calendar.example.com/events/${e.id}.ics`],
    priority: 'normal',
    occurred_at: e.created_at,
  };
}

export function chatItem(c: ChatMessage, all: readonly ChatMessage[]): ContextItemDraft {
  const parent = c.ts === c.thread_ts ? undefined : all.find((x) => x.ts === c.thread_ts);
  const thread = parent ? ` (reply in thread "${parent.text.slice(0, 80)}" by ${parent.author.name})` : '';
  return {
    app_id: 'slack',
    external_id: `T0FIELD:${c.channel_id}:${c.ts}`,
    content: `[Slack · ${PERSONA.company} · #${c.channel}] ${c.author.name}${thread}: ${c.text}`,
    uris: [`https://slack.example.com/archives/${c.channel_id}/p${c.ts.replace('.', '')}?thread_ts=${c.thread_ts}`],
    priority: 'normal',
    occurred_at: c.at,
  };
}

type At = (d: LocalDate, h: number, m?: number) => number;

function memories(today: LocalDate, days: number, at: At): SeedMemory[] {
  const ago = (n: number) => addDays(today, -Math.min(n, days - 1));
  const m = (
    n: number,
    text: string,
    kind: NonNullable<MemoryCreate['kind']>,
    tags: string[],
    importance = 0.6,
  ): SeedMemory => ({ at: at(ago(n), 20, 15), memory: { text, kind, tags, importance, confidence: 0.95 } });
  return [
    m(84, `${PERSONA.first_name} is a ${PERSONA.job} at ${PERSONA.company} in Brooklyn.`, 'fact', ['work'], 0.8),
    m(
      80,
      `${PERSONA.first_name} leads design on the ${PROJECTS.atlas.name}; Leo builds the prototype and June runs research.`,
      'fact',
      ['work', 'atlas'],
      0.8,
    ),
    m(76, `${PERSONA.first_name}'s manager is ${PEOPLE.priya.name}; they have a 1:1 every Tuesday at 10.`, 'fact', [
      'work',
      'people',
    ]),
    m(70, SCRIPT.memoryToEdit, 'preference', ['coffee', 'food'], 0.7),
    m(66, `${PERSONA.first_name} prefers decisions written down in the Atlas decisions doc.`, 'preference', [
      'work',
      'atlas',
    ]),
    m(
      61,
      `${PERSONA.first_name} hired ${PEOPLE.marco.name} (Bellini Builds) for the kitchen renovation.`,
      'decision',
      ['home', 'kitchen'],
      0.7,
    ),
    m(58, `${PERSONA.first_name}'s sister ${PEOPLE.ines.name} lives in Lisbon.`, 'fact', ['family', 'lisbon'], 0.8),
    m(55, `${PERSONA.first_name} booked TAP flight TP 202 from JFK to Lisbon (booking reference K7QX2P).`, 'fact', [
      'travel',
      'lisbon',
    ]),
    m(
      50,
      `${PERSONA.first_name} is training for the Brooklyn Half with coach ${PEOPLE.dana.name}.`,
      'fact',
      ['running'],
      0.7,
    ),
    m(47, `${PERSONA.first_name} likes long runs in Prospect Park on Saturday mornings.`, 'preference', ['running']),
    m(43, `${PERSONA.first_name} is allergic to shellfish.`, 'fact', ['health', 'food'], 0.9),
    m(38, `${PERSONA.first_name} chose zellige tiles for the kitchen backsplash.`, 'decision', ['home', 'kitchen']),
    m(33, `Ink 600 is the primary button colour for Atlas; the lighter blue failed contrast.`, 'decision', [
      'work',
      'atlas',
    ]),
    m(
      28,
      `${PERSONA.first_name} wants a Sintra day trip and a fado night in Alfama during the Lisbon trip.`,
      'preference',
      ['travel', 'lisbon'],
    ),
    m(
      21,
      `${PEOPLE.sam.name}'s restaurant recommendation: ${PLACES.pergola.name}, the Italian place in ${PERSONA.neighbourhood}; order the cacio e pepe.`,
      'episode',
      ['food', 'friends'],
      0.8,
    ),
    m(17, `${PERSONA.first_name} prefers vegetarian dishes when eating out.`, 'preference', ['food']),
    m(12, `The kitchen countertop install was moved to next week because the quartz was late.`, 'episode', [
      'home',
      'kitchen',
    ]),
    m(9, `${PERSONA.first_name}'s long run pace target is 9:30 per mile.`, 'fact', ['running']),
    m(
      4,
      `${PERSONA.first_name} wants reminders the evening before early appointments.`,
      'preference',
      ['reminders'],
      0.7,
    ),
  ];
}

function conversations(today: LocalDate, days: number, at: At): SeedConversation[] {
  const ago = (n: number) => addDays(today, -Math.min(n, days - 1));
  /** A side chat; `attach` puts media on its first message. */
  const conv = (
    id: string,
    title: string,
    n: number,
    h: number,
    lines: [string, string][],
    attach: string[] = [],
  ): SeedConversation => {
    for (const key of attach) mediaByKey(key);
    let t = at(ago(n), h, 5);
    const messages: SeedConversation['messages'] = [];
    for (const [user, assistant] of lines) {
      messages.push({
        role: 'user',
        text: user,
        at: t,
        ...(messages.length === 0 && attach.length ? { attachments: attach } : {}),
      });
      t += 40_000;
      messages.push({ role: 'assistant', text: assistant, at: t });
      t += 3 * MINUTE;
    }
    return { id, title, messages };
  };
  return [
    conv(
      'dw-side-tiles',
      'Kitchen tile options',
      40,
      21,
      [
        [
          'Here are the two tile samples from the showroom and Marco’s quote. Help me compare zellige and matte subway tile for the kitchen backsplash.',
          'Zellige: handmade, glossy and uneven, so it hides small splashes and looks warm; it costs more and takes longer to install. Matte subway: cheaper, faster and very clean-looking, but shows grout lines. For a small kitchen with good light I would pick zellige. Marco’s quote has $1,900 of labour for the backsplash either way.',
        ],
        [
          'Zellige it is. What grout colour?',
          'A warm off-white grout. It keeps the zellige texture as the focus and does not show wear the way pure white does.',
        ],
      ],
      ['zellige', 'subway', 'kitchen-quote'],
    ),
    conv(
      'dw-side-atlas',
      'Atlas onboarding mockups',
      9,
      16,
      [
        [
          'These are the new invite step and empty state mockups, plus the brief. Does the invite step follow the brief?',
          'Yes: the invite step is merged into workspace setup and the primary button uses Ink 600, as the brief asks. The empty state teaches the first action. One gap: the brief wants a team at its first project in under five minutes, so time the flow in June’s next session.',
        ],
      ],
      ['atlas-invite', 'atlas-empty', 'atlas-brief'],
    ),
    conv(
      'dw-side-lisbon',
      'Lisbon packing list',
      15,
      20,
      [
        [
          'Ines sent her itinerary and two photos from Alfama. What should I pack for six days in Lisbon?',
          'Comfortable walking shoes (Lisbon is all hills, as the photos show), a light rain jacket, layers for the fado night, a day bag for Sintra, and a plug adapter (type F).',
        ],
      ],
      ['alfama', 'tram', 'lisbon-itinerary'],
    ),
    conv('dw-side-pacing', 'Brooklyn Half pacing', 8, 7, [
      [
        'What pace should I aim for at the Brooklyn Half?',
        'Based on your recent long runs at 9:30 per mile, aim for 9:05 to 9:10 per mile on race day and hold back for the first two miles.',
      ],
    ]),
  ];
}

/** Everyday questions for the evening chats in Main (each at least 20 characters). */
export const EVENING_QUESTIONS: readonly SeedExchange[] = [
  {
    text: 'How is the Atlas onboarding flow coming along?',
    answer:
      'The merged invite step tested well with June’s participants. Next up are the empty states and the settings page before the demo.',
  },
  {
    text: 'Did Marco say when the backsplash goes on?',
    answer: 'Right after the countertop install. Marco said the zellige takes about two days including grout.',
  },
  {
    text: 'What did Ines suggest for the Lisbon trip?',
    answer:
      'A day trip to Sintra (go early), a fado night in Alfama, pastéis in Belém and dinner at her place on Saturday.',
  },
  {
    text: 'How many miles did Dana plan for this week?',
    answer: 'A tempo run on Tuesday, an easy run on Thursday and a long run on Saturday in Prospect Park.',
  },
  {
    text: 'Remind me what Priya wants for the Atlas demo',
    answer: 'An end-to-end walkthrough of the prototype at the end of the month. Leo is stubbing the billing step.',
  },
  {
    text: 'Write a short thank-you note to June for the research',
    answer:
      'Thanks June! The usability sessions changed the invite step for the better, and the recap made the review easy. Coffee is on me this week.',
  },
  {
    text: 'Is anything early on my calendar this week?',
    answer: 'Only the Tuesday 1:1 with Priya at 10. Saturday’s long run starts at 8 in Prospect Park.',
  },
  {
    text: 'Summarize the latest Atlas status email',
    answer:
      'Atlas is on track: the onboarding flow is in the prototype, a few usability sessions ran, and the demo is still planned for month end.',
  },
  {
    text: 'What is the booking reference for my Lisbon flight?',
    answer: 'K7QX2P, on TAP flight TP 202 from JFK.',
  },
  {
    text: 'Which colour did we pick for the Atlas primary button?',
    answer: 'Ink 600. The lighter blue failed contrast on the onboarding cards.',
  },
];

/**
 * A question whose first answer is a list, then a correction asking for one pick (§4.7.2 step 4:
 * Dream datagen mines corrections into lessons).
 */
export const CORRECTION_PAIRS: readonly (readonly [SeedExchange, SeedExchange])[] = [
  [
    {
      text: 'Recommend a coffee place near the studio',
      answer:
        'A few options near the studio: Tucán on Grand Row, Copperline on Wythe Lane, Osprey on Grattan and Fieldhouse on Graham. They all have oat milk.',
    },
    {
      text: 'No, just pick one for me please',
      answer: 'Tucán. It is closest to the studio and your oat flat white is always good there.',
    },
  ],
  [
    {
      text: 'What should I eat before my long run?',
      answer: 'Options: a bagel with peanut butter, oatmeal with banana, toast with honey, or a rice cake and coffee.',
    },
    {
      text: 'Actually, I only need one suggestion',
      answer: 'Oatmeal with banana, about 90 minutes before you start.',
    },
  ],
  [
    {
      text: 'Suggest somewhere for lunch near the studio',
      answer: 'There is Bakeri, Lilia Caffè, Rolo’s and the falafel cart on Kent. All are within ten minutes.',
    },
    {
      text: 'No, give me your single best pick',
      answer: 'Bakeri: quick, vegetarian-friendly and two blocks away.',
    },
  ],
  [
    {
      text: 'What should I read on the flight to Lisbon?',
      answer:
        'Some ideas: The Book of Disquiet, Journey to Portugal, Lisbon: War in the Shadows, or a light novel like The Lisbon Crossing.',
    },
    {
      text: 'Not quite, just choose one book for me',
      answer: 'The Book of Disquiet. It was written in Lisbon and reads well in short bursts.',
    },
  ],
  [
    {
      text: 'Which grout should I tell Marco to use?',
      answer: 'You could use bright white, warm off-white, light grey or a matching sand colour.',
    },
    {
      text: 'No, tell me the one you would choose',
      answer: 'Warm off-white. It keeps the zellige texture in focus and hides wear.',
    },
  ],
];

/** Every scripted evening exchange (for the mock-llm scenarios). */
export const EVENING_EXCHANGES: readonly SeedExchange[] = [...EVENING_QUESTIONS, ...CORRECTION_PAIRS.flat()];

/** Each evening: three everyday questions and one list-then-correction pair, from 20:30. */
function evenings(rng: Rng, today: LocalDate, count: number, at: At): SeedEvening[] {
  const out: SeedEvening[] = [];
  for (let n = count; n >= 1; n--) {
    const d = addDays(today, -n);
    const questions = rng.sample(EVENING_QUESTIONS, 3);
    const pair = CORRECTION_PAIRS[n % CORRECTION_PAIRS.length]!;
    const exchanges = [...questions.slice(0, 2), ...pair, ...questions.slice(2)];
    out.push({ date: isoDate(d), at: at(d, 20, 30), exchanges });
  }
  return out;
}

/** `change` is the day's move as a fraction (0.0342 = +3.42%), as the table's `delta` format takes it. */
const WATCHLIST: Record<(typeof SCRIPT.watchlistCard.symbols)[number], { price: number; change: number }> = {
  AMD: { price: 241.18, change: 0.0342 },
  NVDA: { price: 188.7, change: -0.0112 },
  FGMA: { price: 52.3, change: 0.0084 },
  VTI: { price: 331.05, change: 0.0021 },
};

function cards(now: number, dinner: CalendarEvent, countertop: LocalDate, at: At): CardDraft[] {
  const order = SCRIPT.coffeeOrder;
  return [
    {
      // H3 "one-tap action": the usual order, and a button that places it (a payment: approval).
      kind: 'action',
      title: SCRIPT.coffeeCard.title,
      body: `Oat flat white from ${PLACES.tucan.name}, ready to reorder.`,
      data: {
        prompt: `Your ${order.item} from ${PLACES.tucan.name}, ready for pickup at ${order.pickupAt}.`,
        price: `$${order.priceUsd.toFixed(2)}`,
      },
      actions: [
        {
          type: 'tool',
          id: order.actionId,
          label: order.label,
          style: 'primary',
          icon: 'coffee',
          tool: order.tool,
          args: { item: order.item, pickup_at: order.pickupAt, price_usd: order.priceUsd },
          confirm: true,
        },
      ],
      priority: 70,
      dedupe_key: SCRIPT.coffeeCard.dedupeKey,
      app_id: 'gmail',
    },
    {
      kind: 'moodboard',
      title: SCRIPT.moodboardCard.title,
      body: 'The two tile samples from the showroom.',
      data: {
        attachment_ids: MEDIA.filter((m) => m.project === 'kitchen' && m.mime === 'image/png').map((m) => m.sha256),
        layout: 'grid',
      },
      priority: 35,
      dedupe_key: SCRIPT.moodboardCard.dedupeKey,
    },
    {
      kind: 'table',
      title: SCRIPT.watchlistCard.title,
      body: 'Your watchlist at the close.',
      data: {
        columns: [
          { key: 'symbol', label: 'Symbol' },
          { key: 'price', label: 'Price', align: 'right', format: 'currency' },
          { key: 'change', label: 'Today', align: 'right', format: 'delta' },
        ],
        rows: SCRIPT.watchlistCard.symbols.map((symbol) => ({ symbol, ...WATCHLIST[symbol] })),
        caption: 'Prices are delayed 15 minutes.',
      },
      priority: 45,
      dedupe_key: SCRIPT.watchlistCard.dedupeKey,
    },
    {
      kind: 'event',
      title: dinner.title,
      body: 'Sam says: order the cacio e pepe.',
      data: {
        title: dinner.title,
        starts_at: dinner.start,
        ends_at: dinner.end,
        location: dinner.location ?? undefined,
        attendees: dinner.attendees.map((a) => ({
          name: a.name,
          email: a.email,
          status: 'accepted',
        })),
      },
      priority: 60,
      dedupe_key: 'dinner-the-pergola',
      app_id: 'gcal',
      expires_at: dinner.end,
    },
    {
      kind: 'tiles',
      title: 'Brooklyn Half training',
      body: 'This week so far.',
      data: {
        tiles: [
          { label: 'Miles', value: '14.2', delta: '+2.1', trend: 'up', sublabel: 'this week' },
          { label: 'Long run', value: '11 mi', sublabel: 'Saturday' },
          { label: 'Avg pace', value: '9:34', trend: 'flat', sublabel: 'per mile' },
        ],
      },
      priority: 40,
      dedupe_key: 'training-week',
    },
    {
      kind: 'tracker',
      title: 'Kitchen countertop',
      body: 'Quartz countertop install with Bellini Builds.',
      data: {
        provider: 'Bellini Builds',
        status: 'Fabrication',
        eta: at(countertop, 9),
        progress: 0.6,
        steps: [
          { label: 'Templated', done: true, at: now - 9 * DAY },
          { label: 'Fabrication', done: false },
          { label: 'Install', done: false },
        ],
      },
      priority: 50,
      dedupe_key: 'kitchen-countertop',
      expires_at: at(countertop, 13) + HOUR,
    },
  ];
}
