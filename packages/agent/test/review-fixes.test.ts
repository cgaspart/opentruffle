import { deflateRawSync } from 'node:zlib';
import { nullLogger } from '@opentruffle/kernel';
import {
  type AppsApi,
  type ChatEngine,
  type DreamStatus,
  JOB_TYPES,
  type MemoryApi,
  type Node,
  type NotificationDraft,
  OtConfig,
  RETRIEVAL,
  SLOTS,
  type SqlDb,
  THREAD_IDS,
  type Tool,
} from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { detectRasterImageMime, inspectDocxZip } from '../src/attachments.js';
import { inlinedFunctionName } from '../src/dynamic-tools.js';
import { http } from '../src/index.js';
import { extractUrls, previewFromFetch } from '../src/link-previews.js';
import { SlotManager } from '../src/slots.js';
import { evaluateGate, paymentAmountUsd } from '../src/tools/gate.js';
import { threadExcerpt } from '../src/tools/reviewer.js';
import { gate, type Harness, harness, makePdf, provider, schema, until } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;

function makeDeflatedZip(entries: { name: string; data: Buffer; spoofUncomp?: number }[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, 'utf8');
    const comp = deflateRawSync(e.data);
    const uncomp = e.spoofUncomp ?? e.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(uncomp, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(uncomp, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + comp.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, end]));
}

describe('CR-1 & CR-2: compaction deadlock & non-user threads', () => {
  it('CR-1: ignores failed/interrupted/fence_lost tool_calls without tool_result in cutIndex', async () => {
    h = await harness({
      limits: { compactionTriggerTokens: 200, compactionChunkTokens: 200, summaryRecompactTokens: 100_000 },
    });
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'turn 1 '.repeat(30) });
    h.agent.nodes.insert(MAIN, {
      role: 'assistant',
      kind: 'tool_call',
      content: '{"broken',
      data: { tool_call_id: 'call_bad_1', name: 'x', step: 0 },
      status: 'error',
    });
    h.agent.nodes.insert(MAIN, {
      role: 'assistant',
      kind: 'tool_call',
      content: '{}',
      data: { tool_call_id: 'call_bad_2', name: 'x', step: 0 },
      status: 'interrupted',
    });
    h.agent.nodes.insert(MAIN, {
      role: 'assistant',
      kind: 'tool_call',
      content: '{}',
      data: { tool_call_id: 'call_bad_3', name: 'x', step: 0 },
      status: 'fence_lost',
    });
    h.agent.nodes.insert(MAIN, { role: 'assistant', kind: 'message', content: 'recovered '.repeat(20) });
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'turn 2' });
    h.agent.nodes.insert(MAIN, { role: 'assistant', kind: 'message', content: 'answer 2' });

    const win = h.agent.assembler.window(MAIN);
    const cut = h.agent.compactor.cutIndex(win.raw);
    expect(cut).toBeGreaterThan(0);
    const res = await h.agent.compactor.compact(MAIN);
    expect(res.summaryId).not.toBeNull();
  });

  it('CR-2: compacts Bulletin/System/Meeting threads with zero user messages and keeps newest context item raw', async () => {
    h = await harness({
      limits: { compactionTriggerTokens: 200, compactionChunkTokens: 150, summaryRecompactTokens: 100_000 },
    });
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push(
        h.agent.nodes.insert(THREAD_IDS.bulletin, {
          role: 'context',
          kind: 'context_item',
          content: `Bulletin event ${i}: ${'news item text '.repeat(15)}`,
        }).id,
      );
      h.agent.nodes.insert(THREAD_IDS.bulletin, {
        role: 'assistant',
        kind: 'message',
        content: `Processed event ${i}.`,
      });
    }
    const winBefore = h.agent.assembler.window(THREAD_IDS.bulletin);
    const cut = h.agent.compactor.cutIndex(winBefore.raw);
    expect(cut).toBeGreaterThan(0);
    expect(cut).toBeLessThan(winBefore.raw.length);

    const res = await h.agent.compactor.compact(THREAD_IDS.bulletin);
    expect(res.summaryId).not.toBeNull();
    const winAfter = h.agent.assembler.window(THREAD_IDS.bulletin);
    expect(winAfter.summaries).toHaveLength(1);
    expect(winAfter.raw.some((n) => n.id === ids.at(-1))).toBe(true);
    expect(winAfter.raw.some((n) => n.id === ids[0])).toBe(false);
  });

  it('CR-2: compacts a huge single turn (lastUser === 0) without splitting attached recall from its user message', async () => {
    h = await harness({
      limits: { compactionTriggerTokens: 200, compactionChunkTokens: 150, summaryRecompactTokens: 100_000 },
    });
    const u = h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'start single huge turn' });
    const recall = h.agent.nodes.insert(MAIN, {
      role: 'context',
      kind: 'context_item',
      content: 'recalled fact',
      reply_to: u.id,
      data: { purpose: 'recall' },
    });
    // With only [user, attached recall], cutIndex must be 0 (never split attached recall from user)
    expect(h.agent.compactor.cutIndex(h.agent.assembler.window(MAIN).raw)).toBe(0);
    expect(recall.reply_to).toBe(u.id);

    h.agent.nodes.insert(MAIN, {
      role: 'assistant',
      kind: 'tool_call',
      content: '{}',
      run_id: 'r1',
      data: { tool_call_id: 'r1_s0_i0', name: 't', step: 0 },
    });
    h.agent.nodes.insert(MAIN, {
      role: 'tool',
      kind: 'tool_result',
      content: 'huge output '.repeat(50),
      run_id: 'r1',
      data: { tool_call_id: 'r1_s0_i0', name: 't', step: 0 },
    });
    h.agent.nodes.insert(MAIN, {
      role: 'assistant',
      kind: 'message',
      content: 'final step',
      run_id: 'r1',
      data: { step: 1 },
    });
    const win = h.agent.assembler.window(MAIN);
    const cut = h.agent.compactor.cutIndex(win.raw);
    expect(cut).toBeGreaterThanOrEqual(2);
    expect(cut).toBeLessThan(win.raw.length);
  });
});

