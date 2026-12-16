import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChatMessage, type ResolvedToolCall, THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateGate, WorkspaceStore } from '../src/index.js';
import { renderNodeLine } from '../src/tools/builtin/history.js';
import { leavesNoTrace } from '../src/tools/gate.js';
import { type Harness, harness } from './helpers.js';

const MAIN = THREAD_IDS.main;
const PRIVATE = THREAD_IDS.private;

let h: Harness | undefined;
const extraDirs: string[] = [];

afterEach(async () => {
  await h?.close();
  h = undefined;
  while (extraDirs.length > 0) {
    rmSync(extraDirs.pop()!, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  extraDirs.push(d);
  return d;
}

describe('WorkspaceStore security, quotas, and attachment bridge', () => {
  it('rejects traversal, absolute paths, NUL bytes, root, hidden dot-segments, and symlinks', async () => {
    h = await harness();
    const outside = tempDir('ot-ws-outside-');
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(secretFile, 'top-secret');

    const ws = h.agent.workspace!;
    expect(ws).toBeInstanceOf(WorkspaceStore);

    for (const bad of [
      '',
      '   ',
      '.',
      './',
      '..',
      '../outside',
      'a/../../secret',
      '/etc/passwd',
      'C:/Windows/win.ini',
      'foo\0bar.txt',
      '.env',
      'dir/.hidden',
      '.git/config',
    ]) {
      expect(() => ws.resolve(bad), `resolve(${JSON.stringify(bad)})`).toThrow();
      expect(() => ws.writeBytes(bad, new Uint8Array([1])), `writeBytes(${JSON.stringify(bad)})`).toThrow();
      expect(() => ws.readBytes(bad), `readBytes(${JSON.stringify(bad)})`).toThrow();
      expect(() => ws.remove(bad), `remove(${JSON.stringify(bad)})`).toThrow();
    }

    // Plant symlinks: leaf pointing outside, directory ancestor pointing outside, intra-workspace symlink, dangling symlink.
    ws.writeBytes('legit.txt', new TextEncoder().encode('ok'));
    symlinkSync(secretFile, join(ws.rootDir, 'escape-file.txt'));
    symlinkSync(outside, join(ws.rootDir, 'escape-dir'));
    symlinkSync(join(ws.rootDir, 'legit.txt'), join(ws.rootDir, 'intra-link.txt'));
    symlinkSync(join(outside, 'does-not-exist'), join(ws.rootDir, 'dangling'));
    writeFileSync(join(ws.rootDir, '.hidden-file'), 'hidden');

    // list() skips all symlinks and dot-prefixed entries.
    expect(ws.list().map((e) => e.path)).toEqual(['legit.txt']);

    for (const linkPath of ['escape-file.txt', 'escape-dir/secret.txt', 'intra-link.txt', 'dangling']) {
      expect(() => ws.resolve(linkPath), linkPath).toThrow(/symlink/i);
      expect(() => ws.readBytes(linkPath), linkPath).toThrow(/symlink/i);
      expect(() => ws.writeBytes(linkPath, new Uint8Array([1])), linkPath).toThrow(/symlink/i);
      expect(() => ws.remove(linkPath), linkPath).toThrow(/symlink/i);
      await expect(ws.exportAttachment(linkPath)).rejects.toThrow(/symlink/i);
    }
    expect(readFileSync(secretFile, 'utf8')).toBe('top-secret');
  });

  it('enforces per-file, total-bytes, and file-count quotas while allowing atomic overwrites', async () => {
    h = await harness();
    const dir = tempDir('ot-ws-quota-');
    const ws = new WorkspaceStore(dir, h.agent.attachments, {
      maxFileBytes: 100,
      maxTotalBytes: 150,
      maxFiles: 2,
    });

    // Per-file cap
    expect(() => ws.writeBytes('too-big.bin', new Uint8Array(101))).toThrow(/per-file limit/i);

    // Fill 2 files (80 + 60 = 140 bytes)
    const e1 = ws.writeBytes('a.bin', new Uint8Array(80));
    expect(e1.bytes).toBe(80);
    ws.writeBytes('sub/b.bin', new Uint8Array(60));

    // File count cap blocks 3rd file
    expect(() => ws.writeBytes('c.bin', new Uint8Array(1))).toThrow(/file count limit/i);

    // Replacing existing file at file-count cap succeeds if total size stays <= 150
    const updated = ws.writeBytes('a.bin', new Uint8Array(90));
    expect(updated.bytes).toBe(90);

    // Replacing existing file exceeding total size cap (91 + 60 = 151 > 150) fails and leaves previous content intact
    expect(() => ws.writeBytes('a.bin', new Uint8Array(91))).toThrow(/total size limit/i);
    expect(ws.readBytes('a.bin').byteLength).toBe(90);

    // No temp files leaked on disk
    expect(readdirSync(ws.rootDir).some((n) => n.startsWith('.ot-tmp-'))).toBe(false);
    expect(readdirSync(join(ws.rootDir, 'sub')).some((n) => n.startsWith('.ot-tmp-'))).toBe(false);
  });

  it('supports list (recursive & limit), remove (recursive guard), stageAttachment, and exportAttachment', async () => {
    h = await harness();
    const ws = h.agent.workspace!;

    ws.writeBytes('b/two.txt', new TextEncoder().encode('2'));
    ws.writeBytes('a/one.txt', new TextEncoder().encode('1'));
    ws.writeBytes('c.txt', new TextEncoder().encode('3'));

    expect(ws.list().map((e) => `${e.kind}:${e.path}`)).toEqual(['dir:a', 'dir:b', 'file:c.txt']);
    expect(ws.list(undefined, { recursive: true }).map((e) => `${e.kind}:${e.path}`)).toEqual([
      'dir:a',
      'file:a/one.txt',
      'dir:b',
      'file:b/two.txt',
      'file:c.txt',
    ]);
    expect(ws.list(undefined, { recursive: true, limit: 2 })).toHaveLength(2);

    // remove() refuses non-empty directory without recursive: true
    expect(() => ws.remove('a')).toThrow(/not empty/i);
    expect(ws.remove('missing.txt')).toBe(false);
    expect(ws.remove('a', { recursive: true })).toBe(true);
    expect(existsSync(join(ws.rootDir, 'a'))).toBe(false);

    // stageAttachment: default path, idempotent re-stage, collision deduplication, explicit dest
    const att1 = await h.agent.attachments.put(new TextEncoder().encode('first version'), {
      filename: 'report.txt',
      mime: 'text/plain',
    });
    const att2 = await h.agent.attachments.put(new TextEncoder().encode('second version'), {
      filename: 'report.txt',
      mime: 'text/plain',
    });
    const s1 = ws.stageAttachment(att1.id);
    expect(s1.entry.path).toBe('uploads/report.txt');
    const s1Again = ws.stageAttachment(att1.id);
    expect(s1Again.entry.path).toBe('uploads/report.txt');
    const s2 = ws.stageAttachment(att2.id);
    expect(s2.entry.path).toBe(`uploads/report-${att2.id.slice(0, 8)}.txt`);
    const sExplicit = ws.stageAttachment(att1.id, 'custom/renamed.txt');
    expect(sExplicit.entry.path).toBe('custom/renamed.txt');

    // exportAttachment promotes a workspace file into AttachmentStore
    ws.writeBytes('custom/exported.txt', new TextEncoder().encode('fresh workspace export'));
    const exported = await ws.exportAttachment('custom/exported.txt', { caption: 'Exported from workspace' });
    expect(exported.filename).toBe('exported.txt');
    expect(exported.mime).toBe('text/plain');
    expect(exported.caption).toBe('Exported from workspace');
    expect(h.agent.attachments.read(exported.id)?.toString('utf8')).toBe('fresh workspace export');
  });
});

describe('workspace_* built-in tools, private chat isolation, and proactive gate', () => {
  it('supports write, list, read (text + binary), import, attach (on assistant reply), and delete', async () => {
    h = await harness({
      settings: { global_permission: 'read_write' },
      scenarios: [
        {
          name: 'ws-attach-call',
          match: { last_user_regex: 'share the draft', has_tool_result: false },
          steps: [
            {
              tool_call: {
                name: 'workspace_attach',
                args: { path: 'notes/draft.md', caption: 'Project draft' },
              },
            },
          ],
        },
        {
          name: 'ws-attach-done',
          match: { last_user_regex: 'share the draft', has_tool_result: true },
          steps: [{ text: 'Attached the draft for you.' }],
        },
      ],
    });

    const ctx = { runId: 'r1', threadId: MAIN, trigger: 'user' as const };

    // Write UTF-8 text and binary files
    const wText = await h.agent.callTool(
      'workspace_write',
      { path: 'notes/draft.md', content: 'Hello workspace world!' },
      ctx,
    );
    expect('isError' in wText && wText.isError).not.toBe(true);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const wBin = await h.agent.callTool(
      'workspace_write',
      { path: 'img/pic.png', content: Buffer.from(pngBytes).toString('base64'), encoding: 'base64' },
      ctx,
    );
    expect('isError' in wBin && wBin.isError).not.toBe(true);

    // List recursively
    const listed = await h.agent.callTool('workspace_list', { recursive: true }, ctx);
    expect('content' in listed && listed.content).toContain('notes/draft.md');
    expect('content' in listed && listed.content).toContain('img/pic.png');

    // Read text with offset/limit
    const rText = await h.agent.callTool('workspace_read', { path: 'notes/draft.md', offset: 6, limit: 9 }, ctx);
    expect('content' in rText && rText.content).toContain('workspace');
    expect('data' in rText && (rText.data as { truncated: boolean }).truncated).toBe(true);

    // Read binary returns metadata instructing sandbox inspection
    const rBin = await h.agent.callTool('workspace_read', { path: 'img/pic.png' }, ctx);
    expect('isError' in rBin && rBin.isError).not.toBe(true);
    expect('data' in rBin && rBin.data).toMatchObject({
      path: 'img/pic.png',
      workspace_path: '/workspace/img/pic.png',
      binary: true,
    });
    expect('content' in rBin && rBin.content).toContain('/workspace/img/pic.png');

    // Import attachment into workspace
    const uploaded = await h.agent.attachments.put(new TextEncoder().encode('invoice #42'), {
      filename: 'invoice.txt',
      mime: 'text/plain',
    });
    const imp = await h.agent.callTool('workspace_import', { attachment_id: uploaded.id }, ctx);
    expect('data' in imp && imp.data).toMatchObject({
      path: 'uploads/invoice.txt',
      workspace_path: '/workspace/uploads/invoice.txt',
      filename: 'invoice.txt',
    });

    // Attach workspace file during a live run -> linked onto assistant reply node
    const { runId } = await h.agent.send(MAIN, { text: 'Please share the draft' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 10_000 });
    expect(out.run.status).toBe('ok');
    const reply = h.agent.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' AND kind = 'message'",
      runId,
    )[0];
    expect(reply?.attachments).toHaveLength(1);
    expect(reply?.attachments?.[0]).toMatchObject({ filename: 'draft.md', mime: 'text/markdown' });

    // Delete file and non-empty directory
    const delFail = await h.agent.callTool('workspace_delete', { path: 'notes' }, ctx);
    expect('isError' in delFail && delFail.isError).toBe(true);
    const delOk = await h.agent.callTool('workspace_delete', { path: 'notes', recursive: true }, ctx);
    expect('isError' in delOk && delOk.isError).not.toBe(true);
    expect(existsSync(join(h.workspaceDir, 'notes'))).toBe(false);
  });

  it('denies ALL workspace_* tools in private chat and gates mutating ones under proactive triggers', async () => {
    h = await harness({ settings: { global_permission: 'read_write' } });
    const allWsTools = [
      'workspace_list',
      'workspace_read',
      'workspace_write',
      'workspace_delete',
      'workspace_import',
      'workspace_attach',
    ];

    // Main thread sees all 6 workspace tools; private thread sees NONE of them.
    const mainNames = h.agent.tools.toolset('main').map((t) => t.name);
    const privateNames = h.agent.tools.toolset('private').map((t) => t.name);
    for (const name of allWsTools) {
      expect(mainNames, `main should have ${name}`).toContain(name);
      expect(privateNames, `private must not have ${name}`).not.toContain(name);
      expect(leavesNoTrace({ name, args: {}, annotations: { readOnlyHint: true } })).toBe(false);
    }

    // Calling workspace_list or workspace_read directly on private thread is denied.
    const privCtx = { runId: 'rp', threadId: PRIVATE, trigger: 'user' as const };
    const privList = await h.agent.callTool('workspace_list', {}, privCtx);
    expect('isError' in privList && privList.isError).toBe(true);
    const privWrite = await h.agent.callTool('workspace_write', { path: 'x.txt', content: 'no' }, privCtx);
    expect('isError' in privWrite && privWrite.isError).toBe(true);

    // Proactive gate check
    const inputs = (globalPermission: 'read_only' | 'read_write') => ({
      globalPermission,
      autoPayUnderUsd: null,
      frontierApproval: 'policy' as const,
    });
    for (const mutator of ['workspace_write', 'workspace_delete', 'workspace_import', 'workspace_attach']) {
      const call: ResolvedToolCall = {
        callId: 'c',
        name: mutator,
        args: {},
        annotations: { readOnlyHint: false, destructiveHint: mutator === 'workspace_delete' },
      };
      expect(evaluateGate(call, 'proactive', inputs('read_only')).kind, mutator).toBe('deny');
      expect(evaluateGate(call, 'proactive', inputs('read_write')).kind, mutator).toBe('approve');
      expect(evaluateGate(call, 'schedule', inputs('read_write')).kind, mutator).toBe('approve');
      expect(evaluateGate(call, 'worker', inputs('read_write')).kind, mutator).toBe('approve');
    }
    // workspace_delete is destructive even on interactive user turns when read_only
    expect(
      evaluateGate(
        {
          callId: 'c',
          name: 'workspace_delete',
          args: {},
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        'user',
        inputs('read_only'),
      ).kind,
    ).toBe('deny');
    // workspace_list and workspace_read remain allowed under proactive triggers
    for (const reader of ['workspace_list', 'workspace_read']) {
      expect(
        evaluateGate(
          { callId: 'c', name: reader, args: {}, annotations: { readOnlyHint: true } },
          'proactive',
          inputs('read_only'),
        ).kind,
      ).toBe('allow');
    }
  });
});

describe('context.ts & history.ts attachment visibility', () => {
  it('emits <attachment id=...> alongside image_url for vision images and surfaces assistant-produced attachments', async () => {
    h = await harness();
    // Valid minimal PNG header
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const imgAtt = await h.agent.attachments.put(png, { filename: 'whiteboard.png', mime: 'image/png' });
    const pdfAtt = await h.agent.attachments.put(new TextEncoder().encode('%PDF-1.4\n%ok\n%%EOF\n'), {
      filename: 'summary.pdf',
      mime: 'application/pdf',
    });

    const userNode = h.agent.nodes.insert(MAIN, {
      role: 'user',
      kind: 'message',
      content: 'Look at this whiteboard',
      attachment_ids: [imgAtt.id],
    });
    const assistantNode = h.agent.nodes.insert(MAIN, {
      role: 'assistant',
      kind: 'message',
      content: 'Here is the PDF report.',
      attachment_ids: [pdfAtt.id],
    });

    const { messages } = h.agent.assembler.renderNodes([userNode, assistantNode]);
    expect(messages).toHaveLength(2);

    // User message has BOTH the text part with <attachment id="..." .../> AND the image_url part
    const userMsg = messages[0] as ChatMessage;
    expect(Array.isArray(userMsg.content)).toBe(true);
    const parts = userMsg.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(parts[0]?.type).toBe('text');
    expect(parts[0]?.text).toContain(
      `<attachment id="${imgAtt.id}" name="whiteboard.png" type="image/png" bytes="${imgAtt.bytes}"/>`,
    );
    expect(parts[1]?.type).toBe('image_url');
    expect(parts[1]?.image_url?.url).toMatch(/^data:image\/png;base64,/);

    // Assistant message surfaces its produced attachment tag for subsequent turns
    const asstMsg = messages[1] as ChatMessage;
    expect(typeof asstMsg.content).toBe('string');
    expect(asstMsg.content).toContain('Here is the PDF report.');
    expect(asstMsg.content).toContain(
      `<attachment id="${pdfAtt.id}" name="summary.pdf" type="application/pdf" bytes="${pdfAtt.bytes}"/>`,
    );

    // history.ts renderNodeLine and history_read preserve full attachment IDs
    const userLine = renderNodeLine(userNode);
    expect(userLine).toContain(`[attachments: whiteboard.png (id=${imgAtt.id}, image/png, ${imgAtt.bytes}B)]`);
    const asstLine = renderNodeLine(assistantNode);
    expect(asstLine).toContain(`[attachments: summary.pdf (id=${pdfAtt.id}, application/pdf, ${pdfAtt.bytes}B)]`);

    const readRes = await h.agent.callTool(
      'history_read',
      { node_from: userNode.id, node_to: assistantNode.id },
      { runId: 'r-hist', threadId: MAIN, trigger: 'user' },
    );
    expect('content' in readRes && readRes.content).toContain(`id=${imgAtt.id}`);
    expect('content' in readRes && readRes.content).toContain(`id=${pdfAtt.id}`);
  });
});
