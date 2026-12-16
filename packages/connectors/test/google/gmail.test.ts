import type { ContextSink } from '@opentruffle/shared';
import PostalMime from 'postal-mime';
import { afterEach, describe, expect, it } from 'vitest';
import { createGmailApp, GMAIL_APP_ID } from '../../src/google/index.js';
import { MAX_OUTBOUND_ATTACHMENT_BYTES } from '../../src/imap/attachments.js';
import {
  attBuffer,
  call,
  type FakeAttachmentStore,
  fakeAttachments,
  fakeConn,
  memorySink,
  mockHttp,
  toolCtx,
} from '../mail-helpers.js';

const ORIGIN = 'https://gmail.googleapis.com';
const BASE = '/gmail/v1/users/me';
const UPLOAD_BASE = '/upload/gmail/v1/users/me';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const JSON_HDR = { headers: { 'content-type': 'application/json' } };

function message(
  id: string,
  o: {
    from?: string;
    subject?: string;
    text?: string;
    html?: string;
    labels?: string[];
    date?: number;
    extraHeaders?: { name: string; value: string }[];
  } = {},
) {
  const headers = [
    { name: 'From', value: o.from ?? 'Alice Example <alice@example.com>' },
    { name: 'To', value: 'Me <me@example.com>' },
    { name: 'Subject', value: o.subject ?? `Subject ${id}` },
    { name: 'Date', value: 'Mon, 07 Dec 2026 10:00:00 +0000' },
    { name: 'Message-ID', value: `<${id}@mail.example.com>` },
    ...(o.extraHeaders ?? []),
  ];
  const parts = [
    ...(o.text !== undefined
      ? [{ partId: '0.0', mimeType: 'text/plain', filename: '', body: { size: o.text.length, data: b64(o.text) } }]
      : []),
    ...(o.html !== undefined
      ? [{ partId: '0.1', mimeType: 'text/html', filename: '', body: { size: o.html.length, data: b64(o.html) } }]
      : []),
  ];
  return {
    id,
    threadId: `t-${id}`,
    labelIds: o.labels ?? ['INBOX', 'UNREAD'],
    snippet: `snippet of ${id} &amp; more`,
    historyId: '900',
    internalDate: String(o.date ?? Date.UTC(2026, 11, 7, 10)),
    payload: {
      mimeType: 'multipart/mixed',
      headers,
      parts: [
        { partId: '0', mimeType: 'multipart/alternative', parts },
        {
          partId: '1',
          mimeType: 'application/pdf',
          filename: 'invoice.pdf',
          headers: [{ name: 'Content-Disposition', value: 'attachment; filename="invoice.pdf"' }],
          body: { attachmentId: 'att-1', size: 20480 },
        },
      ],
    },
  };
}

let mocks: ReturnType<typeof mockHttp>[] = [];
afterEach(async () => {
  for (const m of mocks) await m.agent.close();
  mocks = [];
});

function setup(o: { cursor?: string; token?: string | null; attachments?: FakeAttachmentStore } = {}) {
  const http = mockHttp();
  mocks.push(http);
  const conn = fakeConn({
    appId: GMAIL_APP_ID,
    secrets: { access_token: o.token === null ? undefined : (o.token ?? 'tok-1'), account_email: 'me@example.com' },
    fetch: http.fetch,
    ...(o.cursor ? { cursor: o.cursor } : {}),
    ...(o.attachments ? { attachments: o.attachments } : {}),
  });
  const app = createGmailApp({ retryBaseMs: 1, now: () => Date.UTC(2026, 11, 8, 12) });
  const pool = http.agent.get(ORIGIN);
  return { http, conn, app, pool, tools: app.foreground!(conn) };
}

const starts = (prefix: string) => (p: string) => p === prefix || p.startsWith(`${prefix}?`);

/** A fetch that never answers; it rejects with the abort reason once its signal fires. */
const hangingFetch = ((_input: unknown, init?: RequestInit) =>
  new Promise((_resolve, reject) => {
    if (init?.signal?.aborted) reject(init.signal.reason);
    else init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  })) as unknown as typeof fetch;

