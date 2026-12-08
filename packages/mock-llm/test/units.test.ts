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
    const a = embedText('Dinner at The Donna on Friday');
    const b = embedText('Dinner at The Donna on Friday');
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
      'donna-recall-search',
      'donna-book-call',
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
    expect(selectScenario(builtins, first)?.name).toBe('donna-recall-search');
    const second = inspectRequest({
      messages: [
        { role: 'user', content: 'What was that restaurant Sam recommended?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', function: { name: 'memory_search', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'Sam: try The Donna' },
      ],
      tools,
    });
    expect(second.hasToolResult).toBe(true);
    expect(second.lastToolName).toBe('memory_search');
    expect(selectScenario(builtins, second)?.name).toBe('donna-recall-answer');
    const other = inspectRequest({ messages: [{ role: 'user', content: 'hello there' }] });
    expect(selectScenario(builtins, other)?.name).toBe('fallback-echo');
    // The question may be followed by the recall block the agent appends.
    const withRecall = inspectRequest({
      messages: [{ role: 'user', content: 'Which restaurant did Sam recommend?\n\n<recall>\n- a memory\n</recall>' }],
      tools,
    });
    expect(selectScenario(builtins, withRecall)?.name).toBe('donna-recall-search');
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
            '- memory: Sam recommended The Donna, an Italian restaurant. Want me to book a table?',
            '</context>',
          ].join('\n'),
        },
      ],
      tools,
    });
    expect(selectScenario(builtins, briefing)?.name).toBe('fallback-echo');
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
