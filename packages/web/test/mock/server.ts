// biome-ignore-all lint/suspicious/noAssignInExpressions: `if ((m = re.exec(path)))` is the route matching idiom here
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { Readable } from 'node:stream';
import {
  type Approval,
  type AttachmentMeta,
  type Node,
  type NodeDraft,
  type RunStatus,
  type SearchHit,
  SecretKey,
  type Thread,
} from '@opentruffle/shared';
import { baseNode, PASSPHRASE, RECOVERY_CODES, seed } from './seed.ts';

/**
 * A small fake of the opentruffle core API (§3.4) for the PWA's Playwright tests and for UI work
 * without a box: auth with a cookie session, threads and nodes, SSE with replay, scripted
 * streaming runs (steer, queue, interrupt, approvals), search, attachments, transcription and
 * meetings. Only `import type` from shared, so Node runs it directly with type stripping.
 *
 * Control endpoints under `/__mock/*` let tests reset state, emit events, drop SSE connections
 * and inspect requests.
 */

export interface MockOptions {
  port?: number;
  host?: string;
  /** Serve the built PWA from this directory (SPA fallback to index.html). */
  staticDir?: string;
  /** Milliseconds between streamed tokens. */
  tokenMs?: number;
}

interface Run {
  id: string;
  threadId: number;
  status: RunStatus;
  aborted: boolean;
  steer: string[];
  queue: string[];
  approvalResolve?: (decision: { approved: boolean; note?: string }) => void;
}

interface LoggedRequest {
  method: string;
  path: string;
  body: unknown;
  contentType: string | null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The answer to "compare …": a Markdown table with short columns next to a long one. */
export const COMPARE_TABLE = [
  'Here are the two tiles side by side:',
  '',
  '| Option | Price | Notes |',
  '| --- | ---: | --- |',
  '| Zellige | $1,900 | handmade, glossy, slower to install and costs more overall |',
  '| Subway | $1,200 | matte, clean |',
].join('\n');

export class MockBackend {
  server: Server;
  url = '';
  private readonly opts: Required<Pick<MockOptions, 'tokenMs'>> & MockOptions;

  sessions = new Set<string>();
  threads = new Map<number, Omit<Thread, 'unread_count'>>();
  nodes: Node[] = [];
  nextNodeId = 1;
  nextThreadId = 10;
  approvals = new Map<string, Approval>();
  secrets = new Set<SecretKey>();
  attachments = new Map<string, { meta: AttachmentMeta; bytes: Buffer }>();
  runs = new Map<string, Run>();
  activeRun = new Map<number, Run>();
  seq = 0;
  events: { seq: number; type: string; payload: unknown }[] = [];
  sse = new Set<ServerResponse>();
  requests: LoggedRequest[] = [];
  passphrase = PASSPHRASE;
  recoveryCodes = [...RECOVERY_CODES];
  setupComplete = true;
  meetings = new Map<
    string,
    {
      id: string;
      thread_id: number;
      started_at: number;
      chunks: number;
      title: string | null;
      calendar_event_id: string | null;
    }
  >();
  tokenMs: number;

