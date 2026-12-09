import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockLlm, Scenario, type ScenarioInput } from '@opentruffle/mock-llm';
import { describe, expect, it } from 'vitest';
import {
  BRIEFING_DAYS,
  briefingText,
  devworldScenarios,
  EVENING_EXCHANGES,
  generateDevworld,
  literalRegex,
  localDate,
  MAP_LABELS,
  MEDIA,
  PERSONA,
  SCRIPT,
} from '../src/index.ts';

/** The agent's user turn: the words, then the recall block it appends (§4.4). */
const withRecall = (text: string) =>
  `${text}\n\n<recall>\n- (preference) Maya takes her coffee as an oat flat white.\n</recall>`;

async function answer(
  mock: ReturnType<typeof createMockLlm>,
  body: Record<string, unknown>,
): Promise<{ scenario: string | undefined; content: string }> {
  const res = await mock.fetch(
    new Request('http://mock/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'core', stream: false, ...body }),
    }),
  );
  expect(res.status).toBe(200);
  const json = (await res.json()) as { choices: { message: { content: string | null } }[] };
  return { scenario: mock.requests.at(-1)?.scenario, content: json.choices[0]?.message.content ?? '' };
}

const user = (text: string) => ({
  messages: [
    { role: 'system', content: `You are ${PERSONA.assistant_name}.` },
    { role: 'user', content: withRecall(text) },
  ],
});

describe('literalRegex', () => {
  it('matches exactly the text, alone or followed by the recall block', () => {
    const re = new RegExp(literalRegex('What (else) costs $5?'), 'i');
    expect(re.test('What (else) costs $5?')).toBe(true);
    expect(re.test('  what (else) costs $5?  ')).toBe(true);
    expect(re.test(withRecall('What (else) costs $5?'))).toBe(true);
    expect(re.test('What (else) costs $5? And more')).toBe(false);
    expect(re.test('So, what (else) costs $5?')).toBe(false);
  });
});

