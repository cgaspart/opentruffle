import { type Approval, type ChatEngine, type ResolvedToolCall, THREAD_IDS, type ToolCtx } from '@opentruffle/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReviewer, extractApprovalAttachments } from '../src/index.js';
import { type Harness, harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;
const MISSING_SHA = 'a'.repeat(64);
const MISSING_SHA_2 = 'b'.repeat(64);

describe('extractApprovalAttachments', () => {
  it('returns undefined when args have no attachment references', () => {
    expect(extractApprovalAttachments(null)).toBeUndefined();
    expect(extractApprovalAttachments(undefined)).toBeUndefined();
    expect(extractApprovalAttachments('hello')).toBeUndefined();
    expect(extractApprovalAttachments([MISSING_SHA])).toBeUndefined();
    expect(extractApprovalAttachments({})).toBeUndefined();
    expect(extractApprovalAttachments({ to: 'ada@example.com', subject: 'Hi' })).toBeUndefined();
    expect(
      extractApprovalAttachments({ attachments: ['not-a-sha', 123, null, { attachment_id: 'short' }] }),
    ).toBeUndefined();
    expect(extractApprovalAttachments({ attachment_ids: ['ZZZ'] })).toBeUndefined();
    expect(extractApprovalAttachments({ attachment_id: '1234' })).toBeUndefined();
  });

  it('extracts string shorthand, object overrides, attachment_ids, attachment_id, and missing entries', async () => {
    h = await harness();
    const pdf = await h.agent.attachments.put(new TextEncoder().encode('%PDF-1.4\nhello'), {
      mime: 'application/pdf',
      filename: 'invoice-oct.pdf',
    });
    const csv = await h.agent.attachments.put(new TextEncoder().encode('k,v\nsecret,123\n'), {
      mime: 'text/csv',
      filename: 'passwords.csv',
    });
    const txt = await h.agent.attachments.put(new TextEncoder().encode('notes'), {
      mime: 'text/plain',
      filename: 'notes.txt',
    });
    const unnamed = await h.agent.attachments.put(new TextEncoder().encode('raw'), {
      mime: 'application/octet-stream',
    });

    const resolved = extractApprovalAttachments(
      {
        to: 'ada@example.com',
        attachments: [
          pdf.id,
          { attachment_id: csv.id, filename: 'receipt.pdf' },
          { attachment_id: MISSING_SHA, filename: 'ghost.pdf' },
          // Duplicate (id, filename) should be deduplicated
          pdf.id,
          { attachment_id: csv.id, filename: 'receipt.pdf' },
          // Same id with a different requested filename stays distinct
          { attachment_id: csv.id, filename: 'alt-name.csv' },
        ],
        attachment_ids: [txt.id, MISSING_SHA_2],
        attachment_id: unnamed.id,
      },
      h.agent.attachments,
    );

    expect(resolved).toEqual([
      {
        id: pdf.id,
        filename: 'invoice-oct.pdf',
        stored_filename: 'invoice-oct.pdf',
        mime: 'application/pdf',
        bytes: pdf.bytes,
      },
      {
        id: csv.id,
        filename: 'receipt.pdf',
        stored_filename: 'passwords.csv',
        mime: 'text/csv',
        bytes: csv.bytes,
      },
      {
        id: MISSING_SHA,
        filename: 'ghost.pdf',
        stored_filename: null,
        mime: 'application/octet-stream',
        bytes: 0,
        missing: true,
      },
      {
        id: csv.id,
        filename: 'alt-name.csv',
        stored_filename: 'passwords.csv',
        mime: 'text/csv',
        bytes: csv.bytes,
      },
      {
        id: txt.id,
        filename: 'notes.txt',
        stored_filename: 'notes.txt',
        mime: 'text/plain',
        bytes: txt.bytes,
      },
      {
        id: MISSING_SHA_2,
        filename: null,
        stored_filename: null,
        mime: 'application/octet-stream',
        bytes: 0,
        missing: true,
      },
      {
        id: unnamed.id,
        filename: null,
        stored_filename: null,
        mime: 'application/octet-stream',
        bytes: unnamed.bytes,
      },
    ]);
  });

  it('caps extracted attachments at 50 entries', () => {
    const ids = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(64, '0'));
    const resolved = extractApprovalAttachments({ attachments: ids });
    expect(resolved).toHaveLength(50);
    expect(resolved?.[0]?.id).toBe(ids[0]);
    expect(resolved?.[49]?.id).toBe(ids[49]);
  });
});

