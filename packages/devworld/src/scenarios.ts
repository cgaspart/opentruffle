import { EVENING_EXCHANGES } from './generate.js';
import { MEDIA } from './media.js';
import { PEOPLE, PERSONA, PLACES, type PROJECTS, SCRIPT } from './persona.js';

/**
 * mock-llm scenarios for the devworld (§7.2 scenario format; the built-in Pergola recall, card
 * creation, triage, reflector and Dream scenarios already cover the rest). They give the persona's
 * demo exchanges scripted answers, its images their captions, and the Map's clusters project
 * labels instead of the generic built-in "Related Notes".
 *
 * Plain data so this package needs no runtime dependency on mock-llm: the shape is mock-llm's
 * `ScenarioInput`.
 */
export interface DevworldScenario {
  name: string;
  description?: string;
  priority?: number;
  match: {
    system_contains?: string | string[];
    last_user_regex?: string;
    has_tool_result?: boolean;
    tool_names_include?: string | string[];
    last_tool_name?: string;
    tool_result_regex?: string;
    response_format?: 'text' | 'json_object' | 'json_schema';
  };
  /** Streaming pace (tokens per second) for this scenario; the server default otherwise. */
  tokens_per_second?: number;
  steps: ({ think: string } | { text: string } | { tool_call: { name: string; args?: unknown } } | { json: unknown })[];
}

/**
 * A scenario regex for a user message that is exactly `text` (case-insensitive, as mock-llm
 * compiles `last_user_regex`). The agent appends the recall block after the user's words (§4.4),
 * so the message may continue on the next line.
 */
export function literalRegex(text: string): string {
  return `^\\s*${literal(text)}\\s*(?:$|\\n)`;
}

/** `text` with every regex metacharacter escaped. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Cluster labels by the words in the representative titles (§4.11 Labels: at most four words).
 * The most specific come first: a scenario's priority decides between several that match.
 */
const TOP_LABELS: { label: string; words: string }[] = [
  { label: 'Food and Friends', words: 'Pergola|cacio|restaurant|dinner' },
  { label: 'Coffee Runs', words: 'Tucán|coffee|receipt' },
  { label: 'Atlas Status Updates', words: 'Atlas status' },
  { label: 'Atlas Design Reviews', words: 'design review' },
  { label: 'Atlas Team Chat', words: '#atlas' },
  { label: 'Atlas Redesign', words: 'Atlas|onboarding|usability|Figma|prototype' },
  { label: 'Kitchen Renovation', words: 'kitchen|tile|countertop|cabinet|backsplash|Bellini|showroom' },
  { label: 'Lisbon Trip', words: 'Lisbon|Alfama|Sintra|TAP|flight|itinerary' },
  { label: 'Brooklyn Half Training', words: 'training plan|long run|Brooklyn Half|tempo|Prospect Park|pace' },
  { label: 'Work With Priya', words: '1:1|Priya' },
  { label: 'Appointments', words: 'dentist|appointment|cleaning' },
];

/**
 * The top-level label for an island none of TOP_LABELS' words name. The mock embeddings sometimes
 * split off a small island of notes about the persona ("Maya is a product designer at …"); without
 * this the built-in "Related Notes" answers.
 */
const OTHER_TOP_LABEL = 'Notes and Memories';

const SUB_LABELS: { label: string; words: string }[] = [
  { label: 'Team Chat', words: 'Slack|#atlas' },
  { label: 'Calendar', words: 'Calendar event|review|1:1|Long run with|install|visit' },
  { label: 'Receipts', words: 'receipt' },
  { label: 'Email Threads', words: 'Re:|status|confirmation|plan' },
  { label: 'Notes and Memories', words: PERSONA.first_name },
];

/**
 * The morning briefing (proactive `briefing.ts`, prompt `prompts/briefing.md`) for each kind of
 * day the world has. The only events that can fall on "today" are the weekly ones (generate.ts);
 * the storylines' one-off events are always days away. The prompt lists today's calendar under
 * "# Today's calendar", so each scenario matches the event it talks about, and a day without
 * events gets its own. `title` is the event's title exactly as generate.ts writes it.
 */
export const BRIEFING_DAYS: readonly { title: string | null; greeting: string; today: string | null }[] = [
  {
    title: '1:1 with Priya',
    greeting: 'One meeting this morning, then a clear afternoon for Atlas.',
    today: `- **10:00 AM** 1:1 with Priya at ${PLACES.studio.name}. Bring the Atlas onboarding progress and anything that is blocking you.`,
  },
  {
    title: 'Atlas design review',
    greeting: 'A quiet morning, then the Atlas design review at 3.',
    today: `- **3:00 PM** Atlas design review in the big room at ${PLACES.studio.name}. Walk through the latest prototype in Figma and bring your open questions.`,
  },
  {
    title: 'Long run with the running club',
    greeting: 'A long run to start the day, then nothing on the calendar.',
    today: `- **8:00 AM** Long run with the running club at ${PLACES.prospect.name}. Easy pace, it is a Brooklyn Half training day.`,
  },
  {
    title: null,
    greeting: 'Nothing on the calendar today, so there is room for the open loops below.',
    today: null,
  },
];

