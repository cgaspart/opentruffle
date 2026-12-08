import type { Approval, Card, CardDataByKind, CardKind } from '@opentruffle/shared';

/**
 * One Home card of every kind in shared/cards.ts, written as the proactive run would for the
 * devworld persona (Sam, in Lisbon): used by the fake backend, the screenshot stories and the
 * unit tests. `now` pins every timestamp so screenshots are stable.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;

/** 15:00 local time on the day of `now` (event cards). */
function todayAt(now: number, h: number, m = 0): number {
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

type Draft<K extends CardKind> = Partial<Omit<Card, 'kind' | 'data'>> & {
  id: string;
  kind: K;
  title: string;
  data: CardDataByKind[K];
};

export function card<K extends CardKind>(now: number, d: Draft<K>): Card {
  return {
    app_id: null,
    connection_id: null,
    body: null,
    actions: [],
    live: null,
    priority: 50,
    score: 50,
    dedupe_key: d.id,
    thread_id: null,
    source_context_ids: [],
    state: 'active',
    engaged_at: null,
    created_at: now - HOUR,
    updated_at: now - 10 * MIN,
    expires_at: null,
    ...d,
    data: d.data as Card['data'],
  };
}

export interface FixtureImageIds {
  sintra: [string, string, string, string];
  coffee: string;
  mood: [string, string, string, string, string];
}

export const APPROVAL_CARD_ID = 'card_invoice';
export const APPROVAL_ID = 'apr_home_invoice';

export function fixtureCards(now: number, img: FixtureImageIds): Card[] {
  return [
    card(now, {
      id: 'card_delivery',
      kind: 'tracker',
      app_id: 'ubereats',
      title: 'Your oat flat white is on the way',
      body: 'Fabrica Coffee Roasters, Rua das Flores. Courier: Inês on a scooter.',
      priority: 90,
      score: 96,
      updated_at: now - 1 * MIN,
      live: { tool: 'ubereats.main.track_order', args: { order_id: 'UE-4471' }, every: '30s' },
      data: {
        provider: 'Uber Eats',
        status: 'Out for delivery',
        eta: now + 12 * MIN,
        progress: 0.62,
        steps: [
          { label: 'Order placed', done: true, at: now - 21 * MIN },
          { label: 'Preparing', done: true, at: now - 17 * MIN },
          { label: 'Picked up', done: true, at: now - 6 * MIN },
          { label: 'Arriving', done: false },
        ],
        map_url: 'https://maps.example.com/track/UE-4471',
      },
    }),
    card(now, {
      id: 'card_player',
      kind: 'player',
      app_id: 'spotify',
      title: 'Now playing',
      priority: 70,
      score: 88,
      updated_at: now - 30_000,
      live: { tool: 'spotify.main.now_playing', args: {}, every: '15s' },
      actions: [
        {
          type: 'tool',
          id: 'previous',
          label: 'Previous',
          style: 'secondary',
          tool: 'spotify.main.previous',
          args: {},
        },
        { type: 'tool', id: 'pause', label: 'Pause', style: 'secondary', tool: 'spotify.main.pause', args: {} },
        { type: 'tool', id: 'play', label: 'Play', style: 'secondary', tool: 'spotify.main.play', args: {} },
        { type: 'tool', id: 'next', label: 'Next', style: 'secondary', tool: 'spotify.main.next', args: {} },
        {
          type: 'tool',
          id: 'save',
          label: 'Save to Liked',
          style: 'secondary',
          icon: 'heart',
          tool: 'spotify.main.save_track',
          args: {},
        },
      ],
      data: {
        provider: 'spotify',
        track: 'Pink + White',
        artist: 'Frank Ocean',
        album: 'Blonde',
        art_url: 'https://i.scdn.co/image/ab67616d0000b273c5649add07ed3720be9d5526',
        is_playing: true,
        progress_ms: 84_000,
        duration_ms: 184_000,
        device: 'Living room',
        uri: 'spotify:track:3xKsf9qdS1CyvXSMEid6g8',
      },
    }),
    card(now, {
      id: 'card_watchlist',
      kind: 'table',
      app_id: 'alphavantage',
      title: 'Your watchlist moved overnight',
      body: 'AMD is up after the earnings call; ASML slipped on the export news.',
      priority: 60,
      score: 80,
      updated_at: now - 42 * MIN,
      data: {
        columns: [
          { key: 'symbol', label: 'Symbol' },
          { key: 'price', label: 'Price', format: 'currency' },
          { key: 'change', label: 'Change', format: 'delta' },
        ],
        rows: [
          { symbol: 'AMD', price: 168.42, change: 0.034 },
          { symbol: 'NVDA', price: 142.1, change: 0.0121 },
          { symbol: 'ASML', price: 701.5, change: -0.021, currency: 'EUR' },
          { symbol: 'SAP', price: 236.8, change: 0, currency: 'EUR' },
        ],
        caption: 'Prices at the open',
      },
    }),
    card(now, {
      id: 'card_review',
      kind: 'event',
      app_id: 'google',
      title: 'Design review moved to 3pm',
      body: 'Ada pushed it an hour so Priya can join from the airport.',
      priority: 75,
      score: 84,
      updated_at: now - 25 * MIN,
      actions: [
        {
          type: 'tool',
          id: 'notes',
          label: 'Join to take notes',
          style: 'secondary',
          icon: 'chat',
          tool: 'meeting_join',
          args: {},
        },
      ],
      data: {
        title: 'Studio design review',
        starts_at: todayAt(now, 15),
        ends_at: todayAt(now, 15, 45),
        location: 'Studio 2, Rua das Flores 28',
        change: 'Moved from 2:00 PM',
        url: 'https://calendar.example.com/event/review',
        attendees: [
          { name: 'Ada Lovelace', email: 'ada@studio.example', status: 'accepted' },
          { name: 'Priya Raman', email: 'priya@studio.example', status: 'tentative' },
          { name: 'Tomás Silva', email: 'tomas@studio.example', status: 'accepted' },
          { name: 'Marguerite Dubois', email: 'marguerite@studio.example', status: 'needs_action' },
          { name: 'Lin Chen', email: 'lin@studio.example', status: 'declined' },
        ],
      },
    }),
    card(now, {
      id: 'card_money',
      kind: 'tiles',
      app_id: 'bank',
      title: 'Money this week',
      priority: 50,
      score: 70,
      updated_at: now - 3 * HOUR,
      data: {
        tiles: [
          { label: 'Checking', value: '€4,210.55', delta: '+€1,200', trend: 'up', sublabel: 'salary in' },
          { label: 'Savings', value: '€12,940', delta: '+0.4%', trend: 'up' },
          { label: 'Card spend', value: '€386.20', delta: '−€42', trend: 'down', sublabel: 'vs last week' },
          { label: 'Rent due', value: '€1,150', sublabel: 'in 3 days', trend: 'flat' },
        ],
      },
    }),
    card(now, {
      id: 'card_coffee',
      kind: 'action',
      app_id: 'ubereats',
      title: 'Your usual before the review?',
      priority: 65,
      score: 78,
      updated_at: now - 8 * MIN,
      actions: [
        {
          type: 'tool',
          id: 'order',
          label: 'Order it',
          style: 'primary',
          icon: 'coffee',
          tool: 'ubereats.main.reorder',
          args: { order_id: 'UE-4471' },
          confirm: true,
        },
      ],
      data: {
        prompt: 'Oat flat white from Fabrica, delivered to the studio by 2:45.',
        image_url: `/api/attachments/${img.coffee}`,
        price: '€3.80',
      },
    }),
    card(now, {
      id: APPROVAL_CARD_ID,
      kind: 'approval',
      app_id: 'gmail',
      title: 'Send the October invoice to Ada?',
      body: 'Ada asked for it this morning. I drafted a reply with the PDF attached.',
      priority: 85,
      score: 90,
      updated_at: now - 14 * MIN,
      data: { approval_id: APPROVAL_ID },
    }),
    card(now, {
      id: 'card_restaurant',
      kind: 'link',
      app_id: 'web',
      title: 'The place Ada recommended for Saturday',
      priority: 40,
      score: 60,
      updated_at: now - 2 * HOUR,
      actions: [
        {
          type: 'navigate',
          id: 'site',
          label: 'Open site',
          style: 'secondary',
          href: 'https://www.tabernadaruadasflores.example/',
        },
      ],
      data: {
        url: 'https://www.tabernadaruadasflores.example/',
        title: 'Taberna da Rua das Flores',
        description: 'Small, loud, wonderful. Petiscos and a blackboard menu that changes daily. No bookings for two.',
        site_name: 'tabernadaruadasflores.example',
        image_url: 'https://www.tabernadaruadasflores.example/hero.jpg',
        attachments: [
          { name: 'Ada’s email', url: 'https://mail.example.com/m/ada-saturday' },
          { name: 'menu-autumn.pdf', url: 'https://www.tabernadaruadasflores.example/menu.pdf' },
        ],
      },
    }),
    card(now, {
      id: 'card_sintra',
      kind: 'media',
      app_id: 'files',
      title: 'Photos from Sunday in Sintra',
      body: 'Four new photos landed in your camera roll. Want an album for Priya?',
      priority: 35,
      score: 55,
      updated_at: now - 5 * HOUR,
      data: {
        items: [
          { attachment_id: img.sintra[0], mime: 'image/png', alt: 'Pena Palace at dusk' },
          { attachment_id: img.sintra[1], mime: 'image/png', alt: 'The garden path' },
          { attachment_id: img.sintra[2], mime: 'image/png', alt: 'Moorish castle walls' },
          { attachment_id: img.sintra[3], mime: 'image/png', alt: 'Lunch in the village' },
        ],
      },
    }),
    card(now, {
      id: 'card_moodboard',
      kind: 'moodboard',
      app_id: 'notion',
      title: 'Studio refresh moodboard',
      body: 'Collected from the last three weeks of saves.',
      priority: 30,
      score: 50,
      updated_at: now - 26 * HOUR,
      data: { attachment_ids: img.mood, layout: 'collage' },
    }),
    card(now, {
      id: 'card_briefing',
      kind: 'text',
      title: 'Morning briefing',
      priority: 80,
      score: 92,
      updated_at: now - 2 * HOUR,
      data: {
        icon: 'newspaper',
        markdown:
          '**Three things today.** The design review is now at **3pm**. Rent is due Friday. Rain after 6pm, so take the umbrella.\n\n- Ada replied about Saturday\n- Two new photos from Priya',
      },
    }),
  ];
}

/** The approval behind the approval card (sent as `approval.created` by the fake backend). */
export function fixtureApproval(now: number): Approval {
  return {
    id: APPROVAL_ID,
    run_id: null,
    thread_id: -1,
    node_id: null,
    card_id: APPROVAL_CARD_ID,
    tool: 'gmail.work.send_email',
    args: {
      to: 'ada@studio.example',
      subject: 'October invoice',
      attachment: 'invoice-2026-10.pdf',
    },
    connection_id: null,
    reason: 'This sends an email from your work account.',
    reviewer_verdict: null,
    state: 'pending',
    created_at: now - 14 * MIN,
    decided_at: null,
  };
}