describe('Gmail tools', () => {
  it('declares tools with JSON schemas and read/write annotations', () => {
    const { tools } = setup();
    const names = tools.map((t) => t.name);
    expect(names).toEqual([
      'search',
      'read_message',
      'download_attachment',
      'read_thread',
      'send_email',
      'create_draft',
      'modify_messages',
      'trash_message',
      'list_labels',
      'find_contact',
    ]);
    const send = tools.find((t) => t.name === 'send_email')!;
    expect(send.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(send.inputSchema.type).toBe('object');
    expect(Object.keys(send.inputSchema.properties as object)).toContain('reply_to_message_id');
    expect(Object.keys(send.inputSchema.properties as object)).toContain('attachments');
    expect(tools.find((t) => t.name === 'search')!.annotations.readOnlyHint).toBe(true);
  });

  it('downloads an attachment into the attachment store', async () => {
    const { pool, conn } = setup();
    const stored: { bytes: Uint8Array; o: unknown }[] = [];
    const withStore = {
      ...conn,
      attachments: {
        async put(bytes: Uint8Array, o?: { mime?: string; filename?: string; caption?: string }) {
          stored.push({ bytes, o });
          return {
            id: 'a'.repeat(64),
            mime: o?.mime ?? 'application/octet-stream',
            bytes: bytes.byteLength,
            filename: o?.filename ?? null,
            caption: o?.caption ?? null,
            thumb_id: null,
            created_at: 1,
          };
        },
        putFile: async () => {
          throw new Error('unused');
        },
        get: () => undefined,
        read: () => null,
      },
    };
    const tools = createGmailApp({ retryBaseMs: 1 }).foreground!(withStore);
    pool
      .intercept({ path: starts(`${BASE}/messages/m1`), method: 'GET' })
      .reply(200, JSON.stringify(message('m1', { text: 'see attached' })), JSON_HDR);
    pool
      .intercept({ path: starts(`${BASE}/messages/m1/attachments/att-1`), method: 'GET' })
      .reply(200, JSON.stringify({ size: 7, data: b64('%PDF-1.') }), JSON_HDR);
    const r = await call(tools, 'download_attachment', { id: 'm1', filename: 'invoice.pdf' });
    expect(r.isError).toBeFalsy();
    expect(Buffer.from(stored[0]!.bytes).toString()).toBe('%PDF-1.');
    expect(stored[0]!.o).toMatchObject({ mime: 'application/pdf', filename: 'invoice.pdf' });
    expect(r.data).toMatchObject({ attachment_id: 'a'.repeat(64), filename: 'invoice.pdf', bytes: 7 });
    const missing = await call(tools, 'download_attachment', { id: 'm1' });
    expect(missing.isError).toBe(true);
  });

  it('searches with Gmail syntax and returns senders, subjects and snippets', async () => {
    const { pool, tools } = setup();
    let listPath = '';
    let auth = '';
    pool.intercept({ path: starts(`${BASE}/messages`), method: 'GET' }).reply((opts) => {
      listPath = opts.path;
      auth = String((opts.headers as Record<string, string>).authorization);
      return {
        statusCode: 200,
        data: JSON.stringify({
          messages: [
            { id: 'm1', threadId: 't-m1' },
            { id: 'm2', threadId: 't-m2' },
          ],
          nextPageToken: 'p2',
        }),
        responseOptions: JSON_HDR,
      };
    });
    for (const id of ['m1', 'm2']) {
      pool
        .intercept({ path: starts(`${BASE}/messages/${id}`), method: 'GET' })
        .reply(200, JSON.stringify(message(id, { subject: `Hello ${id}`, labels: ['INBOX', 'STARRED'] })), JSON_HDR);
    }
    const r = await call(tools, 'search', { query: 'from:alice newer_than:7d', max_results: 5 });
    expect(r.isError).toBeFalsy();
    expect(auth).toBe('Bearer tok-1');
    const q = new URL(`https://x${listPath}`).searchParams;
    expect(q.get('q')).toBe('from:alice newer_than:7d');
    expect(q.get('maxResults')).toBe('5');
    expect(r.content).toContain('Alice Example <alice@example.com>');
    expect(r.content).toContain('"Hello m2"');
    expect(r.content).toContain('snippet of m1 & more');
    expect(r.content).toContain('page_token "p2"');
    const data = r.data as { messages: { id: string; flagged: boolean }[]; next_page_token: string };
    expect(data.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(data.messages[0]!.flagged).toBe(true);
    expect(data.next_page_token).toBe('p2');
  });

  it('reads a message: plain text body, attachments, citation', async () => {
    const { pool, tools } = setup();
    pool
      .intercept({ path: starts(`${BASE}/messages/m1`), method: 'GET' })
      .reply(
        200,
        JSON.stringify(message('m1', { text: 'Hi there,\r\nthe invoice is attached.', html: '<p>ignored</p>' })),
        JSON_HDR,
      );
    const r = await call(tools, 'read_message', { id: 'm1' });
    expect(r.content).toContain('Subject: Subject m1');
    expect(r.content).toContain('the invoice is attached.');
    expect(r.content).not.toContain('ignored');
    expect(r.content).toContain('invoice.pdf (application/pdf, 20 KB)');
    expect(r.citations?.[0]).toMatchObject({
      owner_type: 'email',
      owner_id: 'm1',
      uri: 'https://mail.google.com/mail/?authuser=me%40example.com#all/m1',
    });
  });

  it('renders HTML-only bodies as text with links', async () => {
    const { pool, tools } = setup();
    pool.intercept({ path: starts(`${BASE}/messages/m3`), method: 'GET' }).reply(
      200,
      JSON.stringify(
        message('m3', {
          html: '<html><style>p{}</style><p>Your order &amp; receipt</p><a href="https://shop.example/track">Track it</a></html>',
        }),
      ),
      JSON_HDR,
    );
    const r = await call(tools, 'read_message', { id: 'm3' });
    expect(r.content).toContain('Your order & receipt');
    expect(r.content).toContain('Track it (https://shop.example/track)');
    expect(r.content).not.toContain('p{}');
  });

  it('replies in-thread with In-Reply-To/References, default recipients and Re: subject', async () => {
    const { pool, tools } = setup();
    pool.intercept({ path: starts(`${BASE}/messages/orig`), method: 'GET' }).reply(
      200,
      JSON.stringify(
        message('orig', {
          text: 'Can we meet Tuesday?',
          subject: 'Lunch',
          extraHeaders: [
            { name: 'Cc', value: 'Bob <bob@example.com>, me@example.com' },
            { name: 'References', value: '<root@mail.example.com>' },
          ],
        }),
      ),
      JSON_HDR,
    );
    pool
      .intercept({ path: starts(`${BASE}/profile`), method: 'GET' })
      .reply(200, JSON.stringify({ emailAddress: 'me@example.com', historyId: '1' }), JSON_HDR);
    let sent: { raw: string; threadId?: string } | undefined;
    pool.intercept({ path: `${BASE}/messages/send`, method: 'POST' }).reply((opts) => {
      sent = JSON.parse(String(opts.body));
      return { statusCode: 200, data: JSON.stringify({ id: 'new1', threadId: 't-orig' }), responseOptions: JSON_HDR };
    });
    const r = await call(tools, 'send_email', {
      reply_to_message_id: 'orig',
      reply_all: true,
      body: 'Tuesday works.',
      quote_original: true,
    });
    expect(r.isError).toBeFalsy();
    expect(sent?.threadId).toBe('t-orig');
    const mail = await PostalMime.parse(Buffer.from(sent!.raw, 'base64url'));
    expect(mail.subject).toBe('Re: Lunch');
    expect(mail.inReplyTo).toBe('<orig@mail.example.com>');
    expect(mail.references).toContain('<root@mail.example.com>');
    expect(mail.references).toContain('<orig@mail.example.com>');
    expect(mail.to?.map((a) => a.address)).toEqual(['alice@example.com']);
    expect(mail.cc?.map((a) => a.address)).toEqual(['bob@example.com']);
    expect(mail.text).toContain('Tuesday works.');
    expect(mail.text).toContain('> Can we meet Tuesday?');
    expect(r.data).toMatchObject({ id: 'new1', subject: 'Re: Lunch' });
  });

  it('keeps Bcc in the raw message so Gmail delivers to it, and refuses mail without recipients', async () => {
    const { pool, tools } = setup();
    let raw = '';
    pool.intercept({ path: `${BASE}/drafts`, method: 'POST' }).reply((opts) => {
      raw = JSON.parse(String(opts.body)).message.raw;
      return {
        statusCode: 200,
        data: JSON.stringify({ id: 'd1', message: { id: 'm9', threadId: 't9' } }),
        responseOptions: JSON_HDR,
      };
    });
    const r = await call(tools, 'create_draft', {
      to: 'a@example.com',
      bcc: ['b@example.com'],
      subject: 'Hi',
      body: 'x',
    });
    expect(r.data).toMatchObject({ draft_id: 'd1' });
    expect(Buffer.from(raw, 'base64url').toString()).toMatch(/^Bcc: b@example\.com/m);
    const bad = await call(tools, 'send_email', { body: 'x' });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('recipient');
  });

  it('sends and drafts small emails with attachments over the JSON endpoint', async () => {
    const store = fakeAttachments();
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]);
    const pdf = store.seed(pdfBytes, { mime: 'application/pdf', filename: 'invoice.pdf' });
    const { pool, tools } = setup({ attachments: store });

    let sentBody: { raw: string; threadId?: string } | undefined;
    pool.intercept({ path: `${BASE}/messages/send`, method: 'POST' }).reply((opts) => {
      sentBody = JSON.parse(String(opts.body));
      return { statusCode: 200, data: JSON.stringify({ id: 'm-att', threadId: 't-att' }), responseOptions: JSON_HDR };
    });

    const r = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Attached invoice',
      body: 'Please find attached.',
      attachments: [{ attachment_id: pdf.id, filename: 'หนังสือเดินทาง.pdf' }],
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('with 1 attachment(s): หนังสือเดินทาง.pdf');
    expect(r.data).toMatchObject({
      id: 'm-att',
      attachment_count: 1,
      attachments: [
        { attachment_id: pdf.id, filename: 'หนังสือเดินทาง.pdf', mime: 'application/pdf', bytes: pdfBytes.length },
      ],
    });
    const parsed = await PostalMime.parse(Buffer.from(sentBody!.raw, 'base64url'));
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]!.filename).toBe('หนังสือเดินทาง.pdf');
    expect(attBuffer(parsed.attachments[0]!.content)).toEqual(pdfBytes);

    let draftBody: { message: { raw: string } } | undefined;
    pool.intercept({ path: `${BASE}/drafts`, method: 'POST' }).reply((opts) => {
      draftBody = JSON.parse(String(opts.body));
      return {
        statusCode: 200,
        data: JSON.stringify({ id: 'd-att', message: { id: 'm-d', threadId: 't-d' } }),
        responseOptions: JSON_HDR,
      };
    });
    const dr = await call(tools, 'create_draft', {
      to: 'bob@example.com',
      subject: 'Draft invoice',
      body: 'Draft body',
      attachments: [pdf.id],
    });
    expect(dr.isError).toBeFalsy();
    expect(dr.content).toContain('with 1 attachment(s): invoice.pdf');
    expect(dr.data).toMatchObject({ draft_id: 'd-att', attachment_count: 1 });
    const parsedDraft = await PostalMime.parse(Buffer.from(draftBody!.message.raw, 'base64url'));
    expect(parsedDraft.attachments).toHaveLength(1);
    expect(parsedDraft.attachments[0]!.filename).toBe('invoice.pdf');
    expect(attBuffer(parsedDraft.attachments[0]!.content)).toEqual(pdfBytes);
  });

  it('uses Gmail multipart upload endpoint for large attachments (> 3 MiB MIME) in send_email and create_draft', async () => {
    const store = fakeAttachments();
    // 2.5 MiB binary expands to ~3.4 MiB base64 in RFC 5322, crossing GMAIL_SIMPLE_SEND_MAX_BYTES (3 MiB).
    const bigBytes = Buffer.alloc(2.5 * 1024 * 1024);
    for (let i = 0; i < bigBytes.length; i += 4096) bigBytes[i] = (i >>> 12) & 0xff;
    const big = store.seed(bigBytes, { mime: 'application/pdf', filename: 'large-report.pdf' });
    const { pool, tools } = setup({ attachments: store });

    const parseMultipart = (contentType: string, rawBody: unknown) => {
      const m = /multipart\/related;\s*boundary=([^\s;]+)/i.exec(contentType);
      expect(m).toBeTruthy();
      const boundary = m![1]!;
      const buf = Buffer.isBuffer(rawBody)
        ? rawBody
        : rawBody instanceof Uint8Array
          ? Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
          : Buffer.from(String(rawBody), 'utf8');
      const delim = Buffer.from(`--${boundary}\r\n`, 'utf8');
      const endDelim = Buffer.from(`\r\n--${boundary}--`, 'utf8');
      const first = buf.indexOf(delim);
      const second = buf.indexOf(delim, first + delim.length);
      const end = buf.indexOf(endDelim, second + delim.length);
      expect(first).toBe(0);
      expect(second).toBeGreaterThan(first);
      expect(end).toBeGreaterThan(second);
      const part1 = buf.subarray(first + delim.length, second - 2).toString('utf8'); // strip \r\n before second boundary
      const part2 = buf.subarray(second + delim.length, end);
      const sep = Buffer.from('\r\n\r\n', 'utf8');
      const p1Split = part1.indexOf('\r\n\r\n');
      const p2Split = part2.indexOf(sep);
      return {
        metaHeader: part1.slice(0, p1Split),
        metaJson: JSON.parse(part1.slice(p1Split + 4)),
        mimeHeader: part2.subarray(0, p2Split).toString('utf8'),
        rawMime: part2.subarray(p2Split + 4),
      };
    };

    // 1. Reply send_email over /upload/gmail/v1/users/me/messages/send?uploadType=multipart
    pool
      .intercept({ path: starts(`${BASE}/messages/orig`), method: 'GET' })
      .reply(200, JSON.stringify(message('orig', { subject: 'Big file', text: 'Send it' })), JSON_HDR);
    pool
      .intercept({ path: starts(`${BASE}/profile`), method: 'GET' })
      .reply(200, JSON.stringify({ emailAddress: 'me@example.com', historyId: '1' }), JSON_HDR);
    let sendCapture: { contentType: string; body: unknown } | undefined;
    pool.intercept({ path: `${UPLOAD_BASE}/messages/send?uploadType=multipart`, method: 'POST' }).reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      sendCapture = { contentType: String(headers['content-type']), body: opts.body };
      return { statusCode: 200, data: JSON.stringify({ id: 'm-big', threadId: 't-orig' }), responseOptions: JSON_HDR };
    });

    const sentRes = await call(tools, 'send_email', {
      reply_to_message_id: 'orig',
      body: 'Attached the large PDF.',
      attachments: [big.id],
    });
    expect(sentRes.isError).toBeFalsy();
    expect(sentRes.data).toMatchObject({ id: 'm-big', thread_id: 't-orig', attachment_count: 1 });
    expect(sendCapture).toBeDefined();
    const sentMp = parseMultipart(sendCapture!.contentType, sendCapture!.body);
    expect(sentMp.metaHeader).toMatch(/content-type:\s*application\/json/i);
    expect(sentMp.metaJson).toEqual({ threadId: 't-orig' });
    expect(sentMp.mimeHeader).toMatch(/content-type:\s*message\/rfc822/i);
    const parsedBig = await PostalMime.parse(sentMp.rawMime);
    expect(parsedBig.attachments).toHaveLength(1);
    expect(parsedBig.attachments[0]!.filename).toBe('large-report.pdf');
    expect(attBuffer(parsedBig.attachments[0]!.content).equals(bigBytes)).toBe(true);

    // 2. create_draft over /upload/gmail/v1/users/me/drafts?uploadType=multipart
    let draftCapture: { contentType: string; body: unknown } | undefined;
    pool.intercept({ path: `${UPLOAD_BASE}/drafts?uploadType=multipart`, method: 'POST' }).reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      draftCapture = { contentType: String(headers['content-type']), body: opts.body };
      return {
        statusCode: 200,
        data: JSON.stringify({ id: 'd-big', message: { id: 'm-dbig', threadId: 't-dbig' } }),
        responseOptions: JSON_HDR,
      };
    });

    const draftRes = await call(tools, 'create_draft', {
      to: 'bob@example.com',
      subject: 'Large draft',
      body: 'Draft with large PDF',
      attachments: [big.id],
    });
    expect(draftRes.isError).toBeFalsy();
    expect(draftRes.data).toMatchObject({ draft_id: 'd-big', attachment_count: 1 });
    expect(draftCapture).toBeDefined();
    const draftMp = parseMultipart(draftCapture!.contentType, draftCapture!.body);
    expect(draftMp.metaJson).toEqual({ message: {} });
    expect(draftMp.mimeHeader).toMatch(/content-type:\s*message\/rfc822/i);
    const parsedDraftBig = await PostalMime.parse(draftMp.rawMime);
    expect(parsedDraftBig.attachments).toHaveLength(1);
    expect(attBuffer(parsedDraftBig.attachments[0]!.content).equals(bigBytes)).toBe(true);
  });

  it('validates Gmail outbound attachments before calling Gmail API or read()', async () => {
    const store = fakeAttachments();
    const oversized = store.seed(Buffer.from('placeholder'), {
      mime: 'application/pdf',
      filename: 'too-big.pdf',
      metaBytes: MAX_OUTBOUND_ATTACHMENT_BYTES + 1,
    });
    const { tools } = setup({ attachments: store });
    const tooBig = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: [oversized.id],
    });
    expect(tooBig.isError).toBe(true);
    expect(tooBig.content).toContain('too large');
    expect(store.readCalls).toEqual([]);

    const noStore = setup();
    const r501 = await call(noStore.tools, 'create_draft', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: ['a'.repeat(64)],
    });
    expect(r501.isError).toBe(true);
    expect(r501.content).toContain('attachment storage is not available');
  });

  it('modifies messages by label name and validates unknown labels', async () => {
    const { pool, tools } = setup();
    pool.intercept({ path: `${BASE}/labels`, method: 'GET' }).reply(
      200,
      JSON.stringify({
        labels: [
          { id: 'INBOX', name: 'INBOX', type: 'system' },
          { id: 'Label_7', name: 'Receipts', type: 'user' },
        ],
      }),
      JSON_HDR,
    );
    let body: { ids: string[]; addLabelIds: string[]; removeLabelIds: string[] } | undefined;
    pool.intercept({ path: `${BASE}/messages/batchModify`, method: 'POST' }).reply((opts) => {
      body = JSON.parse(String(opts.body));
      return { statusCode: 204, data: '' };
    });
    const r = await call(tools, 'modify_messages', {
      ids: ['m1', 'm2'],
      archive: true,
      read: true,
      add_labels: ['receipts'],
    });
    expect(r.isError).toBeFalsy();
    expect(body).toEqual({ ids: ['m1', 'm2'], addLabelIds: ['Label_7'], removeLabelIds: ['INBOX', 'UNREAD'] });
    const bad = await call(tools, 'modify_messages', { ids: 'm1', add_labels: ['Nope'] });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('unknown Gmail label "Nope"; labels: Receipts');
  });

  it('reports a 401 as an auth failure (A5) and returns an error result', async () => {
    const { pool, tools, conn } = setup();
    pool
      .intercept({ path: starts(`${BASE}/messages`), method: 'GET' })
      .reply(
        401,
        JSON.stringify({ error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' } }),
        JSON_HDR,
      );
    const r = await call(tools, 'search', { query: 'x' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('reconnect');
    expect(conn.authFailures).toHaveLength(1);
    expect(conn.authFailures[0]).toContain('Invalid Credentials');
  });

  it('treats a missing scope as an auth failure', async () => {
    const { pool, tools, conn } = setup();
    pool.intercept({ path: starts(`${BASE}/messages`), method: 'GET' }).reply(
      403,
      JSON.stringify({
        error: {
          code: 403,
          message: 'Request had insufficient authentication scopes.',
          status: 'PERMISSION_DENIED',
          details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }],
        },
      }),
      JSON_HDR,
    );
    const r = await call(tools, 'search', {});
    expect(r.isError).toBe(true);
    expect(conn.authFailures).toHaveLength(1);
  });

  it('retries rate limits and 5xx on reads', async () => {
    const { pool, tools } = setup();
    pool
      .intercept({ path: `${BASE}/labels`, method: 'GET' })
      .reply(429, JSON.stringify({ error: { code: 429, message: 'slow down' } }), { headers: { 'retry-after': '0' } });
    pool.intercept({ path: `${BASE}/labels`, method: 'GET' }).reply(503, 'unavailable');
    pool
      .intercept({ path: `${BASE}/labels`, method: 'GET' })
      .reply(200, JSON.stringify({ labels: [{ id: 'L1', name: 'Work', type: 'user' }] }), JSON_HDR);
    const r = await call(tools, 'list_labels', {});
    expect(r.content).toContain('User labels: Work');
  });

  it('does not re-send a message after a 5xx', async () => {
    const { pool, tools } = setup();
    let posts = 0;
    pool
      .intercept({ path: `${BASE}/messages/send`, method: 'POST' })
      .reply(() => {
        posts++;
        return { statusCode: 503, data: 'oops' };
      })
      .persist();
    const r = await call(tools, 'send_email', { to: 'a@example.com', subject: 's', body: 'b' });
    expect(r.isError).toBe(true);
    expect(posts).toBe(1);
  });

  it('reports a request timeout as a timeout, not as a cancellation', async () => {
    const conn = fakeConn({ appId: GMAIL_APP_ID, secrets: { access_token: 'tok-1' }, fetch: hangingFetch });
    const tools = createGmailApp({ retryBaseMs: 1, timeoutMs: 20 }).foreground!(conn);
    const r = await call(tools, 'send_email', { to: 'a@example.com', subject: 's', body: 'b' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('timed out after 20 ms');
    // Gmail may have accepted the message before it stopped answering.
    expect(r.content).toContain('may or may not have taken effect');
    // A read that timed out has nothing to double-check.
    expect((await call(tools, 'list_labels', {})).content).toBe('list_labels: GET labels timed out after 20 ms.');
    // A run the user stopped still reads as cancelled.
    const stop = new AbortController();
    const pending = call(tools, 'list_labels', {}, toolCtx(stop.signal));
    stop.abort();
    expect((await pending).content).toBe('cancelled');
  });

  it('lets a rejected OAuth refresh propagate so apps can count it', async () => {
    const { tools, conn } = setup();
    conn.secret = async () => {
      const e = new Error('invalid_grant');
      e.name = 'OAuthError';
      throw e;
    };
    await expect(call(tools, 'list_labels', {})).rejects.toThrow('invalid_grant');
  });

  it('rejects invalid arguments without calling Gmail', async () => {
    const { tools } = setup();
    const r = await call(tools, 'search', { max_results: 500 });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('max_results');
  });

  it('finds contacts across saved and other contacts', async () => {
    const { http, tools } = setup();
    const people = http.agent.get('https://people.googleapis.com');
    people.intercept({ path: starts('/v1/people:searchContacts'), method: 'GET' }).reply(
      200,
      JSON.stringify({
        results: [
          {
            person: {
              names: [{ displayName: 'Dana Scully' }],
              emailAddresses: [{ value: 'dana@fbi.gov' }],
              organizations: [{ name: 'FBI', title: 'Agent' }],
            },
          },
        ],
      }),
      JSON_HDR,
    );
    people.intercept({ path: starts('/v1/otherContacts:search'), method: 'GET' }).reply(
      200,
      JSON.stringify({
        results: [
          { person: { names: [{ displayName: 'Dana S.' }], emailAddresses: [{ value: 'dana@fbi.gov' }] } },
          { person: { emailAddresses: [{ value: 'd.other@example.com' }] } },
        ],
      }),
      JSON_HDR,
    );
    const r = await call(tools, 'find_contact', { query: 'dana' });
    expect(r.content).toContain('Dana Scully: dana@fbi.gov — Agent, FBI');
    expect((r.data as { contacts: unknown[] }).contacts).toHaveLength(2);
  });
});

describe('Gmail background cycle', () => {
  const run = (
    app: ReturnType<typeof createGmailApp>,
    conn: ReturnType<typeof fakeConn>,
    sink: ContextSink,
    signal = new AbortController().signal,
  ) => app.background!.cycle(conn, sink, signal);

  it('first cycle backfills recent inbox mail oldest first and stores the history id', async () => {
    const { pool, app, conn } = setup();
    pool
      .intercept({ path: `${BASE}/profile`, method: 'GET' })
      .reply(200, JSON.stringify({ emailAddress: 'me@example.com', historyId: '1000' }), JSON_HDR);
    let q = '';
    pool.intercept({ path: starts(`${BASE}/messages`), method: 'GET' }).reply((opts) => {
      q = new URL(`https://x${opts.path}`).searchParams.get('q') ?? '';
      return {
        statusCode: 200,
        data: JSON.stringify({
          messages: [
            { id: 'new', threadId: 'a' },
            { id: 'old', threadId: 'b' },
            { id: 'gone', threadId: 'c' },
          ],
        }),
        responseOptions: JSON_HDR,
      };
    });
    pool.intercept({ path: starts(`${BASE}/messages/old`), method: 'GET' }).reply(
      200,
      JSON.stringify(
        message('old', {
          text: 'old one',
          labels: ['INBOX', 'CATEGORY_PROMOTIONS'],
          extraHeaders: [{ name: 'List-Unsubscribe', value: '<mailto:x@y>' }],
        }),
      ),
      JSON_HDR,
    );
    pool.intercept({ path: starts(`${BASE}/messages/new`), method: 'GET' }).reply(
      200,
      JSON.stringify(
        message('new', {
          text: 'Thanks!\n\nOn Mon, Dec 7, 2026 at 10:00 AM Me <me@example.com> wrote:\n> earlier text',
          labels: ['INBOX', 'IMPORTANT', 'UNREAD'],
        }),
      ),
      JSON_HDR,
    );
    pool
      .intercept({ path: starts(`${BASE}/messages/gone`), method: 'GET' })
      .reply(404, JSON.stringify({ error: { code: 404, message: 'Not Found' } }), JSON_HDR);
    const sink = memorySink();
    const r = await run(app, conn, sink);
    expect(q).toBe('in:inbox newer_than:3d');
    expect(r).toMatchObject({ items: 2 });
    expect(JSON.parse(r.cursor!)).toMatchObject({ v: 1, history_id: '1000', email: 'me@example.com' });
    expect(sink.items.map((i) => i.external_id)).toEqual(['gmail:old', 'gmail:new']);
    const [old, fresh] = sink.items;
    expect(old!.priority).toBe('low');
    expect(fresh!.priority).toBe('high');
    expect(fresh!.app_id).toBe(GMAIL_APP_ID);
    expect(fresh!.content).toMatch(/^Email received \(Gmail · work\)/);
    expect(fresh!.content).toContain('Thanks!');
    expect(fresh!.content).not.toContain('earlier text');
    expect(fresh!.uris).toEqual(['https://mail.google.com/mail/?authuser=me%40example.com#all/new']);
    expect(fresh!.occurred_at).toBe(Date.UTC(2026, 11, 7, 10));
  });

  it('ingests an oversized message as headers and snippet instead of failing every cycle', async () => {
    const { pool, app, conn } = setup();
    pool
      .intercept({ path: `${BASE}/profile`, method: 'GET' })
      .reply(200, JSON.stringify({ emailAddress: 'me@example.com', historyId: '1000' }), JSON_HDR);
    pool
      .intercept({ path: starts(`${BASE}/messages`), method: 'GET' })
      .reply(200, JSON.stringify({ messages: [{ id: 'ok' }, { id: 'huge' }] }), JSON_HDR);
    pool
      .intercept({ path: starts(`${BASE}/messages/ok`), method: 'GET' })
      .reply(200, JSON.stringify(message('ok', { text: 'small one' })), JSON_HDR);
    // The full form is past the 10 MB response limit; the metadata form is small.
    const formats: string[] = [];
    pool
      .intercept({ path: starts(`${BASE}/messages/huge`), method: 'GET' })
      .reply((opts) => {
        const format = new URL(`https://x${opts.path}`).searchParams.get('format') ?? '';
        formats.push(format);
        const body = format === 'full' ? { text: 'x'.repeat(8 * 1024 * 1024) } : {};
        return { statusCode: 200, data: JSON.stringify(message('huge', body)), responseOptions: JSON_HDR };
      })
      .times(2);
    const sink = memorySink();
    const r = await run(app, conn, sink);
    expect(r.error).toBeUndefined();
    expect(formats).toEqual(['full', 'metadata']);
    expect(sink.items.map((i) => i.external_id)).toEqual(['gmail:huge', 'gmail:ok']);
    expect(sink.items[0]!.content).toContain('snippet of huge & more');
    expect(JSON.parse(r.cursor!).history_id).toBe('1000');
  });

  it('later cycles follow the history API and skip drafts, spam and sent mail', async () => {
    const cursor = JSON.stringify({ v: 1, history_id: '1000', synced_at: 1 });
    const { pool, app, conn } = setup({ cursor });
    pool
      .intercept({ path: `${BASE}/profile`, method: 'GET' })
      .reply(200, JSON.stringify({ emailAddress: 'me@example.com', historyId: '1100' }), JSON_HDR);
    const histQueries: URLSearchParams[] = [];
    pool.intercept({ path: starts(`${BASE}/history`), method: 'GET' }).reply((opts) => {
      histQueries.push(new URL(`https://x${opts.path}`).searchParams);
      return {
        statusCode: 200,
        data: JSON.stringify({
          history: [
            { id: '1001', messagesAdded: [{ message: { id: 'h1', labelIds: ['INBOX', 'UNREAD'] } }] },
            {
              id: '1002',
              messagesAdded: [
                { message: { id: 'sp', labelIds: ['SPAM'] } },
                { message: { id: 'me', labelIds: ['SENT', 'INBOX'] } },
              ],
            },
          ],
          nextPageToken: 'n2',
          historyId: '1100',
        }),
        responseOptions: JSON_HDR,
      };
    });
    pool.intercept({ path: starts(`${BASE}/history`), method: 'GET' }).reply((opts) => {
      histQueries.push(new URL(`https://x${opts.path}`).searchParams);
      return {
        statusCode: 200,
        data: JSON.stringify({
          history: [
            { id: '1003', messagesAdded: [{ message: { id: 'h1' } }, { message: { id: 'h2', labelIds: ['INBOX'] } }] },
          ],
          historyId: '1100',
        }),
        responseOptions: JSON_HDR,
      };
    });
    for (const id of ['h1', 'h2'])
      pool
        .intercept({ path: starts(`${BASE}/messages/${id}`), method: 'GET' })
        .reply(200, JSON.stringify(message(id, { text: id })), JSON_HDR);
    const sink = memorySink();
    const r = await run(app, conn, sink);
    expect(histQueries[0]!.get('startHistoryId')).toBe('1000');
    expect(histQueries[0]!.get('labelId')).toBe('INBOX');
    expect(histQueries[1]!.get('pageToken')).toBe('n2');
    expect(sink.items.map((i) => i.external_id)).toEqual(['gmail:h1', 'gmail:h2']);
    expect(JSON.parse(r.cursor!).history_id).toBe('1100');
  });

  it('falls back to a time window when the history id expired', async () => {
    const synced = Date.UTC(2026, 11, 1);
    const { pool, app, conn } = setup({ cursor: JSON.stringify({ v: 1, history_id: '5', synced_at: synced }) });
    pool
      .intercept({ path: `${BASE}/profile`, method: 'GET' })
      .reply(200, JSON.stringify({ emailAddress: 'me@example.com', historyId: '2000' }), JSON_HDR);
    pool
      .intercept({ path: starts(`${BASE}/history`), method: 'GET' })
      .reply(404, JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.' } }), JSON_HDR);
    let q = '';
    pool.intercept({ path: starts(`${BASE}/messages`), method: 'GET' }).reply((opts) => {
      q = new URL(`https://x${opts.path}`).searchParams.get('q') ?? '';
      return { statusCode: 200, data: JSON.stringify({ messages: [] }), responseOptions: JSON_HDR };
    });
    const r = await run(app, conn, memorySink());
    expect(q).toBe(`in:inbox after:${Math.floor((synced - 3600_000) / 1000)}`);
    expect(JSON.parse(r.cursor!).history_id).toBe('2000');
  });

  it('stops after maxPerCycle and resumes from the last history record', async () => {
    const http = mockHttp();
    mocks.push(http);
    const conn = fakeConn({
      appId: GMAIL_APP_ID,
      secrets: { access_token: 't' },
      fetch: http.fetch,
      cursor: JSON.stringify({ v: 1, history_id: '10', synced_at: 1 }),
    });
    const app = createGmailApp({ maxPerCycle: 1, retryBaseMs: 1 });
    const pool = http.agent.get(ORIGIN);
    pool
      .intercept({ path: `${BASE}/profile`, method: 'GET' })
      .reply(200, JSON.stringify({ emailAddress: 'me@example.com', historyId: '99' }), JSON_HDR);
    pool.intercept({ path: starts(`${BASE}/history`), method: 'GET' }).reply(
      200,
      JSON.stringify({
        history: [
          { id: '11', messagesAdded: [{ message: { id: 'a' } }] },
          { id: '12', messagesAdded: [{ message: { id: 'b' } }] },
        ],
        historyId: '99',
      }),
      JSON_HDR,
    );
    pool
      .intercept({ path: starts(`${BASE}/messages/a`), method: 'GET' })
      .reply(200, JSON.stringify(message('a', { text: 'a' })), JSON_HDR);
    const sink = memorySink();
    const r = await app.background!.cycle(conn, sink, new AbortController().signal);
    expect(sink.items).toHaveLength(1);
    expect(JSON.parse(r.cursor!).history_id).toBe('11');
  });

  it('reports auth failures and keeps the cursor', async () => {
    const { pool, app, conn } = setup({ cursor: JSON.stringify({ v: 1, history_id: '5', synced_at: 1 }) });
    pool
      .intercept({ path: `${BASE}/profile`, method: 'GET' })
      .reply(401, JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), JSON_HDR);
    const r = await run(app, conn, memorySink());
    expect(r).toMatchObject({ items: 0, auth_failure: true });
    expect(r.cursor).toBeUndefined();
    expect(conn.authFailures).toHaveLength(1);
  });

  it('reports a missing grant as an auth failure', async () => {
    const { app, conn } = setup({ token: null });
    const r = await run(app, conn, memorySink());
    expect(r.auth_failure).toBe(true);
    expect(r.error).toContain('not signed in');
  });

  it('reports a request timeout as a failed cycle instead of ending quietly', async () => {
    const conn = fakeConn({ appId: GMAIL_APP_ID, secrets: { access_token: 'tok-1' }, fetch: hangingFetch });
    const r = await run(createGmailApp({ retryBaseMs: 1, timeoutMs: 20 }), conn, memorySink());
    expect(r.error).toContain('timed out after 20 ms');
    expect(r.cursor).toBeUndefined();
    // A cycle stopped by the runtime still ends without an error.
    const stop = new AbortController();
    const pending = run(createGmailApp({ retryBaseMs: 1 }), conn, memorySink(), stop.signal);
    stop.abort();
    expect((await pending).error).toBeUndefined();
  });

  it('returns other errors without a cursor so the next cycle retries', async () => {
    const { pool, app, conn } = setup();
    pool
      .intercept({ path: `${BASE}/profile`, method: 'GET' })
      .reply(400, JSON.stringify({ error: { code: 400, message: 'Bad Request' } }), JSON_HDR);
    const r = await run(app, conn, memorySink());
    expect(r.auth_failure).toBeFalsy();
    expect(r.error).toContain('400 Bad Request');
    expect(r.cursor).toBeUndefined();
  });
});

describe('Gmail manifest', () => {
  it('is a valid multi-connection built-in app with Google OAuth steps', async () => {
    const { AppManifest, InstallStep } = await import('@opentruffle/shared');
    const app = createGmailApp();
    expect(AppManifest.parse(app.manifest).bundle_id).toBe('dev.opentruffle.gmail');
    const steps = app.installSteps!.map((s) => InstallStep.parse(s));
    const oauth = steps.find((s) => s.type === 'oauth')!;
    expect(oauth).toMatchObject({
      provider: {
        authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_url: 'https://oauth2.googleapis.com/token',
        extra_params: { access_type: 'offline', prompt: 'consent' },
      },
      pkce: true,
    });
    expect((oauth as { provider: { scopes: string[] } }).provider.scopes).toContain(
      'https://www.googleapis.com/auth/gmail.modify',
    );
    expect(steps.at(-1)).toMatchObject({ type: 'welcome' });
    expect((steps.at(-1) as { markdown: string }).markdown).toContain('7 days');
    expect(app.background!.defaultSchedule).toEqual({ kind: 'interval', every: '5m' });
  });
});
