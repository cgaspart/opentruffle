import type { Adapter, Dream, DreamSettings, DreamStatus, EvalResult, GateDecision, Lesson } from '@opentruffle/shared';

/**
 * Builders and a seeded Dream history for the Dream view tests: unit tests use the builders,
 * the Playwright mock (dream-mock.ts) serves `dreamWorld()`. Type-only imports, so Node runs it
 * directly with type stripping.
 */

const DAY = 86_400_000;

export function lesson(p: Partial<Lesson> & Pick<Lesson, 'id'>): Lesson {
  return {
    dream_id: null,
    moment_node_id: 1,
    moment_run_id: null,
    moment_step: null,
    insight_change_id: null,
    category: 'preference',
    text: 'Keep morning replies short.',
    applies_to: [],
    split: 'train',
    lint: { ok: true, overlap6: 0.02, post_moment_hits: [], too_long: false, reasons: [] },
    rejected: false,
    created_at: Date.UTC(2026, 11, 7, 22),
    ...p,
  };
}

export function dream(p: Partial<Dream> & Pick<Dream, 'id' | 'night'>): Dream {
  return {
    status: 'promoted',
    adapter_id: null,
    summary: null,
    lessons_count: 0,
    scored_tokens: null,
    duration_setting: 'regular',
    palette: null,
    evals: null,
    log_path: null,
    started_at: null,
    ended_at: null,
    ...p,
  };
}

export function adapter(p: Partial<Adapter> & Pick<Adapter, 'id'>): Adapter {
  return {
    dream_id: null,
    parent_id: null,
    base_model: 'Qwen/Qwen4-35B-A3B',
    rank: 16,
    path: `/var/lib/opentruffle/adapters/${p.id}`,
    status: 'retired',
    metrics: null,
    created_at: Date.UTC(2026, 11, 1),
    promoted_at: null,
    ...p,
  };
}

export function status(p: Partial<DreamStatus> = {}): DreamStatus {
  return {
    mode: 'weights',
    mode_reason: null,
    current: null,
    phase: null,
    pct: null,
    active_adapter_id: null,
    previous_adapter_id: null,
    pending_lessons: 0,
    next_window_start: null,
    idle_since: null,
    back_by: null,
    ...p,
  };
}

export function evalResult(p: Partial<EvalResult> & Pick<EvalResult, 'metric' | 'kind'>): EvalResult {
  return {
    measure: 'ppl',
    higher_is_better: false,
    candidate: 10,
    best: 10,
    delta: 0,
    se: 0.05,
    regressed: false,
    improved: false,
    ...p,
  };
}

export function promotedGate(): GateDecision {
  return {
    decision: 'promote',
    reasons: ['preference_margin improved beyond 2·SE; no metric regressed'],
    results: [
      evalResult({ metric: 'wikitext_ppl', kind: 'likelihood', candidate: 8.12, best: 8.1, delta: 0.02, se: 0.03 }),
      evalResult({
        metric: 'mmlu_pro',
        kind: 'likelihood',
        measure: 'accuracy',
        higher_is_better: true,
        candidate: 0.611,
        best: 0.614,
        delta: -0.003,
        se: 0.004,
      }),
      evalResult({
        metric: 'ifeval',
        kind: 'generation',
        measure: 'generation',
        higher_is_better: true,
        candidate: 81.3,
        best: 80.7,
        delta: 0.6,
        se: 0.9,
      }),
      evalResult({
        metric: 'preference_margin',
        kind: 'personalization',
        measure: 'margin',
        higher_is_better: true,
        candidate: 0.214,
        best: 0.142,
        delta: 0.072,
        se: 0.012,
        improved: true,
      }),
      evalResult({
        metric: 'gold_ppl',
        kind: 'personalization',
        candidate: 5.6,
        best: 5.9,
        delta: -0.3,
        se: 0.05,
        improved: true,
      }),
    ],
  };
}

export function rejectedGate(): GateDecision {
  return {
    decision: 'reject',
    reasons: ['gsm8k_gold_ll regressed beyond max(2·SE, δ)'],
    results: [
      evalResult({
        metric: 'gsm8k_gold_ll',
        kind: 'likelihood',
        measure: 'loglik',
        higher_is_better: true,
        candidate: -1.31,
        best: -1.2,
        delta: -0.11,
        se: 0.02,
        regressed: true,
      }),
      evalResult({
        metric: 'authorship_margin',
        kind: 'personalization',
        measure: 'margin',
        higher_is_better: true,
        candidate: 0.05,
        best: 0.04,
        delta: 0.01,
        se: 0.01,
      }),
    ],
  };
}

