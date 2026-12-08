import { describe, expect, it } from 'vitest';
import {
  type ClusterNode,
  collectItems,
  DEFAULT_TUNING,
  disambiguateLabels,
  geometry,
  layoutExtent,
  type NearestRow,
  previewText,
  selectHighlights,
  sourceLine,
  uniqueSiblingLabels,
} from '../src/index.js';
import { addChunk, addMemory, harness } from './helpers.js';

/** Visual QA regressions in the map's backend: geometry, labels, titles and ask highlights. */

const node = (members: number[]): ClusterNode => ({
  key: 'k',
  depth: 0,
  members: Int32Array.from(members),
  centroid: new Float32Array(4),
  children: [],
});

describe('cluster geometry', () => {
  it('centres a cluster split across two places on its larger place, not in the gap', () => {
    // Seven members in a tight island near (4.6, -6.8), one far away at (-21, 0). The layout
    // spans the two, plus a few other points elsewhere.
    const pts: [number, number][] = [
      [4.6, -6.8],
      [4.7, -6.9],
      [4.5, -6.7],
      [4.8, -6.6],
      [4.4, -7.0],
      [4.6, -6.5],
      [4.7, -7.1],
      [-21.1, -0.1],
      // Not in the cluster: the rest of the map.
      [0, 14.6],
      [-1, 2],
    ];
    const coords = Float64Array.from(pts.flat());
    const g = geometry(node([0, 1, 2, 3, 4, 5, 6, 7]), coords, layoutExtent(coords));
    expect(g.x).toBeCloseTo(4.61, 1);
    expect(g.y).toBeCloseTo(-6.8, 1);
    // The radius covers the island, not the 26-unit gap to the outlier.
    expect(g.radius).toBeLessThan(1);
  });

  it('puts a two-place cluster with equal halves on one of its places', () => {
    const coords = Float64Array.from([-21, 0, -21.2, 0.1, 4.4, -6.85, 4.3, -6.8, 0, 14]);
    const g = geometry(node([0, 1, 2, 3]), coords, layoutExtent(coords));
    const onA = Math.hypot(g.x + 21.1, g.y - 0.05) < 1;
    const onB = Math.hypot(g.x - 4.35, g.y + 6.83) < 1;
    expect(onA || onB).toBe(true);
    expect(g.radius).toBeLessThan(1);
  });

  it('keeps the mean and percentile radius for a cluster in one place', () => {
    const pts: number[] = [];
    for (let i = 0; i < 40; i++) pts.push(Math.cos(i) * (1 + (i % 5) * 0.4), Math.sin(i) * (1 + (i % 5) * 0.4));
    const coords = Float64Array.from([...pts, 30, 30, -30, -30]);
    const members = Array.from({ length: 40 }, (_, i) => i);
    const g = geometry(node(members), coords, layoutExtent(coords));
    let sx = 0;
    let sy = 0;
    for (const i of members) {
      sx += coords[2 * i]!;
      sy += coords[2 * i + 1]!;
    }
    expect(g.x).toBeCloseTo(sx / 40, 6);
    expect(g.y).toBeCloseTo(sy / 40, 6);
    expect(g.radius).toBeGreaterThan(1.5);
    expect(g.radius).toBeLessThan(3);
  });

  it('handles empty and single-member clusters', () => {
    expect(geometry(node([]), new Float64Array(0))).toEqual({ x: 0, y: 0, radius: 1 });
    expect(geometry(node([0]), Float64Array.from([3, 4]))).toEqual({ x: 3, y: 4, radius: 0.05 });
  });
});

describe('sibling labels', () => {
  it('keeps the largest namesake and qualifies the others by what sets their titles apart', () => {
    const out = disambiguateLabels([
      { id: 'a', label: 'Atlas Team Chat', size: 28, titles: ['Priya Raman: standup notes', 'Leo: standup moved'] },
      {
        id: 'b',
        label: 'Atlas Team Chat',
        size: 7,
        titles: ['Maya: onboarding flow review', 'Leo: onboarding copy', 'Priya: onboarding screens'],
      },
      { id: 'c', label: 'Lisbon Trip', size: 8, titles: ['Flights to Lisbon'] },
    ]);
    expect(out.has('a')).toBe(false);
    expect(out.get('b')).toBe('Atlas Team Chat · Onboarding');
    expect(out.has('c')).toBe(false);
  });

  it('numbers namesakes when no word sets them apart, and never collides with a sibling', () => {
    const out = disambiguateLabels([
      { id: 'a', label: 'Appointments', size: 1, titles: ['Dentist cleaning'] },
      { id: 'b', label: 'appointments', size: 1, titles: ['Dentist cleaning'] },
      { id: 'c', label: 'Appointments (2)', size: 3, titles: ['Something else'] },
    ]);
    expect(out.get('b')).toBe('appointments (3)');
    const labels = ['Appointments', out.get('b'), 'Appointments (2)'].map((l) => l!.toLowerCase());
    expect(new Set(labels).size).toBe(3);
  });

  it('renames only siblings (same parent), in place', () => {
    const c = (id: string, parent: string | null, label: string, size: number) => ({
      id,
      parent_id: parent,
      depth: parent ? 1 : 0,
      label,
      label_source: 'llm' as const,
      size,
      x: 0,
      y: 0,
      radius: 1,
      centroid: new Float32Array(4),
      path: id,
      created_epoch: 1,
    });
    const clusters = [
      c('r1', null, 'Calendar', 9),
      c('r2', null, 'Kitchen', 5),
      c('k1', 'r2', 'Calendar', 3),
      c('r3', null, 'Calendar', 4),
    ];
    const titles: Record<string, string[]> = { r1: ['1:1 with Priya'], r3: ['Dentist visit'], k1: ['Tile install'] };
    const renamed = uniqueSiblingLabels(clusters, (id) => titles[id] ?? []);
    expect([...renamed.keys()]).toEqual(['r3']);
    expect(clusters.map((x) => x.label)).toEqual(['Calendar', 'Kitchen', 'Calendar', 'Calendar · Dentist']);
  });
});

