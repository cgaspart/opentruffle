import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockLlm, Scenario, type ScenarioInput } from '@opentruffle/mock-llm';
import { describe, expect, it } from 'vitest';
import {
  devworldScenarios,
  EVENING_EXCHANGES,
  literalRegex,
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
    expect(await top([SCRIPT.mapHighlightTitle, 'Re: You have to try The Donna'])).toBe('Food and Friends');
    expect(await top(['Lisbon itinerary from Inês', 'TAP flight confirmation'])).toBe('Lisbon Trip');
    expect(MAP_LABELS).toContain(await top(['Kitchen countertop install', 'Zellige tile samples']));
    // The most central title names the cluster, before any more specific label further down.
    expect(await top(['lisbon-trip-itinerary.md', 'Dinner with Sam at The Donna'])).toBe('Lisbon Trip');
    expect(await top(['Countertop install', 'Kitchen renovation quote', 'Atlas status: week 3'])).toBe(
      'Kitchen Renovation',
    );
    // Without a match on the lead title, the most specific label for any title wins.
    expect(await top(['Untitled', 'Lisbon itinerary', 'Dinner with Sam at The Donna'])).toBe('Food and Friends');
    expect(
      await label(
        ['Parent cluster: Atlas Redesign', '', 'Representative titles:', '- Slack thread in #atlas'].join('\n'),
      ),
    ).toBe('Team Chat');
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