  constructor(opts: MockOptions = {}) {
    this.opts = { tokenMs: 18, ...opts };
    this.tokenMs = this.opts.tokenMs;
    this.reset();
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        // The browser navigated away mid-request (reloads in tests): nothing to answer.
        if ((err as { code?: string }).code === 'ECONNRESET' || req.destroyed) return;
        console.error('[mock] handler failed', err);
        if (!res.headersSent) this.json(res, 500, { error: { code: 'internal', message: String(err) } });
        else res.end();
      });
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) =>
      this.server.listen(this.opts.port ?? 0, this.opts.host ?? '127.0.0.1', resolve),
    );
    const a = this.server.address() as AddressInfo;
    this.url = `http://${this.opts.host ?? '127.0.0.1'}:${a.port}`;
    return this.url;
  }

  async close(): Promise<void> {
    for (const r of this.sse) r.end();
    this.sse.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  reset(): void {
    for (const r of this.activeRun.values()) r.aborted = true;
    const s = seed(Date.now());
    this.threads = s.threads;
    this.nodes = s.nodes;
    this.nextNodeId = s.nextNodeId;
    this.nextThreadId = 10;
    this.approvals.clear();
    this.secrets.clear();
    this.attachments.clear();
    this.runs.clear();
    this.activeRun.clear();
    this.requests = [];
    this.sessions.clear();
    this.passphrase = PASSPHRASE;
    this.recoveryCodes = [...RECOVERY_CODES];
    this.setupComplete = true;
    this.meetings.clear();
    this.remote = MockBackend.remoteOff();
    this.tokenMs = this.opts.tokenMs;
    for (const r of this.sse) r.end();
    this.sse.clear();
  }

  // ---------------------------------------------------------------------------
  // State helpers
  // ---------------------------------------------------------------------------

  thread(id: number): Thread | undefined {
    const t = this.threads.get(id);
    if (!t) return undefined;
    const unread = this.nodes.filter(
      (n) =>
        n.thread_id === id &&
        n.role === 'assistant' &&
        n.kind === 'message' &&
        n.status !== 'streaming' &&
        n.id > (t.last_read_node_id ?? 0),
    ).length;
    return { ...t, unread_count: unread, running: this.activeRun.has(id) };
  }

  emit(type: string, payload: unknown, persist = true): void {
    if (persist) {
      this.seq += 1;
      this.events.push({ seq: this.seq, type, payload });
    }
    const frame = `id: ${this.seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const r of this.sse) r.write(frame);
  }

  touchThread(id: number): void {
    const t = this.threads.get(id);
    if (!t) return;
    const last = [...this.nodes].reverse().find((n) => n.thread_id === id);
    t.latest_node_id = last?.id ?? t.latest_node_id;
    t.updated_at = Date.now();
    this.emit('thread.updated', { thread: this.thread(id) });
  }

  addNode(draft: NodeDraft & { thread_id: number; attachments?: AttachmentMeta[] }): Node {
    const n = baseNode({
      id: this.nextNodeId++,
      thread_id: draft.thread_id,
      role: draft.role,
      kind: draft.kind,
      content: draft.content ?? '',
      data: (draft.data as Node['data']) ?? null,
      run_id: draft.run_id ?? null,
      reply_to: draft.reply_to ?? null,
      status: draft.status ?? 'ok',
      pending_user_response: draft.pending_user_response ?? false,
      created_at: Date.now(),
      ...(draft.attachments ? { attachments: draft.attachments } : {}),
    });
    this.nodes.push(n);
    this.emit('node.created', { node: { ...n } });
    return n;
  }

  complete(n: Node, status: Node['status'] = 'ok'): void {
    n.status = status;
    this.emit('node.completed', { node: { ...n } });
  }

  update(n: Node): void {
    this.emit('node.updated', { node: { ...n } });
  }

  setRun(run: Run, status: RunStatus, error?: string): void {
    run.status = status;
    this.emit('run.status', {
      run_id: run.id,
      thread_id: run.threadId,
      trigger: 'user',
      status,
      ...(error ? { error } : {}),
    });
    if (['ok', 'error', 'interrupted', 'timeout', 'fence_lost'].includes(status)) {
      if (this.activeRun.get(run.threadId) === run) this.activeRun.delete(run.threadId);
      this.touchThread(run.threadId);
    }
  }

  // ---------------------------------------------------------------------------
  // Scripted runs
  // ---------------------------------------------------------------------------

  /** Stream `text` into node `n` token by token. Returns false if the run was interrupted. */
  async stream(
    run: Run,
    n: Node,
    text: string,
    channel: 'text' | 'thinking' = 'text',
    perToken = this.tokenMs,
  ): Promise<'done' | 'aborted' | 'steered'> {
    const tokens = text.match(/\S+\s*|\s+/g) ?? [];
    for (const tok of tokens) {
      if (run.aborted) return 'aborted';
      if (channel === 'text' && run.steer.length > 0) return 'steered';
      await sleep(perToken);
      if (run.aborted) return 'aborted';
      n.content += tok;
      this.emit('node.delta', { node_id: n.id, run_id: run.id, channel, delta: tok }, false);
    }
    return 'done';
  }

  async finishInterrupted(run: Run, n: Node | null): Promise<void> {
    if (n && n.status === 'streaming') this.complete(n, 'interrupted');
    this.setRun(run, 'interrupted');
  }

  async startRun(threadId: number, text: string): Promise<Run> {
    const run: Run = {
      id: `run_${randomUUID().slice(0, 8)}`,
      threadId,
      status: 'queued',
      aborted: false,
      steer: [],
      queue: [],
    };
    this.runs.set(run.id, run);
    this.activeRun.set(threadId, run);
    this.setRun(run, 'queued');
    void this.execute(run, text).catch((err) => console.error('[mock] run failed', err));
    return run;
  }

  async execute(run: Run, text: string): Promise<void> {
    await sleep(40);
    this.setRun(run, 'running');
    const lower = text.toLowerCase();
    try {
      if (/\b(book|reserve)\b/.test(lower)) await this.bookingScenario(run, text);
      else if (/\bfail\b/.test(lower)) {
        await sleep(100);
        this.setRun(run, 'error', 'The engine returned an error.');
        return;
      } else await this.replyScenario(run, text, /\b(slow|long|essay|story)\b/.test(lower));
    } finally {
      // Queued messages start the next run once this one is done.
      const next = run.queue.shift();
      if (next !== undefined && !run.aborted) {
        const r2 = await this.startRun(run.threadId, next);
        r2.queue.push(...run.queue);
      }
    }
  }

  async replyScenario(run: Run, text: string, slow: boolean): Promise<void> {
    const thinking = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      role: 'assistant',
      kind: 'thinking',
      status: 'streaming',
    });
    const t = await this.stream(
      run,
      thinking,
      `They asked: "${text.slice(0, 60)}". Keep it short and useful.`,
      'thinking',
      6,
    );
    if (t === 'aborted') return this.finishInterrupted(run, thinking);
    this.complete(thinking);

    const body = /\bcompare\b/.test(text.toLowerCase())
      ? COMPARE_TABLE
      : slow
        ? `Here is a longer answer, told slowly. ${'The fig tree on the balcony has been leaning toward the light all week, and the new leaves are wider than your hand. '.repeat(4)}That is the whole story.`
        : `Here is what I found about “${text}”. It sounds like a good idea, and I can help with the next step whenever you are ready.`;
    let msg = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      role: 'assistant',
      kind: 'message',
      status: 'streaming',
    });
    let remaining = body;
    for (;;) {
      const r = await this.stream(run, msg, remaining, 'text', slow ? Math.max(this.tokenMs, 60) : this.tokenMs);
      if (r === 'aborted') return this.finishInterrupted(run, msg);
      if (r === 'steered') {
        // Steering: the steer message is already stored as a user node; close this partial
        // answer and continue in a new one that acknowledges it.
        this.complete(msg);
        const steer = run.steer.shift() ?? '';
        msg = this.addNode({
          thread_id: run.threadId,
          run_id: run.id,
          role: 'assistant',
          kind: 'message',
          status: 'streaming',
        });
        remaining = `Understood, adjusting: ${steer}. I will keep that in mind for the rest of this answer.`;
        continue;
      }
      break;
    }
    if (/\bsources?\b/.test(text.toLowerCase())) {
      msg.data = {
        citations: [
          {
            owner_type: 'memory',
            owner_id: 'mem_1',
            title: 'Memory',
            quote: 'Prefers window seats.',
            occurred_at: Date.now() - 86_400_000,
          },
        ],
      };
    }
    this.complete(msg);
    this.setRun(run, 'ok');
  }

  async bookingScenario(run: Run, text: string): Promise<void> {
    const thinking = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      role: 'assistant',
      kind: 'thinking',
      status: 'streaming',
    });
    if (
      (await this.stream(
        run,
        thinking,
        'They want a table tonight. Use the booking tool, then confirm.',
        'thinking',
        5,
      )) === 'aborted'
    ) {
      return this.finishInterrupted(run, thinking);
    }
    this.complete(thinking);
    const args = { restaurant: 'Taberna da Rua das Flores', party_size: 2, time: '19:00' };
    const call = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      role: 'assistant',
      kind: 'tool_call',
      data: { tool_call_id: 'call_book', name: 'opentable.main.book_table', args },
    });
    this.complete(call);
    const action = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      role: 'assistant',
      kind: 'action',
      status: 'streaming',
      data: {
        label: 'Booking a table for 7pm',
        status: 'running',
        tool: 'opentable.main.book_table',
        tool_call_id: 'call_book',
      },
    });
    this.emit(
      'node.delta',
      { node_id: action.id, run_id: run.id, channel: 'progress', delta: 'Waiting for your approval' },
      false,
    );

    const approvalId = `apr_${randomUUID().slice(0, 8)}`;
    const approvalNode = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      // NODE_ROLE_BY_KIND.approval (shared/convo.ts), as the agent writes it.
      role: 'event',
      kind: 'approval',
      content: 'Book a table at Taberna da Rua das Flores?',
      status: 'pending',
      pending_user_response: true,
      data: { approval_id: approvalId, state: 'pending', tool: 'opentable.main.book_table' },
    });
    const approval: Approval = {
      id: approvalId,
      run_id: run.id,
      thread_id: run.threadId,
      node_id: approvalNode.id,
      card_id: null,
      tool: 'opentable.main.book_table',
      args,
      connection_id: null,
      reason: 'This makes a reservation in your name.',
      reviewer_verdict: null,
      state: 'pending',
      created_at: Date.now(),
      decided_at: null,
    };
    this.approvals.set(approvalId, approval);
    this.emit('approval.created', { approval });
    this.setRun(run, 'interaction_required');

    const decision = await new Promise<{ approved: boolean; note?: string }>((resolve) => {
      run.approvalResolve = resolve;
    });
    if (run.aborted) return this.finishInterrupted(run, null);
    approvalNode.pending_user_response = false;
    approvalNode.status = 'ok';
    approvalNode.data = { ...(approvalNode.data as object), state: decision.approved ? 'approved' : 'rejected' };
    this.update(approvalNode);
    this.setRun(run, 'running');

    const result = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      role: 'tool',
      kind: 'tool_result',
      data: decision.approved
        ? {
            tool_call_id: 'call_book',
            name: 'opentable.main.book_table',
            result: { confirmation: 'OT-5521' },
            is_error: false,
          }
        : {
            tool_call_id: 'call_book',
            name: 'opentable.main.book_table',
            result: `user rejected: ${decision.note ?? ''}`,
            is_error: true,
          },
    });
    this.complete(result);
    action.data = {
      ...(action.data ?? {}),
      status: decision.approved ? 'ok' : 'error',
      label: decision.approved ? 'Booked a table for 7pm' : 'Booking cancelled',
    };
    this.complete(action, decision.approved ? 'ok' : 'error');

    const msg = this.addNode({
      thread_id: run.threadId,
      run_id: run.id,
      role: 'assistant',
      kind: 'message',
      status: 'streaming',
    });
    const reply = decision.approved
      ? 'Done. You have a table for two at **7pm** tonight, confirmation OT-5521.'
      : `Okay, I did not book it.${decision.note ? ` Noted: ${decision.note}.` : ''}`;
    if ((await this.stream(run, msg, reply)) === 'aborted') return this.finishInterrupted(run, msg);
    this.complete(msg);
    this.setRun(run, 'ok');
    void text;
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------

  json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  err(res: ServerResponse, status: number, code: string, message: string): void {
    this.json(res, status, { error: { code, message } });
  }

  session(req: IncomingMessage): string | null {
    const m = /(?:^|;\s*)ot_session=([^;]+)/.exec(req.headers.cookie ?? '');
    return m?.[1] && this.sessions.has(m[1]) ? m[1] : null;
  }

  newSession(res: ServerResponse): { device_id: string; expires_at: number } {
    const id = randomUUID();
    this.sessions.add(id);
    res.setHeader('set-cookie', `ot_session=${id}; Path=/; HttpOnly; SameSite=Lax`);
    return { device_id: 'dev_mock', expires_at: Date.now() + 30 * 86_400_000 };
  }

  async readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path.startsWith('/__mock/')) return this.control(req, res, path);
    if (!path.startsWith('/api/')) return this.serveStatic(res, path);

    const ctype = req.headers['content-type'] ?? null;
    let raw: Buffer | null = null;
    let body: unknown = null;
    if (method !== 'GET' && method !== 'HEAD' && !ctype?.startsWith('multipart/')) {
      raw = await this.readBody(req);
      if (ctype?.includes('json') && raw.length) body = JSON.parse(raw.toString('utf8'));
    }
    this.requests.push({ method, path, body, contentType: ctype });

    const api = path.slice(4);
    const open = [
      '/auth/status',
      '/auth/login',
      '/auth/recovery',
      '/auth/passkey/login/options',
      '/auth/passkey/login/verify',
    ];
    if (!open.includes(api) && !this.session(req)) return this.err(res, 401, 'unauthorized', 'Sign in to continue.');

    const b = (body ?? {}) as Record<string, unknown>;
    let m: RegExpExecArray | null;

    // ---- auth ----
    if (api === '/auth/status') {
      return this.json(res, 200, {
        setup_complete: this.setupComplete,
        authenticated: !!this.session(req),
        device_id: this.session(req) ? 'dev_mock' : null,
      });
    }
    if (api === '/auth/login' && method === 'POST') {
      if (b.passphrase !== this.passphrase) return this.err(res, 401, 'bad_credentials', 'Wrong passphrase.');
      return this.json(res, 200, { session: this.newSession(res) });
    }
    if (api === '/auth/recovery' && method === 'POST') {
      const i = this.recoveryCodes.indexOf(String(b.code ?? '').toUpperCase());
      if (i < 0) return this.err(res, 401, 'bad_code', 'Invalid recovery code.');
      this.passphrase = String(b.new_passphrase);
      this.recoveryCodes = Array.from({ length: 10 }, (_, k) =>
        `NW${String(k + 1).padStart(2, '0')}-${randomUUID().slice(0, 4)}-${randomUUID().slice(0, 4)}`.toUpperCase(),
      );
      return this.json(res, 200, { session: this.newSession(res), recovery_codes: this.recoveryCodes });
    }
    if (api === '/auth/passkey/login/options' && method === 'POST') {
      return this.json(res, 200, {
        challenge: Buffer.from(randomUUID()).toString('base64url'),
        timeout: 60000,
        rpId: url.hostname === 'mock' ? '127.0.0.1' : url.hostname,
        userVerification: 'preferred',
        allowCredentials: [],
      });
    }
    if (api === '/auth/passkey/login/verify' && method === 'POST') {
      const r = b.response as { id?: string; response?: { clientDataJSON?: string } } | undefined;
      if (!r?.id || !r.response?.clientDataJSON)
        return this.err(res, 400, 'bad_request', 'Malformed passkey response.');
      return this.json(res, 200, { verified: true, session: this.newSession(res), credential_id: r.id });
    }
    if (api === '/auth/logout' && method === 'POST') {
      const s = this.session(req);
      if (s) this.sessions.delete(s);
      return this.json(res, 200, { ok: true }, { 'set-cookie': 'ot_session=; Path=/; Max-Age=0' });
    }
    if (api === '/presence') return this.json(res, 200, { ok: true });
    if (api === '/settings' && method === 'GET') {
      return this.json(res, 200, { assistant_name: 'Juniper', user_name: 'Sam', timezone: 'Europe/Lisbon' });
    }

    // ---- events ----
    if (api === '/events' && method === 'GET') return this.events$(req, res, url);

    // ---- threads ----
    if (api === '/threads' && method === 'GET') {
      const all = [...this.threads.keys()].map((id) => this.thread(id)!);
      return this.json(res, 200, { threads: all });
    }
    if (api === '/threads' && method === 'POST') {
      const id = this.nextThreadId++;
      const parentNode =
        typeof b.parent_node_id === 'number' ? this.nodes.find((n) => n.id === b.parent_node_id) : undefined;
      const title =
        (b.title as string | undefined) ??
        (parentNode
          ? parentNode.content
              .replace(/[*_#>`]/g, '')
              .slice(0, 40)
              .trim()
          : null);
      this.threads.set(id, {
        id,
        kind: 'side',
        title: title || null,
        parent_thread_id: parentNode?.thread_id ?? null,
        parent_node_id: parentNode?.id ?? null,
        card_id: null,
        hidden: false,
        last_read_node_id: null,
        latest_node_id: null,
        slot_hint: 2,
        running: false,
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      const t = this.thread(id)!;
      this.emit('thread.updated', { thread: t });
      return this.json(res, 201, { thread: t });
    }
    if ((m = /^\/threads\/(-?\d+)$/.exec(api)) && method === 'PATCH') {
      const t = this.threads.get(Number(m[1]));
      if (!t) return this.err(res, 404, 'not_found', 'No such thread.');
      t.title = String(b.title);
      t.updated_at = Date.now();
      this.emit('thread.updated', { thread: this.thread(t.id) });
      return this.json(res, 200, { thread: this.thread(t.id) });
    }
    if ((m = /^\/threads\/(-?\d+)\/(hide|restore|read|interrupt)$/.exec(api)) && method === 'POST') {
      const id = Number(m[1]);
      const t = this.threads.get(id);
      if (!t) return this.err(res, 404, 'not_found', 'No such thread.');
      if (m[2] === 'interrupt') {
        const run = this.activeRun.get(id);
        if (run) {
          run.aborted = true;
          run.approvalResolve?.({ approved: false });
        }
        return this.json(res, 200, { ok: true });
      }
      if (m[2] === 'hide') t.hidden = true;
      if (m[2] === 'restore') t.hidden = false;
      if (m[2] === 'read') {
        const nid = typeof b.node_id === 'number' ? b.node_id : t.latest_node_id;
        t.last_read_node_id = Math.max(t.last_read_node_id ?? 0, nid ?? 0);
      }
      this.emit('thread.updated', { thread: this.thread(id) });
      return this.json(res, 200, { thread: this.thread(id) });
    }
    if ((m = /^\/threads\/(-?\d+)\/nodes$/.exec(api)) && method === 'GET') {
      const id = Number(m[1]);
      if (!this.threads.has(id)) return this.err(res, 404, 'not_found', 'No such thread.');
      const before = url.searchParams.get('before');
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const all = this.nodes.filter((n) => n.thread_id === id && (before === null || n.id < Number(before)));
      const page = all.slice(Math.max(0, all.length - limit));
      return this.json(res, 200, { nodes: page.map((n) => ({ ...n })), has_more: all.length > page.length });
    }
    if ((m = /^\/threads\/(-?\d+)\/messages$/.exec(api)) && method === 'POST') return this.send(res, Number(m[1]), b);
    if ((m = /^\/nodes\/(\d+)$/.exec(api)) && method === 'GET') {
      const n = this.nodes.find((x) => x.id === Number(m![1]));
      if (!n) return this.err(res, 404, 'not_found', 'No such node.');
      return this.json(res, 200, { node: { ...n } });
    }
    if (api === '/secrets' && method === 'GET') {
      return this.json(res, 200, {
        secrets: SecretKey.options.map((key) => ({ key, set: this.secrets.has(key) })),
      });
    }
    if ((m = /^\/secrets\/([\w.]+)$/.exec(api)) && (method === 'PUT' || method === 'DELETE')) {
      const key = SecretKey.safeParse(m[1]);
      if (!key.success) return this.err(res, 404, 'not_found', 'Unknown secret.');
      if (method === 'PUT') this.secrets.add(key.data);
      else this.secrets.delete(key.data);
      return method === 'PUT' ? this.json(res, 200, { key: key.data, set: true }) : this.json(res, 200, { ok: true });
    }
    if (api === '/approvals' && method === 'GET') {
      const state = url.searchParams.get('state');
      const list = [...this.approvals.values()]
        .filter((a) => !state || a.state === state)
        .sort((a, b) => b.created_at - a.created_at);
      return this.json(res, 200, { approvals: list });
    }
    if ((m = /^\/approvals\/([\w-]+)$/.exec(api)) && method === 'GET') {
      const a = this.approvals.get(m[1]!);
      if (!a) return this.err(res, 404, 'not_found', 'No such approval.');
      return this.json(res, 200, { approval: a });
    }
    if ((m = /^\/approvals\/([\w-]+)$/.exec(api)) && method === 'POST') {
      const a = this.approvals.get(m[1]!);
      if (!a) return this.err(res, 404, 'not_found', 'No such approval.');
      if (a.state !== 'pending') return this.err(res, 409, 'already_decided', 'This approval was already decided.');
      a.state = b.decision === 'approve' ? 'approved' : 'rejected';
      a.decided_at = Date.now();
      if (typeof b.note === 'string') a.note = b.note;
      this.emit('approval.decided', { approval: a });
      const run = a.run_id ? this.runs.get(a.run_id) : undefined;
      run?.approvalResolve?.({ approved: a.state === 'approved', ...(a.note ? { note: a.note } : {}) });
      return this.json(res, 200, { approval: a });
    }
    if (api === '/search' && method === 'GET') return this.search(res, url);
    // Tool icons for the trace: without this the query fails and every trace that mounts asks again.
    if (api === '/tools/icons' && method === 'GET') return this.json(res, 200, { icons: {} });

    // ---- attachments ----
    if (api === '/attachments' && method === 'POST') return this.upload(req, res);
    if ((m = /^\/attachments\/([a-f0-9]{64})(\/thumb)?$/.exec(api)) && method === 'GET') {
      const a = this.attachments.get(m[1]!);
      if (!a) return this.err(res, 404, 'not_found', 'No such attachment.');
      res.writeHead(200, { 'content-type': a.meta.mime, 'cache-control': 'private, max-age=31536000' });
      return void res.end(a.bytes);
    }

    // ---- speech and meetings ----
    if (api === '/speech/transcribe' && method === 'POST') {
      if (!raw || raw.length === 0) return this.err(res, 400, 'empty_audio', 'No audio received.');
      if (!/^audio\/(webm|ogg|wav|mp4)$/.test(ctype ?? ''))
        return this.err(res, 415, 'unsupported_media', `Unsupported ${ctype}`);
      await sleep(120);
      return this.json(res, 200, {
        text: 'Remind me to call Ada tomorrow at four',
        segments: [{ start_ms: 0, end_ms: 1800, text: 'Remind me to call Ada tomorrow at four' }],
        language: 'en',
        duration_ms: 1800,
      });
    }
    if (api === '/meetings' && method === 'POST') {
      const id = `mtg_${randomUUID().slice(0, 8)}`;
      const tid = this.nextThreadId++;
      const now = Date.now();
      const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim() : null;
      this.threads.set(tid, {
        id: tid,
        kind: 'meeting',
        title: title ?? 'Meeting notes',
        parent_thread_id: null,
        parent_node_id: null,
        card_id: null,
        hidden: false,
        last_read_node_id: null,
        latest_node_id: null,
        slot_hint: 2,
        running: false,
        created_at: now,
        updated_at: now,
      });
      this.meetings.set(id, {
        id,
        thread_id: tid,
        started_at: now,
        chunks: 0,
        title,
        calendar_event_id: typeof b.calendar_event_id === 'string' ? b.calendar_event_id : null,
      });
      this.emit('thread.updated', { thread: this.thread(tid) });
      return this.json(res, 201, {
        id,
        title,
        mode: (b.mode as string) ?? 'in_person',
        thread_id: tid,
        audio_attachment_id: null,
        started_at: now,
        ended_at: null,
        summary: null,
      });
    }
    if ((m = /^\/meetings\/([\w-]+)\/audio$/.exec(api)) && method === 'POST') {
      const mt = this.meetings.get(m[1]!);
      if (!mt) return this.err(res, 404, 'not_found', 'No such meeting.');
      mt.chunks += 1;
      return this.json(res, 200, { seq: Number(url.searchParams.get('seq') ?? 0) });
    }
    if ((m = /^\/meetings\/([\w-]+)\/end$/.exec(api)) && method === 'POST') {
      const mt = this.meetings.get(m[1]!);
      if (!mt) return this.err(res, 404, 'not_found', 'No such meeting.');
      const now = Date.now();
      return this.json(res, 200, {
        meeting: {
          id: mt.id,
          title: 'Meeting notes',
          mode: 'in_person',
          thread_id: mt.thread_id,
          audio_attachment_id: null,
          started_at: mt.started_at,
          ended_at: now,
          summary: null,
        },
        summary_run_id: null,
      });
    }

    // ---- quick menu ----
    if (api === '/memory/items' && method === 'POST') {
      const now = Date.now();
      return this.json(res, 201, {
        id: `mem_${randomUUID().slice(0, 8)}`,
        text: String(b.text),
        tags: (b.tags as string[]) ?? [],
        entity_ids: [],
        importance: 0.5,
        source_node_ids: [],
        superseded_by: null,
        retired_at: null,
        retire_reason: null,
        created_by: 'user',
        created_at: now,
        updated_at: now,
      });
    }
    if (api === '/system/remote' && method === 'GET') return this.json(res, 200, this.remote);
    if (api === '/system/remote' && method === 'POST') {
      this.remote = {
        ...this.remote,
        on: !!b.on,
        tailscale: b.on ? 'running' : 'stopped',
        url: b.on ? 'https://box.tail1234.ts.net' : null,
      };
      return this.json(res, 200, this.remote);
    }
    if (api === '/ambient' && method === 'POST')
      return this.json(res, 200, { state: (b.state as string) ?? 'idle', theme: null, until: null });

    return this.err(res, 404, 'not_found', `No mock for ${method} ${api}`);
  }

  remote = MockBackend.remoteOff();

  static remoteOff() {
    return {
      on: false,
      tailscale: 'stopped' as string,
      url: null as string | null,
      login_url: null,
      lan_url: 'https://opentruffle.local:7443',
    };
  }

  async send(res: ServerResponse, threadId: number, b: Record<string, unknown>): Promise<void> {
    if (!this.threads.has(threadId)) return this.err(res, 404, 'not_found', 'No such thread.');
    const text = String(b.text ?? '');
    const mode = (b.mode as string) ?? 'send';
    const ids = (b.attachment_ids as string[]) ?? [];
    const atts = ids.map((id) => this.attachments.get(id)?.meta).filter((x): x is AttachmentMeta => !!x);
    const active = this.activeRun.get(threadId);
    const user = this.addNode({
      thread_id: threadId,
      role: 'user',
      kind: 'message',
      content: text,
      reply_to: typeof b.reply_to === 'number' ? b.reply_to : null,
      data: { mode, ...(b.voice ? { voice: true } : {}) },
      ...(atts.length ? { attachments: atts } : {}),
    });
    this.touchThread(threadId);
    if (active && (mode === 'steer' || mode === 'queue')) {
      if (mode === 'steer') active.steer.push(text);
      else active.queue.push(text);
      return this.json(res, 202, { node_id: user.id, run_id: active.id });
    }
    if (active) {
      active.queue.push(text);
      return this.json(res, 202, { node_id: user.id, run_id: active.id });
    }
    const run = await this.startRun(threadId, text);
    return this.json(res, 202, { node_id: user.id, run_id: run.id });
  }

  search(res: ServerResponse, url: URL): void {
    const q = (url.searchParams.get('q') ?? '').trim();
    const thread = url.searchParams.get('thread');
    const limit = Number(url.searchParams.get('limit') ?? 20);
    if (!q) {
      this.err(res, 400, 'bad_request', 'q is required');
      return;
    }
    const needle = q.toLowerCase();
    const hits: SearchHit[] = [];
    for (const n of [...this.nodes].reverse()) {
      if (n.kind !== 'message' || (thread !== null && n.thread_id !== Number(thread))) continue;
      const t = this.threads.get(n.thread_id);
      if (!t || t.kind === 'bulletin' || t.kind === 'system') continue;
      const i = n.content.toLowerCase().indexOf(needle);
      if (i < 0) continue;
      const start = Math.max(0, i - 40);
      const end = Math.min(n.content.length, i + needle.length + 60);
      const snippet = `${start > 0 ? '…' : ''}${escapeHtml(n.content.slice(start, i))}<mark>${escapeHtml(n.content.slice(i, i + needle.length))}</mark>${escapeHtml(n.content.slice(i + needle.length, end))}${end < n.content.length ? '…' : ''}`;
      hits.push({
        node_id: n.id,
        thread_id: n.thread_id,
        thread_title: t.title,
        role: n.role,
        kind: n.kind,
        snippet,
        rank: -hits.length,
        created_at: n.created_at,
      });
      if (hits.length >= limit) break;
    }
    this.json(res, 200, { hits });
  }

  async upload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const request = new Request('http://mock/upload', {
      method: 'POST',
      headers: req.headers as Record<string, string>,
      body: Readable.toWeb(req) as ReadableStream,
      duplex: 'half',
    } as RequestInit);
    const form = await request.formData();
    const out: AttachmentMeta[] = [];
    for (const [field, v] of form.entries()) {
      if (field !== 'file' || typeof v === 'string') continue;
      const bytes = Buffer.from(await v.arrayBuffer());
      const id = createHash('sha256').update(bytes).digest('hex');
      const meta: AttachmentMeta = {
        id,
        mime: v.type || 'application/octet-stream',
        bytes: bytes.length,
        filename: v.name || null,
        caption: null,
        thumb_id: v.type.startsWith('image/') ? id : null,
        created_at: Date.now(),
      };
      this.attachments.set(id, { meta, bytes });
      out.push(meta);
    }
    this.requests.push({
      method: 'POST',
      path: '/api/attachments',
      body: out.map((a) => a.filename),
      contentType: 'multipart/form-data',
    });
    if (out.length === 0) return this.err(res, 400, 'no_files', 'Attach at least one file in a "file" part.');
    await sleep(80);
    this.json(res, 201, { attachments: out });
  }

  events$(req: IncomingMessage, res: ServerResponse, url: URL): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 300\n\n');
    const last = req.headers['last-event-id'] ?? url.searchParams.get('since');
    if (last !== undefined && last !== null && last !== '') {
      for (const e of this.events) {
        if (e.seq > Number(last)) res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e.payload)}\n\n`);
      }
    }
    this.sse.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      this.sse.delete(res);
    });
  }

  async control(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const raw = await this.readBody(req);
    const b = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
    switch (path) {
      case '/__mock/reset':
        this.reset();
        if (typeof b.tokenMs === 'number') this.tokenMs = b.tokenMs;
        if (b.setupComplete === false) this.setupComplete = false;
        return this.json(res, 200, { ok: true });
      case '/__mock/emit':
        this.emit(String(b.type), b.payload, b.persist !== false);
        return this.json(res, 200, { ok: true, seq: this.seq });
      case '/__mock/drop-sse':
        for (const r of this.sse) r.destroy();
        this.sse.clear();
        return this.json(res, 200, { ok: true });
      case '/__mock/expire-sessions':
        this.sessions.clear();
        return this.json(res, 200, { ok: true });
      case '/__mock/config':
        if (typeof b.tokenMs === 'number') this.tokenMs = b.tokenMs;
        return this.json(res, 200, { ok: true });
      case '/__mock/requests':
        return this.json(res, 200, { requests: this.requests });
      case '/__mock/state':
        return this.json(res, 200, {
          sse: this.sse.size,
          seq: this.seq,
          activeRuns: [...this.activeRun.keys()],
          meetings: [...this.meetings.values()],
        });
      default:
        return this.err(res, 404, 'not_found', path);
    }
  }

  serveStatic(res: ServerResponse, path: string): void {
    const dir = this.opts.staticDir;
    if (!dir) {
      this.err(res, 404, 'not_found', 'No static directory configured.');
      return;
    }
    const safe = normalize(decodeURIComponent(path)).replace(/^(\.\.[/\\])+/, '');
    let file = join(dir, safe);
    if (!file.startsWith(dir) || !existsSync(file) || statSync(file).isDirectory()) {
      // Like the box (server static.ts): a missing file of a static type is a 404; other dotted
      // paths are client routes ending in an id (`/settings/apps/com.slack`).
      if (extname(safe) && extname(safe) !== '.html' && extname(safe).toLowerCase() in MIME) {
        this.err(res, 404, 'not_found', path);
        return;
      }
      file = join(dir, 'index.html');
    }
    const type = MIME[extname(file)] ?? 'application/octet-stream';
    const immutable = safe.startsWith('/assets/');
    res.writeHead(200, {
      'content-type': type,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(safe === '/sw.js' ? { 'service-worker-allowed': '/' } : {}),
    });
    res.end(readFileSync(file));
  }
}

export async function startMockBackend(opts: MockOptions = {}): Promise<MockBackend> {
  const m = new MockBackend(opts);
  await m.listen();
  return m;
}