/** What is still open in every briefing: the seeded storylines, none of them tied to today. */
const BRIEFING_OPEN_LOOPS = [
  `- **Dinner with Sam** at ${PLACES.pergola.name} on Friday at 7:00 PM. Sam says the cacio e pepe is the thing to order.`,
  `- **Countertop install**: ${PEOPLE.marco.name.split(' ')[0]} moved it to next week. Someone needs to be home to let the crew in.`,
  `- **Dentist**: ${PEOPLE.hana.name}'s office asked you to confirm your cleaning (reply C).`,
];

/** The scripted briefing for one kind of day (the format prompts/briefing.md asks for). */
export function briefingText(day: (typeof BRIEFING_DAYS)[number]): string {
  return [
    day.greeting,
    ...(day.today ? ['', '**Today**', day.today] : []),
    '',
    '**Open loops**',
    ...BRIEFING_OPEN_LOOPS,
  ].join('\n');
}

export function devworldScenarios(): DevworldScenario[] {
  const out: DevworldScenario[] = [];

  // ---- Home: the morning briefing ---------------------------------------------------------------
  // Above the built-in scenarios: the prompt carries the user's profile and recent items, which
  // mention restaurants and recommendations that loose built-in matches would otherwise answer.
  BRIEFING_DAYS.forEach((day, i) => {
    out.push({
      name: day.title ? `devworld-briefing-${i + 1}` : 'devworld-briefing-free-day',
      description: day.title
        ? `The morning briefing on a day with “${day.title}”.`
        : 'The morning briefing on a day without events.',
      priority: 50,
      match: {
        last_user_regex: day.title
          ? `morning briefing for[\\s\\S]*# Today's calendar\\s+(?:- [^\\n]*\\n)*?- [^\\n]*${literal(day.title)}`
          : `morning briefing for[\\s\\S]*# Today's calendar\\s+\\(no events found\\)`,
        has_tool_result: false,
      },
      steps: [{ text: briefingText(day) }],
    });
  });
  out.push({
    name: 'devworld-briefing',
    description: 'Any other morning briefing: the open loops, without making up the day.',
    priority: 45,
    match: { last_user_regex: 'morning briefing for', has_tool_result: false },
    steps: [
      {
        text: ['Here is what is still open today.', '', '**Open loops**', ...BRIEFING_OPEN_LOOPS].join('\n'),
      },
    ],
  });

  // ---- Home: ask about the coffee card ----------------------------------------------------------
  out.push({
    name: 'devworld-card-ask',
    description: 'A question about the coffee card, asked from its focus view.',
    priority: 40,
    match: { last_user_regex: literalRegex(SCRIPT.cardAsk) },
    steps: [{ think: 'The user is asking about the Tucán order on the coffee card.' }, { text: SCRIPT.cardAnswer }],
  });

  // ---- Map: the ask bar's answer, streamed at a readable pace -----------------------------------
  out.push({
    name: 'devworld-map-ask',
    description: 'The Map ask bar: answer from the highlighted items.',
    priority: 40,
    match: { last_user_regex: literalRegex(SCRIPT.mapAsk) },
    tokens_per_second: 120,
    steps: [{ think: 'The Map highlighted Sam’s email about The Pergola.' }, { text: SCRIPT.mapAnswer }],
  });

  // ---- Convo: an approval behind the permission gate -------------------------------------------
  out.push(
    {
      name: 'devworld-approval-ask',
      description: 'Uninstalling an app always needs the user’s approval (§4.3).',
      priority: 40,
      match: { last_user_regex: literalRegex(SCRIPT.approvalAsk), has_tool_result: false },
      steps: [
        { think: 'Uninstalling an app needs the user to approve it first.' },
        { text: 'I will ask before removing it.' },
        { tool_call: { name: SCRIPT.approvalTool, args: { app_id: SCRIPT.approvalAppId } } },
      ],
    },
    {
      name: 'devworld-approval-after',
      description: 'The answer once the approval was decided (approved or rejected).',
      priority: 40,
      match: { last_user_regex: literalRegex(SCRIPT.approvalAsk), last_tool_name: SCRIPT.approvalTool },
      steps: [{ text: SCRIPT.approvalFollowUp }],
    },
  );

  // ---- Onboarding: the first hello in Main -----------------------------------------------------
  out.push({
    name: 'devworld-hello',
    description: 'The seeded onboarding prompt ("Hi <assistant>, I’m <name>. …").',
    priority: 30,
    match: { last_user_regex: `^Hi ${PERSONA.assistant_name}\\b`, has_tool_result: false },
    steps: [
      {
        text: `Hi ${PERSONA.first_name}! I am ${PERSONA.assistant_name}. I already see a few things worth knowing: the Atlas redesign, the kitchen renovation and a trip to Lisbon. What would you like help with first?`,
      },
    ],
  });

  // ---- The evening chats in Main (what the past dreams learn from) -------------------------------
  EVENING_EXCHANGES.forEach((ex, i) => {
    out.push({
      name: `devworld-evening-${i + 1}`,
      description: 'A scripted exchange from a seeded evening in Main.',
      priority: 40,
      match: { last_user_regex: literalRegex(ex.text), has_tool_result: false },
      steps: [{ text: ex.answer }],
    });
  });

  // ---- Image captions (memory's caption job names the file in its request) ----------------------
  for (const m of MEDIA) {
    if (!m.caption) continue;
    out.push({
      name: `devworld-caption-${m.key}`,
      description: `The caption of ${m.filename}.`,
      priority: 40,
      match: {
        system_contains: 'You caption images',
        last_user_regex: `File name: ${literal(m.filename)}`,
      },
      steps: [{ text: m.caption }],
    });
  }

  // ---- Map cluster labels -----------------------------------------------------------------------
  // A cluster is named for its most central item first (the labeller lists titles closest to the
  // centroid first), then for any of its titles, most specific label first.
  TOP_LABELS.forEach((l, i) => {
    out.push({
      name: `devworld-map-label-lead-${i + 1}`,
      description: `Top-level cluster label from the lead title: ${l.label}.`,
      priority: 60 - i,
      match: {
        system_contains: ['cluster', 'label'],
        response_format: 'json_schema',
        last_user_regex: `^Top-level cluster\\.\\s+Representative titles:\\s*\\n- [^\\n]*(?:${l.words})`,
      },
      steps: [{ json: { label: l.label } }],
    });
  });
  TOP_LABELS.forEach((l, i) => {
    out.push({
      name: `devworld-map-label-${i + 1}`,
      description: `Top-level cluster label: ${l.label}.`,
      priority: 30 - i,
      match: {
        system_contains: ['cluster', 'label'],
        response_format: 'json_schema',
        last_user_regex: `Top-level cluster[\\s\\S]*(?:${l.words})`,
      },
      steps: [{ json: { label: l.label } }],
    });
  });
  out.push({
    name: 'devworld-map-label-other',
    description: `Top-level cluster label when no other one matches: ${OTHER_TOP_LABEL}.`,
    priority: 1,
    match: {
      system_contains: ['cluster', 'label'],
      response_format: 'json_schema',
      last_user_regex: '^Top-level cluster\\.',
    },
    steps: [{ json: { label: OTHER_TOP_LABEL } }],
  });
  SUB_LABELS.forEach((l, i) => {
    out.push({
      name: `devworld-map-sublabel-${i + 1}`,
      description: `Sub-cluster label: ${l.label}.`,
      priority: 20 - i,
      match: {
        system_contains: ['cluster', 'label'],
        response_format: 'json_schema',
        last_user_regex: `Parent cluster[\\s\\S]*(?:${l.words})`,
      },
      steps: [{ json: { label: l.label } }],
    });
  });

  return out;
}

/** Every top-level label the Map can show for the devworld (for assertions). */
export const MAP_LABELS: readonly string[] = [...TOP_LABELS.map((l) => l.label), OTHER_TOP_LABEL];

/** Sanity: every project has a top-level label. */
export const LABEL_FOR_PROJECT: Record<keyof typeof PROJECTS, string> = {
  atlas: 'Atlas Redesign',
  kitchen: 'Kitchen Renovation',
  lisbon: 'Lisbon Trip',
  marathon: 'Brooklyn Half Training',
};

/** Every top-level label a project's clusters can get (Atlas is big enough to split by kind). */
export const PROJECT_LABELS: Record<keyof typeof PROJECTS, readonly string[]> = {
  atlas: MAP_LABELS.filter((l) => l.startsWith('Atlas ')),
  kitchen: [LABEL_FOR_PROJECT.kitchen],
  lisbon: [LABEL_FOR_PROJECT.lisbon],
  marathon: [LABEL_FOR_PROJECT.marathon],
};