describe('item titles and previews', () => {
  it('drops the Slack connector framing from titles', () => {
    expect(sourceLine('[Slack · Fieldnote · #atlas] Priya Raman: Reminder: Atlas design review at 3')).toBe(
      'Priya Raman: Reminder: Atlas design review at 3',
    );
    expect(
      sourceLine(
        '[Slack · Fieldnote · #atlas] Maya Lindqvist (reply in thread "Reminder: (Atlas) design review" by Priya Raman): Sounds good',
      ),
    ).toBe('Maya Lindqvist: Sounds good');
  });

  it('drops calendar headings (devworld and CalDAV) from titles', () => {
    expect(sourceLine('Calendar event: 1:1 with Priya')).toBe('1:1 with Priya');
    expect(sourceLine('Upcoming calendar event (Work): "Dentist"')).toBe('Dentist');
    expect(sourceLine('Calendar event cancelled (iCloud): "Yoga"')).toBe('Yoga');
    expect(sourceLine('Plain first line')).toBe('Plain first line');
  });

  it('does not repeat the title as the preview, and leaks no mail headers', () => {
    expect(previewText('Calendar event: 1:1 with Priya\nWhen: Tue 10:00\nWhere: Room 2', '1:1 with Priya')).toBe(
      'When: Tue 10:00\nWhere: Room 2',
    );
    expect(
      previewText(
        'From: Sam <sam@example.com>\nSubject: The Donna\nMessage-ID: <x@y>\nIn-Reply-To: <a@b>\nReferences: <a@b>\n\nYou have to try The Donna',
        'The Donna',
      ),
    ).toBe('You have to try The Donna');
  });

  it('collects Slack, calendar and memory items with distinct titles and previews', () => {
    const h = harness();
    const now = h.clock.now();
    const add = (id: string, app: string, content: string, uri: string) => {
      h.db
        .prepare(
          `INSERT INTO context_items(id, app_id, connection_id, external_id, content, uris, occurred_at, ingested_at, triage)
           VALUES (?, ?, 'c1', ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(id, app, id, content, JSON.stringify([uri]), now, now);
      addChunk(h.db, 'context_item', id, content);
    };
    add(
      's1',
      'slack',
      '[Slack · Fieldnote · #atlas] Priya Raman: Reminder: Atlas design review tomorrow',
      'https://fieldnote.slack.com/archives/C1/p1?thread_ts=1.0',
    );
    add(
      's2',
      'slack',
      '[Slack · Fieldnote · #atlas] Maya Lindqvist (reply in thread "Reminder: Atlas design review tomorrow" by Priya Raman): I will bring the prototype',
      'https://fieldnote.slack.com/archives/C1/p2?thread_ts=1.0',
    );
    add(
      'e1',
      'gcal',
      'Calendar event: 1:1 with Priya\nWhen: Tue, Dec 1, 10:00 AM\nAttendees: Priya Raman',
      'webcal://calendar.example.com/events/e1.ics',
    );
    addMemory(h, 'm1', 'Maya prefers vegetarian dishes.', now);
    const items = collectItems(h.db);
    const thread = items.find((i) => i.item_type === 'context_thread')!;
    expect(thread.title).toBe('Priya Raman: Reminder: Atlas design review tomorrow');
    expect(thread.preview).toBe('Maya Lindqvist: I will bring the prototype');
    // The labeller still reads where the item comes from.
    expect(thread.labelTitle).toBe('[Slack · Fieldnote · #atlas] Priya Raman: Reminder: Atlas design review tomorrow');
    const event = items.find((i) => i.item_type === 'calendar_event')!;
    expect(event.title).toBe('1:1 with Priya');
    expect(event.labelTitle).toBe('Calendar event: 1:1 with Priya');
    expect(event.preview).toBe('When: Tue, Dec 1, 10:00 AM Attendees: Priya Raman');
    const memory = items.find((i) => i.item_type === 'memory')!;
    expect(memory.title).toBe('Maya prefers vegetarian dishes.');
    expect(memory.preview).toBeNull();
    expect(memory.labelTitle).toBeUndefined();
  });
});

describe('ask highlights', () => {
  const rows = (sims: number[]): NearestRow[] => sims.map((sim, i) => ({ id: `r${i}`, sim, path: null }));

  it('keeps the real sources when one item merely repeats the question', () => {
    // A past conversation that asked the same thing scores ~1; the email and memory behind the
    // answer score well, but far below it.
    const out = selectHighlights(rows([0.99, 0.66, 0.62, 0.6, 0.3, 0.2]), DEFAULT_TUNING);
    expect(out.map((r) => r.id)).toEqual(['r0', 'r1', 'r2', 'r3']);
  });

  it('does not drag weak matches in with a single clear one', () => {
    const out = selectHighlights(rows([0.9, 0.3, 0.2, 0.1]), DEFAULT_TUNING);
    expect(out.map((r) => r.id)).toEqual(['r0']);
  });

  it('keeps the usual relative cut among close matches', () => {
    const out = selectHighlights(rows([0.8, 0.78, 0.76, 0.7, 0.5]), DEFAULT_TUNING);
    expect(out.map((r) => r.id)).toEqual(['r0', 'r1', 'r2', 'r3']);
  });
});
