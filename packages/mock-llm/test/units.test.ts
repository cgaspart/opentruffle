import { describe, expect, it } from 'vitest';
import {
  cosine,
  embedText,
  FaultQueue,
  inspectRequest,
  loadBuiltinScenarios,
  MOCK_EMBED_DIM,
  parseFaults,
  parseScenarios,
  planFaults,
  renderJson,
  resolveSteps,
  ScenarioError,
  selectScenario,
  synthesizeFromSchema,
} from '../src/index.js';

describe('embeddings', () => {
  it('is deterministic, unit length and 1024-d by default', () => {
    const a = embedText('Dinner at The Pergola on Friday');
    const b = embedText('Dinner at The Pergola on Friday');
    expect(a).toHaveLength(MOCK_EMBED_DIM);
    expect(Array.from(a)).toEqual(Array.from(b));
    const norm = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it('places similar texts closer than unrelated ones', () => {
    const q = embedText('italian restaurant recommendation from Sam');
    const near = embedText('Sam recommended an italian restaurant in Williamsburg');
    const far = embedText('quarterly tax filing deadline for the LLC');
    expect(cosine(q, near)).toBeGreaterThan(0.3);
    expect(cosine(q, near)).toBeGreaterThan(cosine(q, far) + 0.2);
  });

  it('ignores the query instruction prefix and handles empty input', () => {
    const plain = embedText('coffee order');
    const prefixed = embedText(
      'Instruct: Given a personal-assistant query, retrieve relevant memories and messages\nQuery: coffee order',
    );
    expect(cosine(plain, prefixed)).toBeCloseTo(1, 5);
    const empty = embedText('  !!  ');
    expect(Number.isNaN(empty[0])).toBe(false);
    expect(cosine(empty, empty)).toBeCloseTo(1, 5);
    expect(embedText('x', 64)).toHaveLength(64);
  });
});

describe('faults', () => {
  it('parses the header grammar', () => {
    expect(parseFaults('disconnect@3, slow@10')).toEqual([
      { kind: 'disconnect', after: 3 },
      { kind: 'slow', delayMs: 10 },
    ]);
    expect(parseFaults('500')).toEqual([{ kind: 'status', status: 500 }]);
    expect(parseFaults('loading')).toEqual([{ kind: 'loading' }]);
    expect(parseFaults('slow')[0]).toEqual({ kind: 'slow', delayMs: 250 });
    expect(parseFaults(undefined)).toEqual([]);
    expect(() => parseFaults('explode')).toThrow(/unknown fault/);
    expect(() => parseFaults('disconnect@x')).toThrow(/N >= 0/);
    expect(planFaults(parseFaults('loading,disconnect@0'))).toEqual({ loading: true, slowMs: 0, disconnectAfter: 0 });
  });

  it('queues one-shot faults by path', () => {
    const q = new FaultQueue();
    q.push('500', 2, '/v1/chat');
    expect(q.take('/v1/embeddings')).toBeUndefined();
    expect(q.take('/v1/chat/completions')).toBe('500');
    expect(q.take('/v1/chat/completions')).toBe('500');
    expect(q.take('/v1/chat/completions')).toBeUndefined();
    expect(() => q.push('nope')).toThrow();
  });
});

describe('scenarios', () => {
  const builtins = loadBuiltinScenarios();

  it('loads every built-in scenario', () => {
    const names = builtins.map((s) => s.name);
    for (const n of [
      'pergola-recall-search',
      'pergola-book-call',
      'briefing-text',
      'triage-batch',
      'reflector-output',
      'compaction-summary',
      'bulletin-card-create',
      'dream-datagen-lessons',
      'dream-summary',
      'map-label-text',
      'auto-review-verdict',
      'fallback-echo',
    ]) {
      expect(names).toContain(n);
    }
  });

  it('matches on tools, tool results and the last tool name', () => {
    const tools = [
      { type: 'function', function: { name: 'memory_search', parameters: {} } },
      { type: 'function', function: { name: 'app_call', parameters: {} } },
    ];
    const first = inspectRequest({
      messages: [{ role: 'user', content: 'What was that restaurant Sam recommended?' }],
      tools,
    });
    expect(selectScenario(builtins, first)?.name).toBe('pergola-recall-search');
    const second = inspectRequest({
      messages: [
        { role: 'user', content: 'What was that restaurant Sam recommended?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', function: { name: 'memory_search', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'Sam: try The Pergola' },
      ],
      tools,
    });
    expect(second.hasToolResult).toBe(true);
    expect(second.lastToolName).toBe('memory_search');
    expect(selectScenario(builtins, second)?.name).toBe('pergola-recall-answer');
    const other = inspectRequest({ messages: [{ role: 'user', content: 'hello there' }] });
    expect(selectScenario(builtins, other)?.name).toBe('fallback-echo');
    // The question may be followed by the recall block the agent appends.
    const withRecall = inspectRequest({
      messages: [{ role: 'user', content: 'Which restaurant did Sam recommend?\n\n<recall>\n- a memory\n</recall>' }],
      tools,
    });
    expect(selectScenario(builtins, withRecall)?.name).toBe('pergola-recall-search');
  });

  it('leaves a long generated prompt that only mentions a restaurant further down to other scenarios', () => {
    const tools = [
      { type: 'function', function: { name: 'memory_search', parameters: {} } },
      { type: 'function', function: { name: 'app_call', parameters: {} } },
    ];
    // The morning briefing: a context item whose profile and items mention recommendations,
    // restaurants and booking a table.
    const briefing = inspectRequest({
      messages: [
        {
          role: 'user',
          content: [
            '<context purpose="briefing" id="n:9">',
            "Write Maya's morning briefing for Tue, Dec 8 (2026-12-08) (America/New_York).",
            '# About the user',
            '- custom instructions: Lead with one clear recommendation.',
            '- memory: Sam recommended The Pergola, an Italian restaurant. Want me to book a table?',
            '</context>',
          ].join('\n'),
        },
      ],
      tools,
    });
    // It gets the generic briefing (briefing.yaml), never the Pergola recall or booking.
    expect(selectScenario(builtins, briefing)?.name).toBe('briefing-text');
  });

  describe('the Pergola scenarios read only the user’s own words', () => {
    const tools = ['memory_search', 'app_call'].map((name) => ({
      type: 'function',
      function: { name, parameters: {} },
    }));
    // What the agent appends after the user's text (§4.4): the digest and recall context nodes,
    // each its own text part. Once the demo has run, recall quotes the Pergola answer back.
    const recall =
      '<recall>\n- Sam Okafor’s restaurant recommendation: The Pergola in Williamsburg.\n' +
      '- Earlier answer: That was The Pergola, the Italian place that Sam recommended. Want me to book a table?\n</recall>';
    const digest = '<bulletin_digest>\n- finished work in Map: Which restaurant did Sam recommend?\n</bulletin_digest>';
    const turn = (text: string, after: unknown[] = []) =>
      inspectRequest({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text },
              { type: 'text', text: digest },
              { type: 'text', text: recall },
            ],
          },
          ...(after as never[]),
        ],
        tools,
      });
    const pick = (text: string, after: unknown[] = []) => selectScenario(builtins, turn(text, after))?.name;
    const afterCall = (name: string, result: string) => [
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name, arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: result },
    ];

    it('ignores the recall and digest blocks appended to an unrelated message', () => {
      expect(pick('Can you summarise my week?')).toBe('fallback-echo');
      expect(pick('# Heading\n\n- a list\n- with **bold**')).toBe('fallback-echo');
      expect(pick(`Lorem ipsum dolor sit amet. ${'Consectetur adipiscing elit. '.repeat(40)}`)).toBe('fallback-echo');
    });

    it('ignores the reply-to prefix and what the replied-to message is about', () => {
      expect(pick('[Replying to [n:42]]\nQASLOW: tell me more')).toBe('fallback-echo');
      expect(pick('[Replying to [n:42]]\nWhich restaurant was that again?')).toBe('pergola-recall-search');
    });

    it('recalls on a recall question instead of booking', () => {
      expect(pick('What was the restaurant Sam recommended?')).toBe('pergola-recall-search');
      expect(pick('What was the restaurant Sam recommended?', afterCall('memory_search', 'The Pergola'))).toBe(
        'pergola-recall-answer',
      );
    });

    it('books only when asked to, and confirms only a booking that went through', () => {
      expect(pick('Can you recommend a good book?')).toBe('fallback-echo');
      expect(pick('Yes, book it')).toBe('pergola-book-call');
      expect(pick('Yes, book it', afterCall('app_call', 'Booked: The Pergola, Friday 19:00, table for 2.'))).toBe(
        'pergola-book-confirm',
      );
      expect(
        pick(
          'Yes, book it',
          afterCall(
            'app_call',
            'No installed tool named "resy.default.book_table". Use tools_find to look up the exact qualified name.',
          ),
        ),
      ).toBe('pergola-book-failed');
    });

    it('leaves a background turn that is all context alone', () => {
      const background = (purpose: string) =>
        selectScenario(
          builtins,
          inspectRequest({
            messages: [
              {
                role: 'user',
                content: `<context purpose="${purpose}" at="2026-12-08T07:00:00.000Z" id="n:9">\nWrite it.\n# About the user\nLead with one clear recommendation. Find a restaurant and book a table for two.\n</context>`,
              },
            ],
            tools,
          }),
        )?.name;
      // The morning briefing gets its own short answer, not the Pergola recall or an echo of the prompt.
      expect(background('briefing')).toBe('briefing-text');
      expect(background('meeting_prep')).toBe('fallback-echo');
    });
  });

  it('matches tool_result_regex against the latest tool result only', () => {
    const list = parseScenarios(`
- name: ok
  match: { tool_result_regex: "^done" }
  steps: [{ text: ok }]
`);
    const withResult = (content: string) =>
      inspectRequest({
        messages: [
          { role: 'user', content: 'go' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 't', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c1', content },
        ],
      });
    expect(selectScenario(list, withResult('Done: it worked'))?.name).toBe('ok');
    expect(selectScenario(list, withResult('error: it broke'))).toBeUndefined();
    expect(selectScenario(list, inspectRequest({ messages: [{ role: 'user', content: 'done' }] }))).toBeUndefined();
    expect(() => parseScenarios('- name: x\n  match: { tool_result_regex: "(" }\n  steps: [{text: a}]')).toThrow(
      /invalid regex/,
    );
  });

  it('prefers priority, then specificity', () => {
    const list = parseScenarios(`
- name: generic
  match: { last_user_regex: hi }
  steps: [{ text: generic }]
- name: specific
  match: { last_user_regex: hi, slot: 2 }
  steps: [{ text: specific }]
- name: urgent
  priority: 5
  match: { system_contains: URGENT }
  steps: [{ text: urgent }]
`);
    const ctx = (system: string, slot?: number) =>
      inspectRequest(
        {
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: 'Hi!' },
          ],
        },
        slot,
      );
    expect(selectScenario(list, ctx('x', 2))?.name).toBe('specific');
    expect(selectScenario(list, ctx('x', 0))?.name).toBe('generic');
    expect(selectScenario(list, ctx('this is urgent', 2))?.name).toBe('urgent');
  });

  it('rejects malformed scenario files', () => {
    expect(() => parseScenarios('- name: x\n  steps: []')).toThrow(ScenarioError);
    expect(() => parseScenarios('- name: x\n  match: { last_user_regex: "(" }\n  steps: [{text: a}]')).toThrow(
      /invalid regex/,
    );
    expect(() => parseScenarios('- name: x\n  steps: [{ shout: a }]')).toThrow(ScenarioError);
    expect(parseScenarios('')).toEqual([]);
  });

  it('renders templates and $each expansions with typed values', () => {
    const ctx = inspectRequest({
      messages: [
        { role: 'system', content: 'triage' },
        { role: 'user', content: 'items:\n- id: a1 [n:12]\n- id: b2 [n:13]\n- id: a1 again' },
      ],
    });
    const out = renderJson(
      { items: { $each: '\\bid:\\s*(\\w+)', $template: { id: '{{1}}', q: '{{last_user}}' } }, n: '{{x|int}}' },
      ctx,
    ) as { items: { id: string }[] };
    expect(out.items.map((i) => i.id)).toEqual(['a1', 'b2']);
    const nodes = renderJson({ $each: '\\[n:(\\d+)\\]', $template: '{{1|int}}' }, ctx);
    expect(nodes).toEqual([12, 13]);
  });

  it('synthesizes schema-valid JSON', () => {
    const schema = {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['allow', 'escalate'] },
        score: { type: 'integer', minimum: 3 },
        tags: { type: 'array', items: { type: 'string' }, minItems: 2 },
        nested: { $ref: '#/$defs/n' },
        maybe: { anyOf: [{ type: 'null' }, { type: 'boolean' }] },
      },
      required: ['verdict'],
      $defs: { n: { type: 'object', properties: { ok: { const: true } } } },
    };
    expect(synthesizeFromSchema(schema)).toEqual({
      verdict: 'allow',
      score: 3,
      tags: ['mock', 'mock'],
      nested: { ok: true },
      maybe: false,
    });
  });

  it('applies response_format, tool_choice and reasoning settings', () => {
    const scenario = parseScenarios(`
name: s
steps:
  - think: hmm
  - text: hello
  - tool_call: { name: lookup, args: { q: '{{last_user}}' } }
`)[0];
    const base = inspectRequest({ messages: [{ role: 'user', content: 'cats' }] });
    expect(resolveSteps(scenario, base, { thinking: true })).toEqual([
      { type: 'think', text: 'hmm' },
      { type: 'text', text: 'hello' },
      { type: 'tool_call', name: 'lookup', args: '{"q":"cats"}' },
    ]);
    expect(resolveSteps(scenario, base, { thinking: false, toolChoice: 'none' })).toEqual([
      { type: 'text', text: 'hello' },
    ]);
    const tools = [
      { type: 'function', function: { name: 'other', parameters: { properties: { n: { type: 'number' } } } } },
    ];
    expect(
      resolveSteps(scenario, base, {
        thinking: false,
        toolChoice: { type: 'function', function: { name: 'other' } },
        tools,
      }),
    ).toEqual([{ type: 'tool_call', name: 'other', args: '{"n":0}' }]);
    const json = inspectRequest({
      messages: [{ role: 'user', content: 'x' }],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'v', schema: { type: 'object', properties: { a: { type: 'boolean' } } } },
      },
    });
    expect(resolveSteps(scenario, json, { thinking: true })).toEqual([
      { type: 'think', text: 'hmm' },
      { type: 'json', value: { a: false } },
    ]);
  });
});