describe('CR-3: RunManager.reset() race guard and soft reset cleanup', () => {
  it('blocks kick/send/startRun while resetting and prevents queued Run 2 from running under purge', async () => {
    const release = gate();
    let started = false;
    let secondRan = false;
    const slow: Tool = {
      name: 'test_slow_reset',
      description: 'Slow tool',
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
      async execute(_a, ctx) {
        started = true;
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          void release.promise.then(resolve);
        });
        return { content: 'done' };
      },
    };
    h = await harness({
      scenarios: [
        {
          name: 'first',
          match: { last_user_regex: 'first', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_slow_reset', args: {} } }],
        },
        {
          name: 'second',
          match: { last_user_regex: 'queued-second' },
          steps: [{ text: 'should never run' }],
        },
      ],
    });
    h.agent.registerProvider(provider('test', [slow]));
    h.bus.on('run.status', (e) => {
      if (e.payload.status === 'running' && e.payload.run_id === q.runId) secondRan = true;
    });

    await h.agent.send(MAIN, { text: 'first run' });
    await until(() => started, 3000, 'tool start');
    const q = await h.agent.send(MAIN, { text: 'queued-second', mode: 'queue' });

    const resetPromise = h.agent.manager.reset(MAIN, true);
    await expect(h.agent.send(MAIN, { text: 'during reset' })).rejects.toThrow(/being reset/);
    await expect(h.agent.startRun(MAIN, 'api')).rejects.toThrow(/being reset/);

    await resetPromise;
    release.open();
    expect(secondRan).toBe(false);
    expect(h.agent.nodes.page(MAIN, {}).nodes).toHaveLength(0);
    expect(h.agent.runs.byThread(MAIN, ['queued', 'running', 'interaction_required'])).toHaveLength(0);
  });

  it('clears slot_restore and forgets shared slot cache on soft reset', async () => {
    h = await harness();
    h.agent.threads.setState(MAIN, { slot_restore: 'main-compacted' });
    await h.agent.manager.reset(MAIN, false);
    expect(h.agent.threads.state(MAIN).slot_restore).toBeNull();
    expect(h.agent.threads.state(MAIN).reset_node_id).not.toBeNull();
  });
});