describe('devworldScenarios', () => {
  const scenarios = devworldScenarios();
  const mock = createMockLlm({ scenarios: scenarios as ScenarioInput[] });

  it('are valid mock-llm scenarios with unique names', () => {
    for (const s of scenarios) expect(() => Scenario.parse(s)).not.toThrow();
    expect(new Set(scenarios.map((s) => s.name)).size).toBe(scenarios.length);
  });

  it('answer every scripted line of the journeys and the seeded evenings', async () => {
    expect(await answer(mock, user(SCRIPT.cardAsk))).toEqual({
      scenario: 'devworld-card-ask',
      content: SCRIPT.cardAnswer,
    });
    expect(await answer(mock, user(SCRIPT.mapAsk))).toEqual({
      scenario: 'devworld-map-ask',
      content: SCRIPT.mapAnswer,
    });
    const hello = await answer(
      mock,
      user(`Hi ${PERSONA.assistant_name}, I'm ${PERSONA.first_name}. We just finished setting you up.`),
    );
    expect(hello.scenario).toBe('devworld-hello');
    expect(hello.content).toContain(`Hi ${PERSONA.first_name}! I am ${PERSONA.assistant_name}.`);
    for (const [i, ex] of EVENING_EXCHANGES.entries()) {
      expect(await answer(mock, user(ex.text))).toEqual({ scenario: `devworld-evening-${i + 1}`, content: ex.answer });
    }
  });

  it('asks for approval, then answers once the tool result is in', async () => {
    const tools = [{ type: 'function', function: { name: SCRIPT.approvalTool, parameters: { type: 'object' } } }];
    const res = await mock.fetch(
      new Request('http://mock/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'core', stream: false, tools, ...user(SCRIPT.approvalAsk) }),
      }),
    );
    const first = (await res.json()) as {
      choices: { message: { tool_calls?: { function: { name: string; arguments: string } }[] } }[];
    };
    const call = first.choices[0]!.message.tool_calls?.[0];
    expect(call?.function.name).toBe(SCRIPT.approvalTool);
    expect(JSON.parse(call!.function.arguments)).toEqual({ app_id: SCRIPT.approvalAppId });

    const after = await answer(mock, {
      tools,
      messages: [
        ...user(SCRIPT.approvalAsk).messages,
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: SCRIPT.approvalTool, arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'The user rejected this action.' },
      ],
    });
    expect(after).toEqual({ scenario: 'devworld-approval-after', content: SCRIPT.approvalFollowUp });
  });

  it('labels the Map clusters by what their titles are about', async () => {
    const label = async (prompt: string) => {
      const out = await answer(mock, {
        messages: [
          { role: 'system', content: 'Name the cluster with a short label of two to four words.' },
          { role: 'user', content: prompt },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'cluster_label', schema: { type: 'object' } } },
      });
      return (JSON.parse(out.content) as { label: string }).label;
    };
    const top = (titles: string[]) =>
      label(['Top-level cluster.', '', 'Representative titles:', ...titles.map((t) => `- ${t}`)].join('\n'));
    expect(await top([SCRIPT.mapHighlightTitle, 'Re: You have to try The Pergola'])).toBe('Food and Friends');
    expect(await top(['Lisbon itinerary from Inês', 'TAP flight confirmation'])).toBe('Lisbon Trip');
    expect(MAP_LABELS).toContain(await top(['Kitchen countertop install', 'Zellige tile samples']));
    // The most central title names the cluster, before any more specific label further down.
    expect(await top(['lisbon-trip-itinerary.md', 'Dinner with Sam at The Pergola'])).toBe('Lisbon Trip');
    expect(await top(['Countertop install', 'Kitchen renovation quote', 'Atlas status: week 3'])).toBe(
      'Kitchen Renovation',
    );
    // Without a match on the lead title, the most specific label for any title wins.
    expect(await top(['Untitled', 'Lisbon itinerary', 'Dinner with Sam at The Pergola'])).toBe('Food and Friends');
    // An island no project word names still gets a devworld label, never the built-in "Related Notes".
    expect(await top(['Maya is a product designer at Fieldnote in Brooklyn.'])).toBe('Notes and Memories');
    expect(MAP_LABELS).toContain('Notes and Memories');
    expect(
      await label(
        ['Parent cluster: Atlas Redesign', '', 'Representative titles:', '- Slack thread in #atlas'].join('\n'),
      ),
    ).toBe('Team Chat');
  });

  it('writes the morning briefing for every kind of day, not a canned chat answer', async () => {
    const template = readFileSync(
      fileURLToPath(new URL('../../proactive/prompts/briefing.md', import.meta.url)),
      'utf8',
    );
    const tz = PERSONA.timezone;
    const hhmm = (ts: number) =>
      new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
        ts,
      );
    const tools = ['memory_search', 'app_call', 'tools_find', 'web_search'].map((name) => ({
      type: 'function',
      function: { name, parameters: { type: 'object' } },
    }));
    // A week of mornings (Sunday 6 to Saturday 12 December 2026, 08:30 in New York).
    for (let d = 6; d <= 12; d++) {
      const now = Date.UTC(2026, 11, d, 13, 30);
      const world = generateDevworld({ seed: 7, now });
      const today = localDate(tz, now);
      const todays = world.events.filter((e) => {
        const s = localDate(tz, e.start);
        return s.year === today.year && s.month === today.month && s.day === today.day;
      });
      // Every event that can fall on a morning has a briefing that talks about it.
      for (const e of todays) expect(BRIEFING_DAYS.map((b) => b.title)).toContain(e.title);
      const vars: Record<string, string> = {
        user_name: PERSONA.first_name,
        today: `${new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(now)} (2026-12-${String(d).padStart(2, '0')})`,
        timezone: tz,
        // What the briefing prompt carries about the user mentions recommendations and restaurants.
        profile: [
          ...world.profile.map((p) => `- ${p.key}: ${p.value}`),
          `- custom instructions: ${world.custom_instructions}`,
          '- memory: Sam recommended The Pergola, an Italian restaurant in Williamsburg.',
        ].join('\n'),
        events: todays.length
          ? todays
              .map(
                (e) =>
                  `- ${hhmm(e.start)}–${hhmm(e.end)} ${e.title}${e.location ? ` @ ${e.location}` : ''} with ${e.attendees.map((a) => a.name).join(', ')}`,
              )
              .join('\n')
          : '(no events found)',
        feeds: '(no feeds connected: use web_search for news)',
        items: '- (Home card) Your usual coffee order: Oat flat white, ready to reorder. Want me to book a table?',
      };
      const prompt = template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
      const out = await answer(mock, {
        tools,
        messages: [
          { role: 'system', content: `You are ${PERSONA.assistant_name}.` },
          // The agent hands the briefing prompt over as a context item.
          {
            role: 'user',
            content: `<context purpose="briefing" at="${new Date(now).toISOString()}" id="n:9">\n${prompt}\n</context>`,
          },
        ],
      });
      const day = BRIEFING_DAYS.find((b) => (todays.length ? b.title === todays[0]!.title : b.title === null))!;
      expect(out.scenario, `Dec ${d}`).toMatch(/^devworld-briefing-/);
      expect(out.content).toBe(briefingText(day));
      expect(out.content).not.toContain('book a table');
      // The greeting line is what the card shows as its body: plain words.
      expect(out.content.split('\n')[0]).not.toMatch(/[*_#`[]/);
    }
  });

  it('captions each image as memory’s caption job asks (file name plus the picture)', async () => {
    const prompt = readFileSync(fileURLToPath(new URL('../../memory/prompts/caption.md', import.meta.url)), 'utf8');
    for (const m of MEDIA.filter((x) => x.caption)) {
      const out = await answer(mock, {
        messages: [
          { role: 'system', content: prompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: `File name: ${m.filename}` },
              {
                type: 'image_url',
                image_url: { url: `data:${m.mime};base64,${Buffer.from(m.bytes).toString('base64')}` },
              },
            ],
          },
        ],
      });
      expect(out).toEqual({ scenario: `devworld-caption-${m.key}`, content: m.caption });
    }
  });
});
