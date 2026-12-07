import type { Node, Thread } from '@opentruffle/shared';

/**
 * Seed data for the fake backend: a Main thread with a few days of history (citations, a link
 * preview, a tool trace, plus enough older notes to need paging), a side chat with unread
 * replies and a hidden thread.
 */

export const PASSPHRASE = 'correct horse battery staple';
export const RECOVERY_CODES = Array.from({ length: 10 }, (_, i) => `RC${String(i + 1).padStart(2, '0')}-7K4M-Q2X9`);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface SeedState {
  threads: Map<number, Omit<Thread, 'unread_count'>>;
  nodes: Node[];
  nextNodeId: number;
}

export function baseNode(p: Partial<Node> & Pick<Node, 'id' | 'thread_id' | 'role' | 'kind' | 'created_at'>): Node {
  return {
    run_id: null,
    content: '',
    data: null,
    reply_to: null,
    status: 'ok',
    pending_user_response: false,
    covers_from: null,
    covers_to: null,
    tokens: null,
    source_app: null,
    source_uri: null,
    occurred_at: null,
    ...p,
  };
}

export function seed(now: number): SeedState {
  const nodes: Node[] = [];
  let id = 1;
  const add = (p: Omit<Parameters<typeof baseNode>[0], 'id'>) => {
    const n = baseNode({ ...p, id: id++ });
    nodes.push(n);
    return n;
  };

  // Older notes (a week ago) so Main needs more than one page.
  const weekAgo = now - 8 * DAY;
  for (let i = 0; i < 36; i++) {
    const t = weekAgo + i * 6 * 60_000;
    add({
      thread_id: 0,
      role: 'user',
      kind: 'message',
      content:
        i === 3
          ? 'Note to self: the gate code for the studio is 4471, ask for Marguerite.'
          : `Quick note ${i + 1}: groceries, call the plumber, water the fig.`,
      created_at: t,
    });
    add({
      thread_id: 0,
      run_id: `run_seed_${i}`,
      role: 'assistant',
      kind: 'message',
      content: i === 3 ? 'Saved. Gate code 4471, and Marguerite at the front desk.' : `Got it, noted (${i + 1}).`,
      created_at: t + 4000,
    });
  }

  // Three days ago: restaurant recall with sources and a link card.
  const d3 = now - 3 * DAY + 2 * HOUR;
  add({
    thread_id: 0,
    role: 'user',
    kind: 'message',
    content: 'Where did we eat with Priya in Lisbon?',
    created_at: d3,
  });
  const recall = add({
    thread_id: 0,
    run_id: 'run_seed_recall',
    role: 'assistant',
    kind: 'message',
    content:
      'You had dinner at **Taberna da Rua das Flores** on the 14th of September. Priya picked it, and you both ordered the *bacalhau à brás*.\n\nYou said you wanted to go back for the octopus.',
    data: {
      citations: [
        {
          owner_type: 'context_item',
          owner_id: 'ctx_gmail_1',
          app_id: 'gmail',
          title: 'Re: dinner tonight?',
          quote: 'Booked Taberna da Rua das Flores for 8:30, you will love the bacalhau.',
          occurred_at: d3 - 80 * DAY,
        },
        {
          owner_type: 'node',
          owner_id: '4',
          node_id: 7,
          thread_id: 0,
          title: 'Main',
          quote: 'Next time, the octopus.',
          occurred_at: weekAgo,
        },
      ],
      link_previews: [
        {
          url: 'https://example.org/taberna-da-rua-das-flores',
          title: 'Taberna da Rua das Flores',
          description: 'Small Lisbon tavern in Chiado with a chalkboard menu.',
          site_name: 'example.org',
        },
      ],
    },
    created_at: d3 + 6000,
  });

  // Yesterday: a tool trace above the answer.
  const d1 = now - DAY + 3 * HOUR;
  add({
    thread_id: 0,
    role: 'user',
    kind: 'message',
    content: 'What did Ada say about the launch date?',
    created_at: d1,
  });
  add({
    thread_id: 0,
    run_id: 'run_seed_slack',
    role: 'assistant',
    kind: 'thinking',
    content: 'Ada usually posts launch updates in #studio. Search Slack for her latest message about the launch.',
    created_at: d1 + 1000,
  });
  add({
    thread_id: 0,
    run_id: 'run_seed_slack',
    role: 'assistant',
    kind: 'tool_call',
    content: '',
    data: {
      tool_call_id: 'call_1',
      name: 'slack.studio.search_messages',
      args: { query: 'from:@ada launch', limit: 5 },
    },
    created_at: d1 + 2000,
  });
  add({
    thread_id: 0,
    run_id: 'run_seed_slack',
    role: 'tool',
    kind: 'tool_result',
    content: '',
    data: {
      tool_call_id: 'call_1',
      name: 'slack.studio.search_messages',
      result: [{ user: 'ada', text: 'Launch moves to the 12th, press embargo until 9am.' }],
      is_error: false,
      duration_ms: 412,
    },
    created_at: d1 + 3000,
  });
  add({
    thread_id: 0,
    run_id: 'run_seed_slack',
    role: 'assistant',
    kind: 'message',
    content: 'Ada moved the launch to **the 12th**. The press embargo lifts at 9am that day.',
    created_at: d1 + 5000,
  });

  // Side chat branched from the recall answer, with two unread replies.
  const side = now - 2 * HOUR;
  add({
    thread_id: 1,
    role: 'user',
    kind: 'message',
    content: 'Plan a weekend in Lisbon for October.',
    created_at: side,
  });
  add({
    thread_id: 1,
    run_id: 'run_seed_side',
    role: 'assistant',
    kind: 'message',
    content: 'Here is a first pass: Friday in Alfama, Saturday in Belém, Sunday lunch back at the taberna.',
    created_at: side + 5000,
  });
  add({
    thread_id: 1,
    run_id: 'run_seed_side2',
    role: 'assistant',
    kind: 'message',
    content: 'I also found two flights that land before noon on Friday.',
    created_at: side + 60_000,
  });

  // Hidden thread.
  add({
    thread_id: 2,
    role: 'user',
    kind: 'message',
    content: 'Why does the printer keep going offline?',
    created_at: now - 20 * DAY,
  });
  add({
    thread_id: 2,
    run_id: 'run_seed_hidden',
    role: 'assistant',
    kind: 'message',
    content: 'Its DHCP lease was expiring. Give it a reserved address in the router.',
    created_at: now - 20 * DAY + 4000,
  });

  // Proactive output in the Bulletin: never opened or marked read by the person (C3).
  add({
    thread_id: -1,
    run_id: 'run_seed_bulletin',
    role: 'assistant',
    kind: 'message',
    content: 'Morning digest: two new emails from Ada about the launch.',
    created_at: now - 2 * HOUR,
  });

  const last = (tid: number) => [...nodes].reverse().find((n) => n.thread_id === tid);
  const thread = (t: Partial<Thread> & Pick<Thread, 'id' | 'kind' | 'title'>): Omit<Thread, 'unread_count'> => ({
    parent_thread_id: null,
    parent_node_id: null,
    card_id: null,
    hidden: false,
    last_read_node_id: last(t.id)?.id ?? null,
    latest_node_id: last(t.id)?.id ?? null,
    slot_hint: null,
    running: false,
    created_at: now - 30 * DAY,
    updated_at: last(t.id)?.created_at ?? now - 30 * DAY,
    ...t,
  });

  const threads = new Map<number, Omit<Thread, 'unread_count'>>([
    [0, thread({ id: 0, kind: 'main', title: 'Main', slot_hint: 0 })],
    // As seeded by 0001_init.sql: the system threads are not `hidden`, but the person never sees them.
    [-1, thread({ id: -1, kind: 'bulletin', title: 'Bulletin', last_read_node_id: null })],
    [-2, thread({ id: -2, kind: 'system', title: 'System' })],
    [
      1,
      thread({
        id: 1,
        kind: 'side',
        title: 'Lisbon weekend',
        parent_thread_id: 0,
        parent_node_id: recall.id,
        last_read_node_id: (last(1)?.id ?? 2) - 2,
      }),
    ],
    [2, thread({ id: 2, kind: 'side', title: 'Printer setup', hidden: true })],
  ]);

  return { threads, nodes, nextNodeId: id };
}
