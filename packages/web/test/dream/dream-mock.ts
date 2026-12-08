// biome-ignore-all lint/suspicious/noAssignInExpressions: `if ((m = re.exec(path)))` is the route matching idiom here (as in ../mock/server.ts)
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  Adapter,
  Dream,
  DreamPhase,
  DreamRunStatus,
  DreamSettings,
  DreamStatus,
  Lesson,
} from '@opentruffle/shared';
import { MockBackend, type MockOptions } from '../mock/server.ts';
import { type DreamWorld, dreamWorld, localNight } from './seed.ts';

/**
 * The fake backend plus the Dream routes (§3.4 Dream) for the Dream view's Playwright tests and
 * for UI work on the tab (`node test/dream/dev.ts`). State resets with `/__mock/reset`; the
 * scenario control `POST /__mock/dream` switches the mode, the review setting or the night in
 * progress, and `POST /__mock/dream/finish` ends the current night the way the orchestrator does.
 */

type Scenario = {
  mode?: DreamStatus['mode'];
  mode_reason?: string | null;
  review_before?: boolean;
  /** Put a night in progress (or awaiting review); `null` clears it. */
  current?: DreamRunStatus | null;
  phase?: DreamPhase;
  pct?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DreamMockBackend extends MockBackend {
  world: DreamWorld = dreamWorld();
  private generation = 0;

  constructor(opts: MockOptions = {}) {
    super(opts);
    this.resetDream();
  }

  resetDream(): void {
    this.generation += 1;
    this.world = dreamWorld();
  }

  override async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (path === '/__mock/reset') this.resetDream();
    if (path === '/__mock/dream' || path === '/__mock/dream/finish') {
      const raw = await this.readBody(req);
      const b = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
      if (path === '/__mock/dream/finish') {
        this.finish((b.status as DreamRunStatus | undefined) ?? 'promoted', (b.summary as string | undefined) ?? null);
      } else this.scenario(b as Scenario);
      return this.json(res, 200, { ok: true, status: this.world.status });
    }
    const api = path.startsWith('/api/') ? path.slice(4) : null;
    if (api && /^\/(dreams|lessons|adapters)(\/|$)/.test(api)) {
      let body: unknown = null;
      if (method !== 'GET') {
        const raw = await this.readBody(req);
        if (raw.length) body = JSON.parse(raw.toString('utf8'));
      }
      this.requests.push({ method, path, body, contentType: req.headers['content-type'] ?? null });
      if (!this.session(req)) return this.err(res, 401, 'unauthorized', 'Sign in to continue.');
      return this.dreamRoute(res, method, api, body);
    }
    return super.handle(req, res);
  }

  // ---------------------------------------------------------------------------
  // Routes
  // ---------------------------------------------------------------------------

  dreamRoute(res: ServerResponse, method: string, api: string, body: unknown) {
    const w = this.world;
    let m: RegExpExecArray | null = null;
    if (api === '/dreams' && method === 'GET') {
      return this.json(res, 200, { status: w.status, dreams: w.dreams, adapters: w.adapters });
    }
    if (api === '/dreams/settings' && method === 'GET') return this.json(res, 200, w.settings);
    if (api === '/dreams/settings' && method === 'PUT') {
      w.settings = body as DreamSettings;
      return this.json(res, 200, w.settings);
    }
    if (api === '/dreams/pending-lessons' && method === 'GET') {
      return this.json(res, 200, { lessons: w.lessons.filter((l) => l.dream_id === null) });
    }
    if (api === '/dreams/run-now' && method === 'POST') {
      if (w.status.current && ['generating', 'training', 'evaluating'].includes(w.status.current.status)) {
        return this.err(res, 409, 'conflict', 'A dream is already running.');
      }
      const d = this.startNight('generating', 'generating', 1);
      void this.script(d.id);
      return this.json(res, 202, w.status);
    }
    if (api === '/dreams/wake' && method === 'POST') {
      const cur = w.status.current;
      if (cur && ['generating', 'training', 'evaluating'].includes(cur.status)) this.finish('aborted', null);
      return this.json(res, 202, w.status);
    }
    if (api === '/adapters/reset' && method === 'POST') {
      this.activate(null);
      return this.json(res, 202, w.status);
    }
    if ((m = /^\/adapters\/([^/]+)\/activate$/.exec(api)) && method === 'POST') {
      const a = w.adapters.find((x) => x.id === m![1]);
      if (!a) return this.err(res, 404, 'not_found', 'No such adapter.');
      if (a.status === 'rejected' || a.status === 'candidate') {
        return this.err(res, 409, 'conflict', 'That adapter did not pass the gate.');
      }
      this.activate(a.id);
      return this.json(res, 202, w.status);
    }
    if ((m = /^\/lessons\/([^/]+)\/(reject|restore)$/.exec(api)) && method === 'POST') {
      const l = w.lessons.find((x) => x.id === m![1]);
      if (!l) return this.err(res, 404, 'not_found', 'No such lesson.');
      l.rejected = m[2] === 'reject';
      if (l.dream_id === null) w.status.pending_lessons = this.pendingCount();
      return this.json(res, 200, l);
    }
    if ((m = /^\/dreams\/([^/]+)$/.exec(api)) && method === 'GET') {
      const d = w.dreams.find((x) => x.id === m![1]);
      if (!d) return this.err(res, 404, 'not_found', 'No such dream.');
      const adapter = d.adapter_id ? (w.adapters.find((a) => a.id === d.adapter_id) ?? null) : null;
      const parent = adapter?.parent_id ? (w.adapters.find((a) => a.id === adapter.parent_id) ?? null) : null;
      return this.json(res, 200, {
        dream: d,
        lessons: w.lessons.filter((l) => l.dream_id === d.id),
        adapter,
        parent_adapter: parent,
      });
    }
    return this.err(res, 404, 'not_found', api);
  }

  // ---------------------------------------------------------------------------
  // State machine
  // ---------------------------------------------------------------------------

  pendingCount(): number {
    return this.world.lessons.filter((l) => l.dream_id === null && !l.rejected).length;
  }

  activate(id: string | null): void {
    const w = this.world;
    const prevActive = w.status.active_adapter_id;
    for (const a of w.adapters) {
      if (a.id === id) a.status = 'active';
      else if (a.id === prevActive) a.status = 'previous';
      else if (a.status === 'active' || a.status === 'previous') a.status = 'retired';
    }
    w.status = { ...w.status, active_adapter_id: id, previous_adapter_id: prevActive };
  }

  startNight(runStatus: DreamRunStatus, phase: DreamPhase, pct: number): Dream {
    const w = this.world;
    const d: Dream = {
      id: `dr${w.dreams.length + 1}`,
      night: localNight(Date.now()),
      status: runStatus,
      adapter_id: null,
      summary: null,
      lessons_count: this.pendingCount(),
      scored_tokens: null,
      duration_setting: w.settings.duration,
      palette: null,
      evals: null,
      log_path: null,
      started_at: Date.now(),
      ended_at: null,
    };
    w.dreams.push(d);
    const training = runStatus === 'training' || runStatus === 'evaluating';
    w.status = {
      ...w.status,
      current: d,
      phase: runStatus === 'awaiting_review' ? null : phase,
      pct: runStatus === 'awaiting_review' ? null : pct,
      back_by: training ? Date.now() + 2 * 3_600_000 : null,
    };
    return d;
  }

  scenario(s: Scenario): void {
    const w = this.world;
    if (s.mode !== undefined) w.status = { ...w.status, mode: s.mode, mode_reason: s.mode_reason ?? null };
    if (s.review_before !== undefined) w.settings = { ...w.settings, review_before: s.review_before };
    if (s.current !== undefined) {
      if (s.current === null) w.status = { ...w.status, current: null, phase: null, pct: null, back_by: null };
      else this.startNight(s.current, s.phase ?? 'training', s.pct ?? 35);
    }
  }

  progress(dreamId: string, phase: DreamPhase, pct: number, line?: string): void {
    const w = this.world;
    const cur = w.status.current;
    if (!cur || cur.id !== dreamId) return;
    const status: DreamRunStatus =
      phase === 'generating' || phase === 'linting' || phase === 'exporting'
        ? 'generating'
        : ['evals_generation', 'gating', 'summarising', 'restoring'].includes(phase)
          ? 'evaluating'
          : 'training';
    cur.status = status;
    w.status = {
      ...w.status,
      phase,
      pct,
      back_by: status === 'generating' ? null : (w.status.back_by ?? Date.now() + 2 * 3_600_000),
    };
    this.emit('dream.progress', { dream_id: dreamId, phase, pct, ...(line ? { line } : {}) });
  }

  /** "Dream now": a short scripted night that streams lines and then keeps training until woken. */
  async script(dreamId: string): Promise<void> {
    const gen = this.generation;
    const steps: [DreamPhase, number, string][] = [
      ['generating', 4, 'Rereading Tuesday’s conversation about the train booking'],
      ['generating', 9, 'You moved the meeting twice; mornings seem to matter'],
      ['linting', 14, 'Checking each lesson stands on its own'],
      ['teacher', 22, 'Imagining how I would answer with each lesson in mind'],
      ['training', 31, 'Letting the lessons settle'],
    ];
    for (const [phase, pct, line] of steps) {
      await sleep(250);
      if (gen !== this.generation || this.world.status.current?.id !== dreamId) return;
      this.progress(dreamId, phase, pct, line);
    }
  }

  /** End the night in progress like the orchestrator: promoted nights add an active adapter. */
  finish(status: DreamRunStatus, summary: string | null): void {
    const w = this.world;
    const cur = w.status.current;
    if (!cur) return;
    cur.status = status;
    cur.ended_at = Date.now();
    cur.summary = summary;
    let adapterId: string | null = null;
    if (status === 'promoted') {
      const parent = w.status.active_adapter_id;
      const a: Adapter = {
        id: `ad${w.adapters.length + 1}`,
        dream_id: cur.id,
        parent_id: parent,
        base_model: 'Qwen/Qwen4-35B-A3B',
        rank: 16,
        path: `/var/lib/opentruffle/adapters/ad${w.adapters.length + 1}`,
        status: 'candidate',
        metrics: { train_loss: 0.35, steps: 200, scored_tokens: 90_000, wall_s: 6000 },
        created_at: Date.now(),
        promoted_at: Date.now(),
        palette: ['#f2876a', '#c25fa6', '#6b5be0', '#4fb0c6', '#e9b44c'],
      };
      w.adapters.push(a);
      cur.adapter_id = a.id;
      cur.palette = a.palette ?? null;
      this.activate(a.id);
      adapterId = a.id;
      // The pending lessons were learned tonight.
      const learned: Lesson[] = w.lessons.filter((l) => l.dream_id === null);
      for (const l of learned) l.dream_id = cur.id;
      cur.lessons_count = learned.length;
      w.status.pending_lessons = 0;
    }
    w.status = { ...w.status, current: { ...cur }, phase: null, pct: null, back_by: null };
    this.emit('dream.finished', { dream_id: cur.id, status, adapter_id: adapterId, summary });
  }
}

export async function startDreamMock(opts: MockOptions = {}): Promise<DreamMockBackend> {
  const m = new DreamMockBackend(opts);
  await m.listen();
  return m;
}