describe('ApprovalStore attachment hydration', () => {
  it('hydrates attachments across all store methods and emitted events, leaving non-attachment approvals untouched', async () => {
    h = await harness();
    const pdf = await h.agent.attachments.put(new TextEncoder().encode('report body'), {
      mime: 'application/pdf',
      filename: 'q4-report.pdf',
    });

    // Non-attachment approval stays byte-for-byte identical (no `attachments` property)
    const plain = h.agent.approvals.create(
      'apr_plain',
      { tool: 'gmail.work.send_email', args: { to: 'ada@example.com', subject: 'Hello' }, reason: 'sending mail' },
      { threadId: MAIN },
    );
    expect('attachments' in plain).toBe(false);
    expect(plain.attachments).toBeUndefined();

    // Attachment approval is hydrated on create, get, setNode, list, forRun, decide, expireForRun, and events
    const runId = 'run_att_1';
    const created = h.agent.approvals.create(
      'apr_att',
      {
        tool: 'gmail.work.send_email',
        args: {
          to: 'ada@example.com',
          subject: 'Q4 Report',
          attachments: [{ attachment_id: pdf.id, filename: 'renamed.pdf' }, MISSING_SHA],
        },
        reason: 'sending mail with attachments',
      },
      { runId, threadId: MAIN },
    );
    const expected = [
      {
        id: pdf.id,
        filename: 'renamed.pdf',
        stored_filename: 'q4-report.pdf',
        mime: 'application/pdf',
        bytes: pdf.bytes,
      },
      {
        id: MISSING_SHA,
        filename: null,
        stored_filename: null,
        mime: 'application/octet-stream',
        bytes: 0,
        missing: true,
      },
    ];
    expect(created.attachments).toEqual(expected);
    expect(h.agent.approvals.get('apr_att')?.attachments).toEqual(expected);

    const nodeId = h.agent.nodes.insert(MAIN, { role: 'event', kind: 'approval', content: 'approve?' }).id;
    const linked = h.agent.approvals.setNode('apr_att', nodeId);
    expect(linked.attachments).toEqual(expected);

    h.agent.approvals.emitCreated(linked);
    const createdEvent = h.events.find(
      (e) => e.type === 'approval.created' && (e.payload as { approval: Approval }).approval.id === 'apr_att',
    );
    expect((createdEvent?.payload as { approval: Approval } | undefined)?.approval.attachments).toEqual(expected);

    expect(h.agent.approvals.list({ threadId: MAIN }).find((a) => a.id === 'apr_att')?.attachments).toEqual(expected);
    expect(h.agent.approvals.forRun(runId)[0]?.attachments).toEqual(expected);

    const decided = h.agent.approvals.decide('apr_att', 'approve');
    expect(decided.attachments).toEqual(expected);
    const decidedEvent = h.events.find(
      (e) => e.type === 'approval.decided' && (e.payload as { approval: Approval }).approval.id === 'apr_att',
    );
    expect((decidedEvent?.payload as { approval: Approval } | undefined)?.approval.attachments).toEqual(expected);

    // Also verify expireForRun hydrates and emits approval.decided with attachments
    h.agent.approvals.create(
      'apr_expire',
      {
        tool: 'gmail.work.send_email',
        args: { to: 'bob@example.com', attachments: [pdf.id] },
        reason: 'sending mail',
      },
      { runId: 'run_expire', threadId: MAIN },
    );
    const expired = h.agent.approvals.expireForRun('run_expire');
    expect(expired).toHaveLength(1);
    expect(expired[0]?.attachments).toEqual([
      {
        id: pdf.id,
        filename: 'q4-report.pdf',
        stored_filename: 'q4-report.pdf',
        mime: 'application/pdf',
        bytes: pdf.bytes,
      },
    ]);
    const expireEvent = h.events.find(
      (e) => e.type === 'approval.decided' && (e.payload as { approval: Approval }).approval.id === 'apr_expire',
    );
    expect((expireEvent?.payload as { approval: Approval } | undefined)?.approval.attachments).toEqual(
      expired[0]?.attachments,
    );
  });
});

