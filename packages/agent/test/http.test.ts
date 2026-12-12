import { nullLogger } from '@opentruffle/kernel';
import { type AttachmentMeta, type Node, OtConfig, THREAD_IDS, type Thread } from '@opentruffle/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { blobServePolicy, http, parsePages } from '../src/index.js';
import { highlight } from '../src/search.js';
import { type Harness, harness, makeDocx, makePdf } from './helpers.js';

let h: Harness | undefined;
let app: Hono;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function setup(o: Parameters<typeof harness>[0] = {}) {
  h = await harness(o);
  app = http({
    db: h.db,
    bus: h.bus,
    jobs: h.jobs,
    clock: h.clock,
    log: nullLogger,
    settings: h.settings,
    config: OtConfig.parse({}),
    chat: h.chat,
    blobsDir: h.blobsDir,
  });
  return h;
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('agent HTTP routes', () => {
  it('shares one agent per bus between createAgent and http', async () => {
    await setup();
    const res = await app.request('/threads');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { threads: Thread[] };
    expect(body.threads.map((t) => t.kind)).toEqual(['main']);
    const all = (await (await app.request('/threads?include_hidden=true')).json()) as { threads: Thread[] };
    expect(all.threads.map((t) => t.kind).sort()).toEqual(['bulletin', 'main', 'private', 'system']);
  });

  it('sends a message (202), pages nodes, reads a node, marks read', async () => {
    const h = await setup();
    const res = await app.request('/threads/0/messages', json({ text: 'hello http' }));
    expect(res.status).toBe(202);
    const { node_id, run_id } = (await res.json()) as { node_id: number; run_id: string };
    await h.agent.waitRun(run_id, { timeoutMs: 5000 });
    const page = (await (await app.request('/threads/0/nodes?limit=2')).json()) as { nodes: Node[]; has_more: boolean };
    expect(page.nodes.map((n) => n.kind)).toEqual(['thinking', 'message']);
    expect(page.has_more).toBe(true);
    const older = (await (await app.request(`/threads/0/nodes?before=${page.nodes[0]!.id}`)).json()) as {
      nodes: Node[];
    };
    expect(older.nodes.map((n) => n.id)).toEqual([node_id]);
    const node = (await (await app.request(`/nodes/${node_id}`)).json()) as { node: Node };
    expect(node.node.content).toBe('hello http');
    expect((await app.request('/nodes/999999')).status).toBe(404);
    expect(h.agent.threads.require(0).unread_count).toBe(1);
    const read = (await (await app.request('/threads/0/read', json({}))).json()) as { thread: Thread };
    expect(read.thread.unread_count).toBe(0);
    // validation errors
    const bad = await app.request('/threads/0/messages', json({ text: 5 }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('invalid_body');
    expect((await app.request('/threads/12345/messages', json({ text: 'x' }))).status).toBe(404);
    const badAtt = await app.request('/threads/0/messages', json({ text: 'x', attachment_ids: ['a'.repeat(64)] }));
    expect(badAtt.status).toBe(400);
  });

  it('creates, renames, hides and restores side threads', async () => {
    const h = await setup();
    const created = await app.request('/threads', json({ kind: 'side', title: 'Trip' }));
    expect(created.status).toBe(201);
    const { thread } = (await created.json()) as { thread: Thread };
    expect(thread).toMatchObject({ kind: 'side', title: 'Trip', hidden: false });
    const renamed = await app.request(`/threads/${thread.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Porto trip' }),
    });
    expect(((await renamed.json()) as { thread: Thread }).thread.title).toBe('Porto trip');
    const hidden = (await (await app.request(`/threads/${thread.id}/hide`, { method: 'POST' })).json()) as {
      thread: Thread;
    };
    expect(hidden.thread.hidden).toBe(true);
    expect(h.agent.threads.list().map((t) => t.id)).not.toContain(thread.id);
    await app.request(`/threads/${thread.id}/restore`, { method: 'POST' });
    expect(h.agent.threads.list().map((t) => t.id)).toContain(thread.id);
    expect((await app.request('/threads/0/hide', { method: 'POST' })).status).toBe(400);
    expect(h.agent.findThread({ kind: 'side' })?.id).toBe(thread.id);
  });

  it('decides approvals (404 unknown, 409 twice)', async () => {
    const h = await setup({ settings: { global_permission: 'read_write' } });
    const res = await h.agent.callTool(
      'tool_create',
      { name: 'x', description: 'x', schema: {}, code: '' },
      { runId: 'r', threadId: 0, trigger: 'user' },
    );
    // tool_create is not registered in this package: unknown tools are errors, not approvals
    expect(res).toMatchObject({ isError: true });
    const a = h.agent.approvals.create('appr1', { tool: 'x.y.z', args: {}, reason: 'test' }, { threadId: 0 });
    const ok = await app.request('/approvals/appr1', json({ decision: 'reject', note: 'no' }));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { approval: { state: string; note: string } }).approval).toMatchObject({
      state: 'rejected',
      note: 'no',
    });
    expect((await app.request('/approvals/appr1', json({ decision: 'approve' }))).status).toBe(409);
    expect((await app.request('/approvals/nope', json({ decision: 'approve' }))).status).toBe(404);
    expect(a.id).toBe('appr1');
  });

  it('lists and reads approvals (GET /approvals, GET /approvals/:id)', async () => {
    const h = await setup();
    h.agent.approvals.create('ap1', { tool: 'a.b.c', args: { x: 1 }, reason: 'first' }, { threadId: 0 });
    h.clock.advance(10);
    h.agent.approvals.create('ap2', { tool: 'a.b.d', args: {}, reason: 'second' }, { threadId: 0, runId: 'run9' });
    h.agent.decideApproval('ap1', 'reject', 'not now');
    const all = (await (await app.request('/approvals')).json()) as { approvals: { id: string; state: string }[] };
    expect(all.approvals.map((a) => a.id)).toEqual(['ap2', 'ap1']);
    const pending = (await (await app.request('/approvals?state=pending')).json()) as { approvals: { id: string }[] };
    expect(pending.approvals.map((a) => a.id)).toEqual(['ap2']);
    const byRun = (await (await app.request('/approvals?run_id=run9&limit=1')).json()) as {
      approvals: { id: string }[];
    };
    expect(byRun.approvals.map((a) => a.id)).toEqual(['ap2']);
    const one = (await (await app.request('/approvals/ap1')).json()) as {
      approval: { state: string; note: string; args: unknown };
    };
    expect(one.approval).toMatchObject({ state: 'rejected', note: 'not now' });
    expect((await app.request('/approvals/missing')).status).toBe(404);
    expect((await app.request('/approvals?state=bogus')).status).toBe(400);
  });

  it('reads a run (GET /runs/:id)', async () => {
    const h = await setup();
    const { runId } = await h.agent.send(0, { text: 'hi there' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const res = await app.request(`/runs/${runId}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { run: { id: string; status: string; thread_id: number } }).run).toMatchObject({
      id: runId,
      status: 'ok',
      thread_id: 0,
    });
    expect((await app.request('/runs/nope')).status).toBe(404);
    expect(h.agent.getThread(0)?.kind).toBe('main');
    expect(h.agent.getThread(424242)).toBeUndefined();
  });

  it('stores files without buffering them (AttachmentWriter.putFile)', async () => {
    const h = await setup();
    const { mkdtempSync, writeFileSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'ot-putfile-'));
    const src = join(dir, 'rec.ogg');
    writeFileSync(src, Buffer.from('OggS fake recording'));
    const meta = await h.agent.attachments.putFile(src, {
      mime: 'audio/ogg',
      filename: 'meeting.ogg',
      caption: 'Standup',
      move: true,
    });
    expect(meta).toMatchObject({ mime: 'audio/ogg', filename: 'meeting.ogg', caption: 'Standup', bytes: 19 });
    expect(existsSync(src)).toBe(false);
    expect(h.agent.attachments.read(meta.id)?.toString()).toBe('OggS fake recording');
    const res = await app.request(`/attachments/${meta.id}`);
    expect(res.status).toBe(200);
  });

  it('interrupts and resets threads', async () => {
    const h = await setup();
    const r = await app.request('/threads/0/interrupt', { method: 'POST' });
    expect(await r.json()).toEqual({ ok: true });
    const { runId } = await h.agent.send(0, { text: 'remember 1234' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const soft = await app.request('/threads/0/reset', json({}));
    expect(soft.status).toBe(200);
    expect(h.agent.threads.state(0).reset_node_id).not.toBeNull();
    const hard = await app.request('/threads/0/reset', json({ hard: true }));
    expect(hard.status).toBe(200);
    expect(h.agent.nodes.page(0, {}).nodes).toHaveLength(0);
  });
});

describe('search (C13)', () => {
  it('finds messages across threads with escaped <mark> snippets', async () => {
    const h = await setup();
    const side = h.agent.createThread({ kind: 'side', title: 'Recipes' });
    h.agent.appendNode(side.id, { role: 'user', kind: 'message', content: 'Use <b>fresh</b> basil & tomatoes' });
    h.agent.appendNode(0, { role: 'user', kind: 'message', content: 'Basil grows well on balconies' });
    h.agent.appendNode(0, {
      role: 'tool',
      kind: 'tool_result',
      content: 'basil in a tool result',
      data: { tool_call_id: 'x', name: 't' },
    });
    const res = (await (await app.request('/search?q=basil')).json()) as {
      hits: { thread_id: number; snippet: string; thread_title: string | null }[];
    };
    expect(res.hits).toHaveLength(2);
    const recipe = res.hits.find((x) => x.thread_id === side.id)!;
    expect(recipe.thread_title).toBe('Recipes');
    expect(recipe.snippet).toBe('Use &lt;b&gt;fresh&lt;/b&gt; <mark>basil</mark> &amp; tomatoes');
    const scoped = (await (await app.request(`/search?q=basil&thread=${side.id}`)).json()) as { hits: unknown[] };
    expect(scoped.hits).toHaveLength(1);
    const prefix = (await (await app.request('/search?q=balcon')).json()) as { hits: unknown[] };
    expect(prefix.hits).toHaveLength(1);
    const syntax = await app.request(`/search?q=${encodeURIComponent('"basil OR AND (')}`);
    expect(syntax.status).toBe(200);
    expect((await app.request('/search')).status).toBe(400);
    expect(highlight('a\u0001b\u0002<')).toBe('a<mark>b</mark>&lt;');
    // history_search exposes the same index to the model, with anchors
    const tool = await h.agent.callTool(
      'history_search',
      { query: 'basil' },
      { runId: 'r', threadId: 0, trigger: 'user' },
    );
    expect('content' in tool && tool.content).toMatch(/\[n:\d+\] \(Recipes, thread \d+/);
  });
});

describe('parsePages', () => {
  it('parses ranges and clamps huge ones without iterating them', () => {
    expect(parsePages(undefined, 3)).toEqual([1, 2, 3]);
    expect(parsePages('3-1, 5', 4)).toEqual([1, 2, 3]);
    const t0 = performance.now();
    expect(parsePages('1-99999999999', 3)).toEqual([1, 2, 3]);
    expect(parsePages('99999999990-99999999999', 3)).toEqual([]);
    // Iterating those ranges would take minutes; the bound only has to tell that apart from a
    // clamp, with room for a busy machine (a GC pause or a descheduled worker).
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(() => parsePages('x', 3)).toThrow(/invalid page range/);
  });

  it('serves blobs by an allowlist', () => {
    expect(blobServePolicy('text/html').contentType).toBe('text/plain; charset=utf-8');
    expect(blobServePolicy('application/pdf')).toMatchObject({ inline: true });
    expect(blobServePolicy('application/x-msdownload')).toMatchObject({ inline: false });
  });
});

describe('attachments (C11)', () => {
  async function upload(files: { name: string; type: string; bytes: Uint8Array }[]) {
    const form = new FormData();
    for (const f of files) form.append('file', new File([f.bytes], f.name, { type: f.type }));
    return app.request('/attachments', { method: 'POST', body: form });
  }

  it('stores uploads content-addressed and extracts text from text, PDF and DOCX', async () => {
    const h = await setup();
    const res = await upload([
      { name: 'notes.txt', type: 'text/plain', bytes: new TextEncoder().encode('plain notes here') },
      {
        name: 'report.pdf',
        type: 'application/pdf',
        bytes: makePdf(['Quarterly report page one', 'Second page text']),
      },
      { name: 'letter.docx', type: '', bytes: makeDocx(['Dear Ana,', 'See you Friday.']) },
      { name: 'pic.png', type: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
    ]);
    expect(res.status).toBe(201);
    const { attachments } = (await res.json()) as { attachments: AttachmentMeta[] };
    expect(attachments.map((a) => a.mime)).toEqual([
      'text/plain',
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/png',
    ]);
    const [txt, pdf, docx, png] = attachments as [AttachmentMeta, AttachmentMeta, AttachmentMeta, AttachmentMeta];
    expect(txt.id).toMatch(/^[0-9a-f]{64}$/);
    expect(h.agent.attachments.extractedText(txt.id)?.text).toBe('plain notes here');
    expect(h.agent.attachments.extractedText(pdf.id)).toMatchObject({ pages: 2 });
    expect(h.agent.attachments.extractedText(pdf.id)?.text).toContain('Quarterly report page one');
    expect(h.agent.attachments.extractedText(docx.id)?.text).toBe('Dear Ana,\n\nSee you Friday.');

    const blob = await app.request(`/attachments/${txt.id}`);
    expect(blob.status).toBe(200);
    expect(blob.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await blob.text()).toBe('plain notes here');
    expect((await app.request(`/attachments/${png.id}/thumb`)).status).toBe(200);
    expect((await app.request(`/attachments/${txt.id}/thumb`)).status).toBe(404);
    expect((await app.request(`/attachments/${'0'.repeat(64)}`)).status).toBe(404);
    expect((await app.request('/attachments', { method: 'POST', body: new FormData() })).status).toBe(400);

    // tools
    const ctx = { runId: 'r', threadId: 0, trigger: 'user' as const };
    const page2 = await h.agent.callTool('doc_extract', { id: pdf.id, pages: '2' }, ctx);
    expect('content' in page2 && page2.content).toContain('Second page text');
    expect('content' in page2 && page2.content).not.toContain('Quarterly');
    const read = await h.agent.callTool('attachment_read', { id: docx.id }, ctx);
    expect('content' in read && read.content).toContain('See you Friday.');
    const img = await h.agent.callTool('attachment_read', { id: png.id }, ctx);
    expect('content' in img && img.content).toMatch(/Image attachment/);
    const bad = await h.agent.callTool('doc_extract', { id: png.id }, ctx);
    expect(bad).toMatchObject({ isError: true });

    // attachments are rendered into the user message: text inline, images as image parts
    const { runId } = await h.agent.send(0, { text: 'read these', attachment_ids: [pdf.id, png.id] });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const user = h.mock.requests.at(-1)!.body.messages.at(-1)!;
    const parts = user.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(parts[0]!.text).toContain('<attachment id="');
    expect(parts[0]!.text).toContain('Quarterly report page one');
    expect(parts[1]!.image_url!.url).toMatch(/^data:image\/png;base64,/);
  });

  it('indexes extracted documents and queues image captions', async () => {
    const indexed: { owner: { type: string; id: string }; text: string }[] = [];
    const h = await setup({
      retriever: { search: async () => [], index: (owner, text) => void indexed.push({ owner, text }) },
    });
    const res = await upload([
      { name: 'report.pdf', type: 'application/pdf', bytes: makePdf(['Quarterly report page one']) },
      { name: 'pic.png', type: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]) },
    ]);
    const [pdf, png] = ((await res.json()) as { attachments: AttachmentMeta[] }).attachments as [
      AttachmentMeta,
      AttachmentMeta,
    ];
    expect(indexed).toHaveLength(1);
    expect(indexed[0]!.owner).toEqual({ type: 'document', id: pdf.id });
    expect(indexed[0]!.text).toContain('report.pdf');
    expect(indexed[0]!.text).toContain('Quarterly report page one');
    const jobs = h.jobs.list({ type: 'memory.caption' });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toEqual({ attachment_id: png.id });
    // re-uploading the same image does not queue a second caption job
    await upload([{ name: 'pic.png', type: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]) }]);
    expect(h.jobs.list({ type: 'memory.caption' })).toHaveLength(1);
  });

  it('never serves active content inline from the app origin', async () => {
    await setup();
    const res = await upload([
      { name: 'evil.html', type: 'text/html', bytes: new TextEncoder().encode('<script>alert(1)</script>') },
      { name: 'evil.svg', type: 'image/svg+xml', bytes: new TextEncoder().encode('<svg onload="alert(1)"/>') },
      { name: 'blob.bin', type: 'application/x-whatever', bytes: new Uint8Array([1, 2, 3]) },
      { name: 'pic.png', type: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7]) },
    ]);
    const [html, svg, bin, png] = ((await res.json()) as { attachments: AttachmentMeta[] }).attachments as [
      AttachmentMeta,
      AttachmentMeta,
      AttachmentMeta,
      AttachmentMeta,
    ];
    for (const a of [html, svg]) {
      const r = await app.request(`/attachments/${a.id}`);
      expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(r.headers.get('content-security-policy')).toMatch(/sandbox/);
    }
    const b = await app.request(`/attachments/${bin.id}`);
    expect(b.headers.get('content-type')).toBe('application/octet-stream');
    expect(b.headers.get('content-disposition')).toMatch(/^attachment/);
    const p = await app.request(`/attachments/${png.id}`);
    expect(p.headers.get('content-type')).toBe('image/png');
    expect(p.headers.get('content-disposition')).toMatch(/^inline/);
    expect(p.headers.get('content-security-policy')).toMatch(/sandbox/);
  });
});

describe('run event stream', () => {
  it('streams a run’s events as SSE and ends at a terminal status', async () => {
    const h = await setup({ tokensPerSecond: 200 });
    const runId = await h.agent.startRun(THREAD_IDS.main, 'api', [
      { role: 'user', kind: 'message', content: 'stream me' },
    ]);
    const res = await app.request(`/runs/${runId}/events`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const text = await res.text();
    const events = [...text.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
    expect(events[0]).toBe('run.status');
    expect(events).toContain('node.delta');
    expect(events).toContain('node.completed');
    expect(events.at(-1)).toBe('run.status');
    expect(text).toContain('"status":"ok"');
    expect((await app.request('/runs/nope/events')).status).toBe(404);
  });
});