/** Local `YYYY-MM-DD` of `ts`. */
export function localNight(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface DreamWorld {
  status: DreamStatus;
  settings: DreamSettings;
  dreams: Dream[];
  adapters: Adapter[];
  lessons: Lesson[];
}

/**
 * Five nights: three kept (a chain of adapters, the newest active), one the gate rejected and one
 * skipped while still gathering, plus three lessons waiting for the next dream.
 */
export function dreamWorld(now: number = Date.now()): DreamWorld {
  const night = (daysAgo: number) => localNight(now - daysAgo * DAY);
  const at = (daysAgo: number, hour: number) => {
    const d = new Date(now - daysAgo * DAY);
    d.setHours(hour, 0, 0, 0);
    return d.getTime();
  };
  const adapters: Adapter[] = [
    adapter({ id: 'ad1', dream_id: 'dr1', status: 'retired', palette: ['#ffb48c', '#f08cb4'], created_at: at(5, 5) }),
    adapter({
      id: 'ad2',
      dream_id: 'dr2',
      parent_id: 'ad1',
      status: 'previous',
      palette: ['#f6a07a', '#d97bb0', '#8f7df2'],
      created_at: at(4, 5),
      metrics: { train_loss: 0.41, steps: 180, scored_tokens: 84_000, wall_s: 5400 },
    }),
    adapter({ id: 'ad3', dream_id: 'dr3', parent_id: 'ad2', status: 'rejected', created_at: at(3, 5) }),
    adapter({
      id: 'ad4',
      dream_id: 'dr4',
      parent_id: 'ad2',
      status: 'active',
      palette: ['#ef8f6d', '#c86aa8', '#7563e6', '#5fb3c9'],
      created_at: at(2, 5),
      metrics: { train_loss: 0.37, steps: 240, scored_tokens: 112_000, wall_s: 7200, gate: promotedGate() },
    }),
  ];
  const dreams: Dream[] = [
    dream({
      id: 'dr1',
      night: night(5),
      adapter_id: 'ad1',
      summary: 'I’ll keep my morning replies short and lead with the answer.',
      lessons_count: 2,
      scored_tokens: 61_000,
      palette: ['#ffb48c', '#f08cb4'],
      started_at: at(5, 1),
      ended_at: at(5, 5),
    }),
    dream({
      id: 'dr2',
      night: night(4),
      adapter_id: 'ad2',
      summary: 'I’ll check your calendar before suggesting a time.',
      lessons_count: 2,
      scored_tokens: 84_000,
      palette: ['#f6a07a', '#d97bb0', '#8f7df2'],
      started_at: at(4, 1),
      ended_at: at(4, 5),
    }),
    dream({
      id: 'dr3',
      night: night(3),
      status: 'rejected',
      adapter_id: 'ad3',
      lessons_count: 1,
      evals: rejectedGate(),
      started_at: at(3, 1),
      ended_at: at(3, 5),
    }),
    dream({
      id: 'dr4',
      night: night(2),
      adapter_id: 'ad4',
      summary: 'I’ll write to Priya the way you do: warm, brief, no exclamation marks.',
      lessons_count: 3,
      scored_tokens: 112_000,
      palette: ['#ef8f6d', '#c86aa8', '#7563e6', '#5fb3c9'],
      evals: promotedGate(),
      started_at: at(2, 1),
      ended_at: at(2, 5),
    }),
    dream({
      id: 'dr5',
      night: night(1),
      status: 'skipped',
      lessons_count: 0,
      started_at: at(1, 1),
      ended_at: at(1, 1),
    }),
  ];
  const lessons: Lesson[] = [
    lesson({
      id: 'ls1',
      dream_id: 'dr1',
      moment_node_id: 3,
      category: 'voice',
      text: 'Lead with the answer in the morning; details after.',
    }),
    lesson({
      id: 'ls2',
      dream_id: 'dr1',
      moment_node_id: 4,
      category: 'intent',
      text: 'A short question before 9am wants a short reply.',
    }),
    lesson({
      id: 'ls3',
      dream_id: 'dr2',
      moment_node_id: 5,
      category: 'tool_use',
      text: 'Check the calendar before proposing a meeting time.',
      applies_to: [6, 7],
    }),
    lesson({
      id: 'ls4',
      dream_id: 'dr2',
      moment_node_id: 6,
      category: 'grounding',
      text: 'Say where a time came from when quoting one.',
    }),
    lesson({
      id: 'ls5',
      dream_id: 'dr3',
      moment_node_id: 7,
      category: 'recovery',
      text: 'After a failed search, retry with fewer terms.',
    }),
    lesson({
      id: 'ls6',
      dream_id: 'dr4',
      moment_node_id: 8,
      category: 'voice',
      text: 'Write to Priya warmly and briefly, without exclamation marks.',
      applies_to: [9],
    }),
    lesson({
      id: 'ls7',
      dream_id: 'dr4',
      moment_node_id: 9,
      category: 'preference',
      text: 'Prefer the window seat when booking trains.',
    }),
    lesson({
      id: 'ls8',
      dream_id: 'dr4',
      moment_node_id: 10,
      category: 'grounding',
      text: 'The Lisbon office moved to Rua Augusta in March.',
      lint: {
        ok: false,
        overlap6: 0.04,
        post_moment_hits: ['Rua Augusta'],
        too_long: false,
        reasons: ['mentions facts from after the moment'],
      },
    }),
    lesson({
      id: 'pl1',
      moment_node_id: 11,
      category: 'preference',
      text: 'Suggest oat milk when ordering coffee for the team.',
    }),
    lesson({
      id: 'pl2',
      moment_node_id: 12,
      category: 'tool_use',
      text: 'Use the shared drive, not email, for files over 10 MB.',
    }),
    lesson({ id: 'pl3', moment_node_id: 13, category: 'intent', text: '“Later” on a reminder means after 6pm.' }),
  ];
  const nextWindow = new Date(now);
  nextWindow.setDate(nextWindow.getDate() + 1);
  nextWindow.setHours(1, 0, 0, 0);
  return {
    status: status({
      active_adapter_id: 'ad4',
      previous_adapter_id: 'ad2',
      pending_lessons: 3,
      next_window_start: nextWindow.getTime(),
    }),
    settings: { window: ['01:00', '07:00'], duration: 'regular', review_before: false, enabled: true },
    dreams,
    adapters,
    lessons,
  };
}