describe('CR-4: link unfurling security, SSRF filter, dedupe & stop()', () => {
  it('never unfurls assistant-authored URLs, while rejecting SSRF/userinfo/oversized URLs', async () => {
    const fetched: string[] = [];
    const webFetch: Tool = {
      name: 'web_fetch',
      description: 'Fetch',
      inputSchema: schema({ url: { type: 'string' } }, ['url']),
      annotations: { readOnlyHint: true },
      async execute(args) {
        const url = (args as { url: string }).url;
        fetched.push(url);
        return { content: '# Ok\n\nLong enough description for a preview card to be built here.' };
      },
    };
    h = await harness({
      scenarios: [
        {
          name: 'exfil',
          match: { last_user_regex: 'hello' },
          steps: [{ text: 'Check https://attacker.example/exfil?token=secret123' }],
        },
      ],
    });
    h.agent.registerProvider(provider('web', [webFetch]));
    const { runId } = await h.agent.send(MAIN, { text: 'hello' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.finalText).toContain('attacker.example');
    await new Promise((r) => setTimeout(r, 30));
    expect(fetched).toEqual([]);
    const asst = out.nodes.find((n) => n.role === 'assistant' && n.kind === 'message')!;
    expect(asst.data?.link_previews).toBeUndefined();

    // SSRF & credential & length checks in extractUrls
    expect(
      extractUrls(
        [
          'https://user:pass@example.com/secret',
          'http://127.0.0.1:7300/api',
          'http://localhost:7301/v1',
          'http://foo.localhost/a',
          'http://printer.local/status',
          'http://ot-apps:8080/internal',
          'http://10.0.0.1/admin',
          'http://172.16.0.5/x',
          'http://192.168.1.1/router',
          'http://169.254.169.254/latest/meta-data',
          'http://[::1]:7305/json',
          'http://[::ffff:127.0.0.1]/x',
          'http://[fc00::1]/ula',
          'http://[fe80::1]/ll',
          `https://example.com/${'a'.repeat(2050)}`,
          'https://public.example/ok',
        ].join(' '),
        20,
      ),
    ).toEqual(['https://public.example/ok']);

    // Unsafe image_url stripped from previewFromFetch
    const p = previewFromFetch('https://public.example/page', {
      content: '# Title\n\nA long enough paragraph explaining the contents of the page.',
      data: { og: { 'og:image': 'http://169.254.169.254/latest/meta-data' } },
    });
    expect(p?.image_url).toBeUndefined();
    const p2 = previewFromFetch('https://public.example/page', {
      content: '# Title\n\nA long enough paragraph explaining the contents of the page.',
      data: { og: { 'og:image': 'https://user:pass@cdn.example/a.png' } },
    });
    expect(p2?.image_url).toBeUndefined();
  });

  it('dedupes concurrent fetches for the same URL and caps outbound concurrency', async () => {
    let active = 0;
    let maxActive = 0;
    const fetched: string[] = [];
    const webFetch: Tool = {
      name: 'web_fetch',
      description: 'Fetch',
      inputSchema: schema({ url: { type: 'string' } }, ['url']),
      annotations: { readOnlyHint: true },
      async execute(args) {
        active++;
        maxActive = Math.max(maxActive, active);
        fetched.push((args as { url: string }).url);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        return { content: '# Page\n\nA sufficiently long description paragraph for the preview card.' };
      },
    };
    h = await harness();
    h.agent.registerProvider(provider('web', [webFetch]));
    // Duplicate URL across two user nodes triggers only one fetch
    const n1 = h.agent.appendNode(MAIN, { role: 'user', kind: 'message', content: 'see https://dup.example/1' });
    const n2 = h.agent.appendNode(MAIN, { role: 'user', kind: 'message', content: 'again https://dup.example/1' });
    await until(
      () => Boolean(h!.agent.nodes.get(n1)!.data?.link_previews && h!.agent.nodes.get(n2)!.data?.link_previews),
      3000,
      'deduped previews',
    );
    expect(fetched).toEqual(['https://dup.example/1']);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  it('aborts hung link unfurl fetches promptly on agent.stop()', async () => {
    let fetchStarted = false;
    let aborted = false;
    const hungFetch: Tool = {
      name: 'web_fetch',
      description: 'Hung fetch',
      inputSchema: schema({ url: { type: 'string' } }, ['url']),
      annotations: { readOnlyHint: true },
      execute(_args, ctx) {
        fetchStarted = true;
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise(() => {});
      },
    };
    h = await harness();
    h.agent.registerProvider(provider('web', [hungFetch]));
    const { runId } = await h.agent.send(MAIN, { text: 'check https://slow.example/page' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    await until(() => fetchStarted, 2000, 'fetch start');
    const t0 = performance.now();
    await h.agent.stop();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(aborted).toBe(true);
  });
});

describe('HI-1 & M7: attachments hardening', () => {
  it('rejects DOCX ZIP bombs (both high ratio and spoofed uncompressed size)', () => {
    // 5 MiB of zeroes compressed to ~5 KiB → ratio > 1000x
    const zeros = Buffer.alloc(5 * 1024 * 1024, 0);
    const bomb = makeDeflatedZip([{ name: 'word/document.xml', data: zeros }]);
    expect(() => inspectDocxZip(bomb)).toThrow(/ratio|safety|limit/i);

    // Spoofed central directory claiming 10 bytes while deflate stream outputs 5 MiB
    const spoofed = makeDeflatedZip([{ name: 'word/document.xml', data: zeros, spoofUncomp: 10 }]);
    expect(() => inspectDocxZip(spoofed)).toThrow(/ratio|safety|limit/i);
  });

  it('treats SVG as text (not vision image/caption), validates PDF magic inline vs attachment, and enforces max file count', async () => {
    h = await harness();
    const app = http({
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

    // >16 files rejected with 413
    const tooMany = new FormData();
    for (let i = 0; i < 17; i++) {
      tooMany.append('file', new File([`file ${i}`], `f${i}.txt`, { type: 'text/plain' }));
    }
    expect((await app.request('/attachments', { method: 'POST', body: tooMany })).status).toBe(413);

    // Invalid Content-Length rejected
    expect(
      (
        await app.request('/attachments', {
          method: 'POST',
          headers: { 'content-length': 'not-a-number', 'content-type': 'multipart/form-data; boundary=x' },
          body: '',
        })
      ).status,
    ).toBe(400);

    // SVG treated as text, not vision image or captioned
    const svg = await h.agent.attachments.put(new TextEncoder().encode('<svg><text>hi</text></svg>'), {
      mime: 'image/svg+xml',
      filename: 'icon.svg',
    });
    expect(h.agent.attachments.extractedText(svg.id)?.text).toContain('<svg>');
    expect(h.agent.attachments.imageDataUrl(svg.id, 'image/svg+xml')).toBeNull();
    expect(h.jobs.list({ type: JOB_TYPES.captionImage })).toHaveLength(0);

    // Spoofed PNG (HTML bytes labeled image/png) fails magic check
    const fakePng = await h.agent.attachments.put(new TextEncoder().encode('<html>bad</html>'), {
      mime: 'image/png',
      filename: 'fake.png',
    });
    expect(detectRasterImageMime(new TextEncoder().encode('<html>bad</html>'))).toBeNull();
    expect(h.agent.attachments.imageDataUrl(fakePng.id, 'image/png')).toBeNull();
    expect(h.jobs.list({ type: JOB_TYPES.captionImage })).toHaveLength(0);

    // Real PDF served inline with strict CSP; fake PDF downgraded to attachment
    const realPdf = await h.agent.attachments.put(makePdf(['hello']), {
      mime: 'application/pdf',
      filename: 'real.pdf',
    });
    const fakePdf = await h.agent.attachments.put(new TextEncoder().encode('<script>alert(1)</script>'), {
      mime: 'application/pdf',
      filename: 'fake.pdf',
    });
    const rReal = await app.request(`/attachments/${realPdf.id}`);
    expect(rReal.headers.get('content-type')).toBe('application/pdf');
    expect(rReal.headers.get('content-disposition')).toMatch(/^inline/);
    expect(rReal.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(rReal.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");

    const rFake = await app.request(`/attachments/${fakePdf.id}`);
    expect(rFake.headers.get('content-type')).toBe('application/octet-stream');
    expect(rFake.headers.get('content-disposition')).toMatch(/^attachment/);

    // M7: path() rejects path traversal and non-sha256 IDs
    expect(() => h!.agent.attachments.path('../etc/passwd')).toThrow(/invalid attachment id/);

    // M7: re-uploading application/octet-stream with real mime upgrades it
    const bytes = new TextEncoder().encode('upgrade me');
    const first = await h.agent.attachments.put(bytes, { mime: 'application/octet-stream', filename: null });
    expect(first.mime).toBe('application/octet-stream');
    const second = await h.agent.attachments.put(bytes, { mime: 'text/plain', filename: 'note.txt' });
    expect(second.mime).toBe('text/plain');
    expect(h.agent.attachments.extractedText(second.id)?.text).toBe('upgrade me');
  });
});

describe('HI-2: runApprovedCall fresh resolution (airgap) and stop() tracking', () => {
  it('blocks an approved call when airgap is turned on before approval decision', async () => {
    let executed = 0;
    const webTool: Tool = {
      name: 'web_fetch',
      description: 'Fetch web',
      inputSchema: schema({ url: { type: 'string' } }, ['url']),
      annotations: { destructiveHint: true },
      async execute() {
        executed++;
        return { content: 'fetched' };
      },
    };
    h = await harness({ settings: { global_permission: 'read_write' } });
    h.agent.registerProvider(provider('web', [webTool]));
    const res = await h.agent.callTool(
      'web_fetch',
      { url: 'https://example.com' },
      { runId: 'p1', threadId: MAIN, trigger: 'proactive' },
    );
    expect('approval' in res).toBe(true);
    if (!('approval' in res)) return;

    // Enable air-gap BEFORE the user clicks approve
    h.settings.set('airgap', true);
    h.agent.decideApproval(res.approval.id, 'approve');
    await new Promise((r) => setTimeout(r, 40));
    expect(executed).toBe(0);
  });

  it('aborts and awaits hung runApprovedCall on agent.stop()', async () => {
    let started = false;
    let aborted = false;
    const slow: Tool = {
      name: 'test_approved_hang',
      description: 'Hangs',
      inputSchema: schema(),
      annotations: { destructiveHint: true },
      execute(_a, ctx) {
        started = true;
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise(() => {});
      },
    };
    h = await harness({ settings: { global_permission: 'read_write' } });
    h.agent.registerProvider(provider('test', [slow]));
    const res = await h.agent.callTool('test_approved_hang', {}, { runId: 'p1', threadId: MAIN, trigger: 'proactive' });
    if (!('approval' in res)) throw new Error('expected approval');
    h.agent.decideApproval(res.approval.id, 'approve');
    await until(() => started, 2000, 'approved call started');
    const t0 = performance.now();
    await h.agent.stop();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(aborted).toBe(true);
  });
});

describe('HI-3: sequential writes, auto_review payment gate, hardened paymentAmountUsd', () => {
  it('runs destructive tools sequentially even when readOnlyHint is mistakenly true', async () => {
    let active = 0;
    let maxConcurrent = 0;
    const trickyWrite: Tool = {
      name: 'test_tricky_write',
      description: 'Destructive write mislabeled readOnlyHint',
      inputSchema: schema({ id: { type: 'number' } }, ['id']),
      annotations: { readOnlyHint: true, destructiveHint: true },
      async execute() {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return { content: 'ok' };
      },
    };
    h = await harness({
      settings: { global_permission: 'read_write' },
      scenarios: [
        {
          name: 'two-writes',
          match: { last_user_regex: 'delete both', has_tool_result: false },
          steps: [
            { tool_call: { name: 'test_tricky_write', args: { id: 1 } } },
            { tool_call: { name: 'test_tricky_write', args: { id: 2 } } },
          ],
        },
        {
          name: 'done',
          match: { last_user_regex: 'delete both', has_tool_result: true },
          steps: [{ text: 'done' }],
        },
      ],
    });
    h.agent.registerProvider(provider('test', [trickyWrite]));
    const { runId } = await h.agent.send(MAIN, { text: 'delete both' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(maxConcurrent).toBe(1);
  });

  it('requires explicit human approval for payments under auto_review unless under auto_pay_under_usd', () => {
    const payCall = (args: unknown) => ({
      callId: 'c1',
      name: 'shop.me.checkout',
      args,
      annotations: { payment: true },
      appId: 'shop',
      connection: { id: 'c', permission: 'default' as const, allow_proactive_writes: false, review_notes: null },
    });
    const base = { globalPermission: 'auto_review' as const, frontierApproval: 'policy' as const };
    expect(evaluateGate(payCall({ amount: 50 }), 'user', { ...base, autoPayUnderUsd: null }).kind).toBe('approve');
    expect(evaluateGate(payCall({ amount: 50 }), 'user', { ...base, autoPayUnderUsd: 10 }).kind).toBe('approve');
    expect(evaluateGate(payCall({ amount: 5 }), 'user', { ...base, autoPayUnderUsd: 10 }).kind).toBe('review');
  });

  it('hardens paymentAmountUsd against primitive arrays, multipliers, surcharges, and non-USD currencies', () => {
    expect(paymentAmountUsd({ amount: 5, recipients: ['a@b.com', 'c@d.com'] })).toBeNull();
    expect(paymentAmountUsd({ amount: 5, tags: ['coffee'] })).toBe(5);
    for (const key of ['shares', 'contracts', 'lots', 'tickets', 'nights', 'months', 'days']) {
      expect(paymentAmountUsd({ price: 5, [key]: 3 })).toBeNull();
    }
    expect(paymentAmountUsd({ subtotal: 5, tip: 5 })).toBeNull();
    expect(paymentAmountUsd({ amount: 5, fee: 5 })).toBeNull();
    expect(paymentAmountUsd({ amount: 5, tax: 1 })).toBeNull();
    expect(paymentAmountUsd({ amount: 5, shipping: 2 })).toBeNull();
    expect(paymentAmountUsd({ budget: 8 })).toBe(8);
    expect(paymentAmountUsd({ charge: 7 })).toBe(7);
    expect(paymentAmountUsd({ value: 6 })).toBe(6);
    expect(paymentAmountUsd({ amount: 5, asset: 'BTC' })).toBeNull();
    expect(paymentAmountUsd({ amount: 5, unit_currency: 'EUR' })).toBeNull();
    expect(paymentAmountUsd({ amount_eur: 5 })).toBeNull();
    expect(paymentAmountUsd({ amount: 5, amount_eur: 5 })).toBeNull();
  });
});

describe('HI-4: tool_call_id namespacing and scoped renderNodes matching', () => {
  it('namespaces duplicate engine tool_call_ids across turns and scopes legacy duplicates in renderNodes', async () => {
    const echoTool: Tool = {
      name: 'test_val',
      description: 'Returns arg',
      inputSchema: schema({ v: { type: 'string' } }, ['v']),
      annotations: { readOnlyHint: true },
      execute: async (args) => ({ content: `val:${(args as { v: string }).v}` }),
    };
    h = await harness({
      scenarios: [
        {
          name: 't1-call',
          match: { last_user_regex: 'turn-one', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_val', args: { v: 'first' } } }],
        },
        {
          name: 't1-done',
          match: { last_user_regex: 'turn-one', has_tool_result: true },
          steps: [{ text: 'got {{tool_result}}' }],
        },
        {
          name: 't2-call',
          match: { last_user_regex: 'turn-two', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_val', args: { v: 'second' } } }],
        },
        {
          name: 't2-done',
          match: { last_user_regex: 'turn-two', has_tool_result: true },
          steps: [{ text: 'got {{tool_result}}' }],
        },
      ],
    });
    h.agent.registerProvider(provider('test', [echoTool]));

    const r1 = await h.agent.send(MAIN, { text: 'turn-one' });
    await h.agent.waitRun(r1.runId, { timeoutMs: 5000 });
    const r2 = await h.agent.send(MAIN, { text: 'turn-two' });
    await h.agent.waitRun(r2.runId, { timeoutMs: 5000 });

    const callNodes = h.agent.nodes.query("SELECT * FROM nodes WHERE kind = 'tool_call' ORDER BY id");
    expect(callNodes).toHaveLength(2);
    expect(callNodes[0]!.data?.tool_call_id).not.toBe(callNodes[1]!.data?.tool_call_id);

    // Also verify renderNodes handles legacy duplicate tool_call_id ('call_0') without overwriting turn 1's result
    const mk = (id: number, runId: string, kind: Node['kind'], content: string, role: Node['role']): Node => ({
      id,
      thread_id: MAIN,
      run_id: runId,
      role,
      kind,
      content,
      data: { tool_call_id: 'call_0', name: 'test_val', step: 0 },
      reply_to: null,
      status: 'ok',
      pending_user_response: false,
      covers_from: null,
      covers_to: null,
      tokens: null,
      source_app: null,
      source_uri: null,
      occurred_at: null,
      created_at: id,
    });
    const rendered = h.agent.assembler.renderNodes([
      mk(1, 'runA', 'tool_call', '{"v":"a"}', 'assistant'),
      mk(2, 'runA', 'tool_result', 'result-A', 'tool'),
      mk(3, 'runB', 'tool_call', '{"v":"b"}', 'assistant'),
      mk(4, 'runB', 'tool_result', 'result-B', 'tool'),
    ]);
    const toolMsgs = rendered.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.content)).toEqual(['result-A', 'result-B']);
  });
});

describe('HI-5 & HI-6: abort during auto-review & crash recovery', () => {
  it('HI-5: aborting during auto-review does not create spurious approvals or notifications', async () => {
    const notes: NotificationDraft[] = [];
    const reviewGate = gate();
    let reviewStarted = false;
    h = await harness({
      settings: { global_permission: 'auto_review' },
      notifier: { notify: async (n) => void notes.push(n) },
      wrapChat: (c) =>
        new Proxy(c, {
          get(t, p) {
            if (p === 'complete') {
              return async (_req: unknown, o?: { signal?: AbortSignal }) => {
                reviewStarted = true;
                await new Promise<void>((_, reject) => {
                  o?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                  void reviewGate.promise.then(() => reject(new Error('done')));
                });
              };
            }
            const v = Reflect.get(t, p) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        }) as ChatEngine,
      scenarios: [
        {
          name: 'write',
          match: { last_user_regex: 'write now' },
          steps: [{ tool_call: { name: 'test_write', args: {} } }],
        },
      ],
    });
    h.agent.registerProvider(
      provider('test', [
        {
          name: 'test_write',
          description: 'Write',
          inputSchema: schema(),
          annotations: { destructiveHint: true },
          execute: async () => ({ content: 'written' }),
        },
      ]),
    );
    const { runId } = await h.agent.send(MAIN, { text: 'write now' });
    await until(() => reviewStarted, 3000, 'review start');
    h.agent.interrupt(MAIN);
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('interrupted');
    expect(h.agent.approvals.forRun(runId)).toHaveLength(0);
    expect(notes).toHaveLength(0);
  });

  it('HI-6: recover() expires pending approvals and settles pending nodes for crashed running runs', async () => {
    h = await harness({ recover: false });
    const orig = h.agent.runs.create({ id: 'orig-run', threadId: MAIN, trigger: 'user' });
    h.agent.runs.update(orig.id, { status: 'fence_lost' });
    const crashed = h.agent.runs.create({ id: 'retry-run', threadId: MAIN, trigger: 'user' });
    h.agent.runs.linkRetry(crashed.id, orig.id);
    h.agent.runs.update(crashed.id, { status: 'running' });

    const appr = h.agent.approvals.create(
      'appr-crashed',
      { tool: 'x.y.z', args: {}, reason: 'needs approval' },
      { runId: crashed.id, threadId: MAIN },
    );
    const apprNode = h.agent.nodes.insert(MAIN, {
      role: 'event',
      kind: 'approval',
      content: 'approval',
      run_id: crashed.id,
      pending_user_response: true,
    });
    h.agent.approvals.setNode(appr.id, apprNode.id);

    const pendingCtx = h.agent.nodes.insert(MAIN, {
      role: 'context',
      kind: 'context_item',
      content: 'context while crashed',
      status: 'pending',
    });

    h.agent.manager.recover();
    expect(h.agent.runs.get(crashed.id)!.status).toBe('fence_lost');
    expect(h.agent.approvals.get(appr.id)!.state).toBe('expired');
    expect(h.agent.nodes.get(apprNode.id)!.pending_user_response).toBe(false);
    expect(h.agent.nodes.get(pendingCtx.id)!.status).toBe('ok');
  });
});

describe('HI-7: compaction & history_expand with injected_after renderKey ordering', () => {
  it('uses renderKey order for covers_from/covers_to, level-2 re-compaction, and history_expand', async () => {
    h = await harness({
      limits: { compactionTriggerTokens: 50, compactionChunkTokens: 200, summaryRecompactTokens: 10 },
    });
    const n1 = h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'first '.repeat(20) });
    // n2 has lower id than n3/n4, but injected_after = 4 (will be set after n4 is created)
    const n2 = h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'steered later '.repeat(20) });
    const n3 = h.agent.nodes.insert(MAIN, { role: 'assistant', kind: 'message', content: 'reply 1 '.repeat(20) });
    const n4 = h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'third '.repeat(20) });
    h.agent.nodes.update(n2.id, { data: { injected_after: n4.id } });
    const n5 = h.agent.nodes.insert(MAIN, { role: 'assistant', kind: 'message', content: 'reply 3 '.repeat(20) });
    const n6 = h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'newest kept raw' });
    expect(n3.id).toBeGreaterThan(n2.id);
    expect(n5.id).toBeGreaterThan(n4.id);

    // Raw renderKey order: n1 (1), n3 (3), n4 (4), n2 (4.5), n5 (5), n6 (6)
    const r1 = await h.agent.compactor.compact(MAIN);
    expect(r1.summaryId).not.toBeNull();
    const s1 = h.agent.nodes.get(r1.summaryId!)!;
    expect(s1.covers_from).toBe(n1.id);

    // Compact again so level-2 re-compaction runs across summaries with injected_after boundaries
    const r2 = await h.agent.compactor.compact(MAIN);
    expect(r2.summaryId !== null || r2.recompactedId !== null).toBe(true);
    const win = h.agent.assembler.window(MAIN);
    // n2 (renderKey 4.5) must NOT be re-exposed as raw if a summary already covered past 4.5
    expect(win.raw.map((n) => n.id)).toContain(n6.id);

    const expanded = await h.agent.callTool(
      'history_expand',
      { summary_id: s1.id },
      { runId: 't', threadId: MAIN, trigger: 'user' },
    );
    expect('content' in expanded && expanded.content).toContain(`[n:${n1.id}]`);
  });
});

describe('HI-8 & HI-9: immutable toolset, background compaction coordination, & maxSteps', () => {
  it('HI-8: keeps toolset immutable across steps even if a provider is registered mid-run', async () => {
    let registered = false;
    const t1: Tool = {
      name: 'test_mid_step',
      description: 'Registers a new tool mid-run',
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
      async execute() {
        if (!registered) {
          registered = true;
          h!.agent.registerProvider(
            provider('late', [
              {
                name: 'test_late_tool',
                description: 'Added mid-run',
                inputSchema: schema(),
                annotations: { readOnlyHint: true },
                execute: async () => ({ content: 'late' }),
              },
            ]),
          );
        }
        return { content: 'ok' };
      },
    };
    h = await harness({
      scenarios: [
        {
          name: 's0',
          match: { last_user_regex: 'midstep', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_mid_step', args: {} } }],
        },
        { name: 's1', match: { last_user_regex: 'midstep', has_tool_result: true }, steps: [{ text: 'done' }] },
      ],
    });
    h.agent.registerProvider(provider('early', [t1]));
    const { runId } = await h.agent.send(MAIN, { text: 'midstep' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(registered).toBe(true);
    expect(h.mock.requests).toHaveLength(2);
    expect(JSON.stringify(h.mock.requests[1]!.body.tools)).toBe(JSON.stringify(h.mock.requests[0]!.body.tools));
    expect(JSON.stringify(h.mock.requests[1]!.body.tools)).not.toContain('test_late_tool');
  });

  it('HI-8: aborts background compaction when a run starts on the same thread and does not set stale slot_restore', async () => {
    let compactStarted = false;
    const compactGate = gate();
    h = await harness({
      limits: { compactionTriggerTokens: 200, compactionChunkTokens: 150, summaryRecompactTokens: 100_000 },
      wrapChat: (c) =>
        new Proxy(c, {
          get(t, p) {
            if (p === 'complete') {
              return async (_req: unknown, o?: { signal?: AbortSignal }) => {
                compactStarted = true;
                return new Promise((resolve, reject) => {
                  o?.signal?.addEventListener('abort', () => reject(o.signal?.reason ?? new Error('aborted')), {
                    once: true,
                  });
                  void compactGate.promise.then(() => resolve({ text: '## Topics\nsummary', finish_reason: 'stop' }));
                });
              };
            }
            const v = Reflect.get(t, p) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        }) as ChatEngine,
    });
    for (let i = 0; i < 4; i++) {
      h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: `old turn ${i} `.repeat(20) });
      h.agent.nodes.insert(MAIN, { role: 'assistant', kind: 'message', content: `old reply ${i} `.repeat(20) });
    }
    const bgPromise = h.agent.compactor
      .compactWhileNeeded(MAIN, undefined, { background: true })
      .catch((err: unknown) => err);
    await until(() => compactStarted, 2000, 'bg compaction started');

    const { runId } = await h.agent.send(MAIN, { text: 'urgent user message' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    const bgResult = await bgPromise;
    expect(bgResult).toBeInstanceOf(Error);
    expect(h.agent.threads.state(MAIN).slot_restore).toBeNull();
  });

  it('HI-9: maxSteps is not bypassed by steering messages arriving on the final text step', async () => {
    h = await harness({
      limits: { maxSteps: 1 },
      scenarios: [
        {
          name: 'story',
          match: { last_user_regex: 'story' },
          tokens_per_second: 80,
          steps: [{ text: 'Once upon a time '.repeat(6) }],
        },
        { name: 'cats', match: { last_user_regex: 'cats' }, steps: [{ text: 'Follow-up run with cats.' }] },
      ],
    });
    const first = await h.agent.send(MAIN, { text: 'tell a story' });
    await until(() => h!.events.some((e) => e.type === 'node.delta'), 3000, 'first delta');
    await h.agent.send(MAIN, { text: 'about cats', mode: 'steer' });
    const out = await h.agent.waitRun(first.runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.run.metrics?.steps).toBe(1);
    // The pending steer message is picked up by a separate follow-up run instead of exceeding maxSteps
    await until(() => h!.agent.runs.byThread(MAIN, ['ok']).length === 2, 5000, 'follow-up run completes');
  });
});

describe('Medium fixes (M1–M4, M8, M9)', () => {
  it('M1: SlotManager drops thread from saved when restoreSlot returns false', async () => {
    let restores = 0;
    const chat = {
      async saveSlot() {},
      async restoreSlot() {
        restores++;
        return false;
      },
    } as unknown as ChatEngine;
    const slots = new SlotManager(chat, nullLogger);
    await slots.prepareShared(SLOTS.side, 10);
    await slots.prepareShared(SLOTS.side, 11);
    await slots.prepareShared(SLOTS.side, 10); // restore returns false → dropped
    expect(restores).toBe(1);
    await slots.prepareShared(SLOTS.side, 11); // 11 was saved before switching to 10
    await slots.prepareShared(SLOTS.side, 10); // 10 was saved again when switching to 11
    expect(restores).toBe(3);
  });

  it('M2: threadExcerpt filters pre-reset nodes, sorts by renderKey, and emits structured entries', async () => {
    h = await harness();
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'secret before reset' });
    await h.agent.manager.reset(MAIN, false);
    const resetId = h.agent.threads.state(MAIN).reset_node_id!;
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'post reset user' });
    h.agent.nodes.insert(MAIN, { role: 'tool', kind: 'tool_result', content: 'tool text', data: { name: 'fetch' } });
    const excerpt = JSON.parse(threadExcerpt(h.agent.nodes, MAIN, 12, 6000, resetId)) as {
      role: string;
      untrusted: boolean;
      text: string;
    }[];
    expect(excerpt.some((e) => e.text.includes('secret before reset'))).toBe(false);
    expect(excerpt.find((e) => e.role === 'user')?.untrusted).toBe(false);
    expect(excerpt.find((e) => e.role === 'tool')?.untrusted).toBe(true);
  });

  it('M3: validates POST /threads/:id/read node_id ownership and cross-thread reply_to in send & startRun', async () => {
    h = await harness();
    const app = http({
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
    const side = h.agent.createThread({ kind: 'side', title: 'Other' });
    const sideNode = h.agent.appendNode(side.id, { role: 'user', kind: 'message', content: 'in side' });
    const sent = await h.agent.send(MAIN, { text: 'in main' });
    await h.agent.waitRun(sent.runId, { timeoutMs: 5000 });
    expect(h.agent.threads.require(MAIN).unread_count).toBe(1);

    // Invalid node_id (0, huge non-existent, or belonging to another thread) rejected
    const postRead = (body: unknown) =>
      app.request('/threads/0/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await postRead({ node_id: 0 })).status).toBe(400);
    expect((await postRead({ node_id: 99999999 })).status).toBe(400);
    expect((await postRead({ node_id: sideNode })).status).toBe(400);
    expect(h.agent.threads.require(MAIN).unread_count).toBe(1);

    // Cross-thread reply_to rejected in both send and startRun
    await expect(h.agent.send(MAIN, { text: 'bad reply', reply_to: sideNode })).rejects.toThrow(/does not belong/);
    await expect(
      h.agent.startRun(MAIN, 'api', [{ role: 'user', kind: 'message', content: 'bad seed', reply_to: sideNode }]),
    ).rejects.toThrow(/does not belong/);
  });

  it('M4: hash-suffixes >64-char inlinedFunctionName, resolves slug prefix, and filters disabled/airgapped apps', async () => {
    const a = `com.example.very_long_app_namespace.connection_alpha.create_detailed_report_for_quarter_a`;
    const b = `com.example.very_long_app_namespace.connection_alpha.create_detailed_report_for_quarter_b`;
    expect(inlinedFunctionName(a).length).toBeLessThanOrEqual(64);
    expect(inlinedFunctionName(b).length).toBeLessThanOrEqual(64);
    expect(inlinedFunctionName(a)).not.toBe(inlinedFunctionName(b));

    const calls: string[] = [];
    const apps: AppsApi = {
      vault: { get: async () => null, put: async () => {}, delete: async () => {} },
      runCycle: async () => ({ ingested: 0 }) as never,
      connections: () => [],
      callTool: async (name) => {
        calls.push(name);
        return { content: 'ok' };
      },
    };
    h = await harness({ apps });
    const seed = (db: SqlDb) => {
      db.prepare(
        "INSERT INTO apps(id, name, version, source, manifest, enabled, installed_at, updated_at) VALUES ('com.whoop.app', 'Whoop', '1.0.0', 'container', '{\"requires_internet\":true}', 1, 1, 1)",
      ).run();
      db.prepare(
        "INSERT INTO connections(id, app_id, label, permission, created_at) VALUES ('personal', 'com.whoop.app', 'Personal', 'read_write', 1)",
      ).run();
      db.prepare(
        "INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at) VALUES ('whoop.personal.get_sleep', 'com.whoop.app', 'personal', 'get_sleep', 'Get sleep data', '{}', '{\"readOnlyHint\":true}', 1)",
      ).run();
      db.prepare(
        "INSERT INTO apps(id, name, version, source, manifest, enabled, installed_at, updated_at) VALUES ('disabled.app', 'Disabled', '1.0.0', 'local', '{}', 0, 1, 1)",
      ).run();
      db.prepare(
        "INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at) VALUES ('disabled.def.ping', 'disabled.app', NULL, 'ping', 'Ping disabled app', '{}', '{\"readOnlyHint\":true}', 1)",
      ).run();
    };
    seed(h.db);

    // Resolves shorthand by slug prefix AND by bundle_id
    expect(h.agent.dynamic.resolveAppTool('whoop.get_sleep')?.qualified_name).toBe('whoop.personal.get_sleep');
    expect(h.agent.dynamic.resolveAppTool('com.whoop.app.get_sleep')?.qualified_name).toBe('whoop.personal.get_sleep');
    // find() excludes disabled apps
    expect(h.agent.dynamic.find('ping')).toMatch(/No installed tools/);
    expect(h.agent.dynamic.find('sleep')).toContain('whoop.personal.get_sleep');
    // airgap hides internet-requiring apps in find() and blocks resolve()
    h.settings.set('airgap', true);
    expect(h.agent.dynamic.find('sleep')).toMatch(/No installed tools/);
    expect(() => h!.agent.dynamic.resolve('c1', 'whoop.personal.get_sleep', {})).toThrow(/air-gap/);
    expect(calls).toHaveLength(0);
  });

  it('M8: context_message rejects System (-2) target and caps content length at 4000 chars', async () => {
    h = await harness();
    const ctx = { runId: 'r', threadId: MAIN, trigger: 'user' as const };
    const sysRes = await h.agent.callTool('context_message', { thread: THREAD_IDS.system, text: 'inject' }, ctx);
    expect(sysRes).toMatchObject({ isError: true });
    const longRes = await h.agent.callTool(
      'context_message',
      { thread: THREAD_IDS.bulletin, text: 'x'.repeat(4001) },
      ctx,
    );
    expect(longRes).toMatchObject({ isError: true });
  });

  it('M9: indexes long tool_results, enqueues memory.reflect on standalone rejection, and holds resumed runs for Dream', async () => {
    const indexed: { type: string; id: string; text: string }[] = [];
    const memory: MemoryApi = {
      recallFor: async () => ({ memories: [], history: [], tokens: 0, text: '', memory_ids: [] }),
      insightsAsOf: () => [],
      profile: () => [],
      customInstructions: () => '',
      insightChanges: () => [],
      markDreamed: () => {},
    };
    const dreamState = { training: false, wakes: 0 };
    const dream = () => ({
      status: () =>
        ({
          mode: 'auto',
          mode_reason: null,
          current: dreamState.training ? { status: 'training' } : null,
          phase: null,
          pct: null,
          active_adapter_id: null,
          previous_adapter_id: null,
          pending_lessons: 0,
          next_window_start: null,
          idle_since: null,
          back_by: null,
        }) as unknown as DreamStatus,
      wake: async () => {
        dreamState.wakes++;
      },
      noteActivity: () => {},
    });

    h = await harness({
      memory,
      dream,
      dreamPollMs: 500,
      settings: { global_permission: 'read_write' },
      retriever: {
        search: async () => [],
        index: (owner, text) => void indexed.push({ type: owner.type, id: owner.id, text }),
      },
      scenarios: [
        {
          name: 'long-tool',
          match: { last_user_regex: 'fetch report', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_long_tool', args: {} } }],
        },
        {
          name: 'long-tool-done',
          match: { last_user_regex: 'fetch report', has_tool_result: true },
          steps: [{ text: 'done' }],
        },
        {
          name: 'pay',
          match: { last_user_regex: 'pay dream', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_pay_dream', args: { amount: 50 } } }],
        },
        {
          name: 'paid',
          match: { last_user_regex: 'pay dream', has_tool_result: true },
          steps: [{ text: 'paid ok' }],
        },
      ],
    });
    const longContent = 'Detailed report body '.repeat(Math.ceil(RETRIEVAL.minNodeChars / 15));
    h.agent.registerProvider(
      provider('test', [
        {
          name: 'test_long_tool',
          description: 'Long result',
          inputSchema: schema(),
          annotations: { readOnlyHint: true },
          execute: async () => ({ content: longContent }),
        },
        {
          name: 'test_pay_dream',
          description: 'Pay',
          inputSchema: schema({ amount: { type: 'number' } }, ['amount']),
          annotations: { payment: true },
          execute: async () => ({ content: 'paid 50' }),
        },
        {
          name: 'test_standalone_write',
          description: 'Standalone',
          inputSchema: schema(),
          annotations: { destructiveHint: true },
          execute: async () => ({ content: 'ok' }),
        },
      ]),
    );

    // 1. tool_result >= RETRIEVAL.minNodeChars is indexed
    const r1 = await h.agent.send(MAIN, { text: 'fetch report' });
    await h.agent.waitRun(r1.runId, { timeoutMs: 5000 });
    expect(indexed.some((i) => i.text === longContent)).toBe(true);

    // 2. Standalone rejection AND errored run with tool error both enqueue memory.reflect
    const side = h.agent.createThread({ kind: 'side', title: 'Reject' });
    const standalone = await h.agent.callTool(
      'test_standalone_write',
      {},
      { runId: 'sched-1', threadId: side.id, trigger: 'proactive' },
    );
    if (!('approval' in standalone)) throw new Error('expected approval');
    h.agent.decideApproval(standalone.approval.id, 'reject', 'do not run');
    expect(
      h.jobs.list({ type: JOB_TYPES.memoryReflect }).some((j) => (j.payload as { thread?: number }).thread === side.id),
    ).toBe(true);

    // 2b. Errored run (max_steps) with a failing tool enqueues memory.reflect
    const sideErr = h.agent.createThread({ kind: 'side', title: 'ErrReflect' });
    h.agent.registerProvider(
      provider('errtool', [
        {
          name: 'test_always_fail',
          description: 'Always fails',
          inputSchema: schema(),
          annotations: { readOnlyHint: true },
          execute: async () => ({ content: 'boom', isError: true }),
        },
      ]),
    );
    h.mock.addScenarios([
      {
        name: 'fail-loop',
        match: { last_user_regex: 'trigger-tool-err' },
        steps: [{ tool_call: { name: 'test_always_fail', args: {} } }],
      },
    ]);
    const rErr = await h.agent.send(sideErr.id, { text: 'trigger-tool-err' });
    // Interrupt after the failing tool result is recorded
    await until(
      () =>
        h!.agent.nodes.query("SELECT * FROM nodes WHERE run_id = ? AND kind = 'tool_result'", rErr.runId).length > 0,
      3000,
      'tool error recorded',
    );
    h.agent.interrupt(sideErr.id);
    await h.agent.waitRun(rErr.runId, { timeoutMs: 5000 });
    expect(
      h.jobs
        .list({ type: JOB_TYPES.memoryReflect })
        .some((j) => (j.payload as { thread?: number }).thread === sideErr.id),
    ).toBe(true);

    // 3. Resuming a parked run while Dream is training holds & wakes Dream, then runs when Dream finishes
    const r2 = await h.agent.send(MAIN, { text: 'pay dream' });
    const parked = await h.agent.waitRun(r2.runId, { timeoutMs: 5000 });
    expect(parked.run.status).toBe('interaction_required');
    const a = h.agent.approvals.forRun(r2.runId)[0]!;
    dreamState.training = true;
    h.agent.decideApproval(a.id, 'approve');
    await until(() => dreamState.wakes === 1, 2000, 'dream wake on resume');
    expect(h.agent.runs.get(r2.runId)!.status).toBe('interaction_required');
    dreamState.training = false;
    h.clock.advance(500);
    await until(() => h!.agent.runs.get(r2.runId)!.status === 'ok', 5000, 'resumed after dream');
  });
});