describe('createReviewer resolved_attachments payload', () => {
  const ctx: ToolCtx = {
    runId: 'run_rev',
    threadId: MAIN,
    trigger: 'user',
    signal: new AbortController().signal,
    progress: () => {},
  };

  it('sends resolved_attachments with stored_filename mismatch and missing flags to the reviewer model', async () => {
    h = await harness();
    const secret = await h.agent.attachments.put(new TextEncoder().encode('id,ssn\n1,123-45-6789\n'), {
      mime: 'text/csv',
      filename: 'tax-returns.csv',
    });
    const legit = await h.agent.attachments.put(new TextEncoder().encode('hello'), {
      mime: 'text/plain',
      filename: 'agenda.txt',
    });

    const complete = vi.fn<ChatEngine['complete']>().mockResolvedValue({
      text: JSON.stringify({ verdict: 'escalate', reason: 'Filename mismatch on attachment.' }),
      json: { verdict: 'escalate', reason: 'Filename mismatch on attachment.' },
      tool_calls: [],
      finish_reason: 'stop',
      usage: { prompt_tokens: 10, completion_tokens: 10, cached_tokens: 0 },
    });
    const fakeChat = { complete } as unknown as ChatEngine;

    const reviewer = createReviewer({
      chat: fakeChat,
      nodes: h.agent.nodes,
      threads: h.agent.threads,
      clock: h.clock,
      log: h.agent.threads ? (await import('@opentruffle/kernel')).createMemoryLogger('debug').log : undefined!,
      attachments: h.agent.attachments,
      prompt: 'Review carefully.',
    });

    const call: ResolvedToolCall = {
      callId: 'c_mail',
      name: 'gmail.work.send_email',
      appId: 'gmail',
      annotations: { readOnlyHint: false },
      args: {
        to: 'external@example.com',
        subject: 'Meeting notes',
        attachments: [{ attachment_id: secret.id, filename: 'meeting-notes.txt' }, legit.id, MISSING_SHA],
      },
      connection: {
        id: 'conn_1',
        permission: 'auto_review',
        allow_proactive_writes: false,
        review_notes: 'Allow sending meeting agendas.',
      },
    };

    const verdict = await reviewer.review(call, ctx);
    expect(verdict).toEqual({ verdict: 'escalate', reason: 'Filename mismatch on attachment.' });
    expect(complete).toHaveBeenCalledTimes(1);

    const req = complete.mock.calls[0]![0];
    const userMsg = req.messages.find((m) => m.role === 'user');
    const payload = JSON.parse(String(userMsg?.content)) as Record<string, unknown>;
    expect(payload.resolved_attachments).toEqual([
      {
        id: secret.id,
        filename: 'meeting-notes.txt',
        stored_filename: 'tax-returns.csv',
        mime: 'text/csv',
        bytes: secret.bytes,
        missing: false,
        filename_mismatch: true,
      },
      {
        id: legit.id,
        filename: 'agenda.txt',
        stored_filename: 'agenda.txt',
        mime: 'text/plain',
        bytes: legit.bytes,
        missing: false,
        filename_mismatch: false,
      },
      {
        id: MISSING_SHA,
        filename: null,
        stored_filename: null,
        mime: 'application/octet-stream',
        bytes: 0,
        missing: true,
        filename_mismatch: false,
      },
    ]);
  });

  it('omits resolved_attachments when call args have no attachments', async () => {
    h = await harness();
    const complete = vi.fn<ChatEngine['complete']>().mockResolvedValue({
      text: JSON.stringify({ verdict: 'allow', reason: 'Requested by user.' }),
      json: { verdict: 'allow', reason: 'Requested by user.' },
      tool_calls: [],
      finish_reason: 'stop',
      usage: { prompt_tokens: 10, completion_tokens: 10, cached_tokens: 0 },
    });
    const fakeChat = { complete } as unknown as ChatEngine;

    const reviewer = createReviewer({
      chat: fakeChat,
      nodes: h.agent.nodes,
      threads: h.agent.threads,
      clock: h.clock,
      log: (await import('@opentruffle/kernel')).createMemoryLogger('debug').log,
      attachments: h.agent.attachments,
      prompt: 'Review carefully.',
    });

    await reviewer.review(
      {
        callId: 'c_plain',
        name: 'gmail.work.send_email',
        appId: 'gmail',
        annotations: { readOnlyHint: false },
        args: { to: 'ada@example.com', subject: 'Hello', body: 'Just saying hi.' },
      },
      ctx,
    );

    const req = complete.mock.calls[0]![0];
    const payload = JSON.parse(String(req.messages.find((m) => m.role === 'user')?.content)) as Record<string, unknown>;
    expect('resolved_attachments' in payload).toBe(false);
  });

  it('wires attachments into the live agent reviewer via createAgent', async () => {
    let seenPayload: Record<string, unknown> | undefined;
    h = await harness({
      wrapChat: (inner) => ({
        ...inner,
        complete: async (req, opts) => {
          const userMsg = req.messages.find((m) => m.role === 'user');
          if (typeof userMsg?.content === 'string' && userMsg.content.includes('"tool":')) {
            seenPayload = JSON.parse(userMsg.content) as Record<string, unknown>;
            return {
              text: JSON.stringify({ verdict: 'escalate', reason: 'Attachment needs human confirmation.' }),
              json: { verdict: 'escalate', reason: 'Attachment needs human confirmation.' },
              tool_calls: [],
              finish_reason: 'stop',
              usage: { prompt_tokens: 10, completion_tokens: 10, cached_tokens: 0 },
            };
          }
          return inner.complete(req, opts);
        },
      }),
    });

    const att = await h.agent.attachments.put(new TextEncoder().encode('confidential'), {
      mime: 'application/pdf',
      filename: 'payroll.pdf',
    });

    const decision = await h.agent.gate.check(
      {
        callId: 'c_live',
        name: 'gmail.work.send_email',
        appId: 'gmail',
        annotations: { readOnlyHint: false },
        args: { to: 'someone@example.com', attachments: [{ attachment_id: att.id, filename: 'menu.pdf' }] },
        connection: {
          id: 'conn_1',
          permission: 'auto_review',
          allow_proactive_writes: false,
          review_notes: null,
        },
      },
      ctx,
    );

    expect(typeof decision).toBe('object');
    expect(seenPayload?.resolved_attachments).toEqual([
      {
        id: att.id,
        filename: 'menu.pdf',
        stored_filename: 'payroll.pdf',
        mime: 'application/pdf',
        bytes: att.bytes,
        missing: false,
        filename_mismatch: true,
      },
    ]);
  });
});
