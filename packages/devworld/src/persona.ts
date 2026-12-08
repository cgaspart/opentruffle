/**
 * The devworld cast (§7.3): a fictional persona, the people around her, the places she goes and
 * the projects that give the Map its clusters. Everyone here is made up; addresses use the
 * reserved example domains.
 */

export interface Persona {
  name: string;
  first_name: string;
  email: string;
  timezone: string;
  city: string;
  neighbourhood: string;
  job: string;
  company: string;
  assistant_name: string;
}

export const PERSONA: Persona = {
  name: 'Maya Lindqvist',
  first_name: 'Maya',
  email: 'maya@lindqvist.example.com',
  timezone: 'America/New_York',
  city: 'Brooklyn',
  neighbourhood: 'Williamsburg',
  job: 'product designer',
  company: 'Fieldnote',
  assistant_name: 'Juniper',
};

export type Relation = 'friend' | 'manager' | 'colleague' | 'family' | 'contractor' | 'coach' | 'service';

export interface Person {
  id: string;
  name: string;
  email: string;
  relation: Relation;
  /** Slack display name for colleagues. */
  slack?: string;
}

export const PEOPLE = {
  sam: { id: 'sam', name: 'Sam Okafor', email: 'sam.okafor@example.org', relation: 'friend' },
  priya: {
    id: 'priya',
    name: 'Priya Raman',
    email: 'priya@fieldnote.example.com',
    relation: 'manager',
    slack: 'priya',
  },
  leo: { id: 'leo', name: 'Leo Martins', email: 'leo@fieldnote.example.com', relation: 'colleague', slack: 'leo.m' },
  june: {
    id: 'june',
    name: 'June Park',
    email: 'june@fieldnote.example.com',
    relation: 'colleague',
    slack: 'junepark',
  },
  ines: { id: 'ines', name: 'Ines Lindqvist', email: 'ines.lindqvist@example.net', relation: 'family' },
  marco: { id: 'marco', name: 'Marco Bellini', email: 'marco@bellini-builds.example.com', relation: 'contractor' },
  dana: { id: 'dana', name: 'Dana Whitfield', email: 'coach.dana@example.org', relation: 'coach' },
  hana: { id: 'hana', name: 'Dr. Hana Kim', email: 'frontdesk@kimdental.example.com', relation: 'service' },
} as const satisfies Record<string, Person>;

export type PersonKey = keyof typeof PEOPLE;

export interface Place {
  name: string;
  address: string;
  kind: 'restaurant' | 'cafe' | 'park' | 'office' | 'clinic' | 'store';
}

export const PLACES = {
  donna: { name: 'The Donna', address: '27 Wythe Lane, Williamsburg', kind: 'restaurant' },
  devocion: { name: 'Devoción', address: '69 Grand Row, Williamsburg', kind: 'cafe' },
  prospect: { name: 'Prospect Park', address: 'Grand Army Plaza entrance', kind: 'park' },
  studio: { name: 'Fieldnote studio', address: '400 Kent Yard, 5th floor', kind: 'office' },
  dentist: { name: 'Kim Dental', address: '212 Bedford Row', kind: 'clinic' },
  tiles: { name: 'Clay & Kiln tile showroom', address: '18 Meserole Lane, Greenpoint', kind: 'store' },
} as const satisfies Record<string, Place>;

export interface Project {
  id: string;
  name: string;
  /** Words that recur in its emails, chats and events (they make the Map clusters coherent). */
  keywords: readonly string[];
}

export const PROJECTS = {
  atlas: {
    id: 'atlas',
    name: 'Atlas redesign',
    keywords: ['Atlas', 'onboarding flow', 'design review', 'prototype', 'Figma', 'usability test'],
  },
  kitchen: {
    id: 'kitchen',
    name: 'Kitchen renovation',
    keywords: ['kitchen', 'tiles', 'cabinets', 'contractor', 'countertop', 'backsplash'],
  },
  lisbon: {
    id: 'lisbon',
    name: 'Lisbon trip',
    keywords: ['Lisbon', 'flight', 'Alfama', 'hotel', 'itinerary', 'Sintra'],
  },
  marathon: {
    id: 'marathon',
    name: 'Brooklyn Half training',
    keywords: ['run', 'tempo', 'long run', 'miles', 'Brooklyn Half', 'training plan'],
  },
} as const satisfies Record<string, Project>;

export type ProjectKey = keyof typeof PROJECTS;

/**
 * The demo script: phrases the end-to-end journeys type and the answers the devworld mock-llm
 * scenarios give back (§7.3 "restaurant recall, coffee order card, watchlist table, project
 * clusters"). Tests import these instead of repeating literals.
 */
export const SCRIPT = {
  /** Home: the coffee card and the question asked about it. */
  coffeeCard: { dedupeKey: 'coffee-order', title: 'Your usual coffee order' },
  /** The coffee card's one-tap action (H3): a payment, so it waits for an approval. */
  coffeeOrder: {
    actionId: 'order',
    label: 'Order it',
    tool: 'devocion_order',
    item: 'oat flat white',
    pickupAt: '8:30',
    priceUsd: 6.5,
    resultPrefix: 'Ordered:',
  },
  cardAsk: 'When do they open tomorrow?',
  cardAnswer:
    'Devoción opens at 7:00 am tomorrow. Your oat flat white is usually ready about five minutes after you order.',
  /** Convo: the restaurant recall (built-in donna-recall scenarios). */
  recallAsk: 'What was the restaurant Sam recommended?',
  recallAnswerIncludes: 'The Donna',
  /** Map: the ask bar query and what the answer cites. */
  mapAsk: 'Which restaurant did Sam recommend?',
  mapHighlightTitle: 'You have to try The Donna',
  mapAnswer:
    'Sam recommended **The Donna**, the Italian place in Williamsburg, in the email “You have to try The Donna”. Order the cacio e pepe.',
  /**
   * Approval flow: an always-approve tool (app_uninstall) behind the permission gate, on the
   * "Old Weather" app the seeder installs (devworldApps).
   */
  approvalAsk: 'Please uninstall the old weather app',
  approvalTool: 'app_uninstall',
  approvalAppId: 'dev.devworld.old-weather',
  /** The answer after the approval was decided (the same script for approve and reject). */
  approvalFollowUp: 'Okay, I handled the old weather app the way you decided.',
  /** Settings → Memory: a memory the journey edits. */
  memoryToEdit: 'Maya takes her coffee as an oat flat white from Devoción.',
  memoryEdited: 'Maya takes her coffee as an oat cortado from Devoción.',
  /** A Watchlist table card. */
  watchlistCard: { dedupeKey: 'watchlist', title: 'Watchlist', symbols: ['AMD', 'NVDA', 'FGMA', 'VTI'] },
  /** A moodboard of the kitchen tile samples (images the box stores as attachments). */
  moodboardCard: { dedupeKey: 'kitchen-moodboard', title: 'Kitchen backsplash moodboard' },
} as const;
