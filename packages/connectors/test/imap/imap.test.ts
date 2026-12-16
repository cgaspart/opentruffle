import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import {
  assertOutboundMimeSize,
  MAX_OUTBOUND_ATTACHMENT_BYTES,
  MAX_OUTBOUND_ATTACHMENTS,
  MAX_OUTBOUND_MIME_BYTES,
  MAX_OUTBOUND_TOTAL_BYTES,
  resolveOutboundAttachments,
  sanitizeAttachmentFilename,
} from '../../src/imap/attachments.js';
import {
  createImapApp,
  IMAP_APP_ID,
  imapOptions,
  loadMailConfig,
  parseMessageId,
  smtpOptions,
} from '../../src/imap/index.js';
import { AuthError, ConnectorError, htmlToText, stripQuoted } from '../../src/imap/kit.js';
import { composeMime, replyReferences } from '../../src/imap/mail.js';
import { attBuffer, call, type FakeAttachmentStore, fakeAttachments, fakeConn, memorySink } from '../mail-helpers.js';
import { fakeImap } from './fake-session.js';

const SECRETS = {
  email: 'me@example.com',
  password: 'app-pw',
  name: 'Me Myself',
  imap_host: 'imap.example.com',
  smtp_host: 'smtp.example.com',
};

function setup(
  o: {
    gmail?: boolean;
    idle?: boolean;
    cursor?: string;
    secrets?: Record<string, string>;
    attachments?: FakeAttachmentStore;
  } = {},
) {
  const imap = fakeImap({ gmail: !!o.gmail });
  imap.addFolder('INBOX');
  imap.addFolder('Sent', '\\Sent');
  imap.addFolder('Drafts', '\\Drafts');
  imap.addFolder('Trash', '\\Trash');
  imap.addFolder('Archive', '\\Archive');
  const sent: { raw: Buffer; envelope: { from: string; to: string[] } }[] = [];
  const app = createImapApp({
    connect: async () => imap.session,
    smtp: () => ({
      async send(raw, envelope) {
        sent.push({ raw, envelope });
        return { accepted: envelope.to };
      },
    }),
    idle: o.idle ?? false,
    now: () => Date.UTC(2026, 11, 8, 12),
  });
  const conn = fakeConn({
    appId: IMAP_APP_ID,
    secrets: { ...SECRETS, ...(o.secrets ?? {}) },
    ...(o.cursor ? { cursor: o.cursor } : {}),
    ...(o.attachments ? { attachments: o.attachments } : {}),
  });
  return { imap, app, conn, sent, tools: app.foreground!(conn) };
}

describe('IMAP account settings', () => {
  it('derives servers from provider presets and ports', async () => {
    const gmail = await loadMailConfig(
      fakeConn({ appId: IMAP_APP_ID, secrets: { email: 'me@gmail.com', password: 'x' } }),
    );
    expect(gmail).toMatchObject({
      username: 'me@gmail.com',
      imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
      smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
      folders: ['INBOX'],
    });
    const icloud = await loadMailConfig(
      fakeConn({ appId: IMAP_APP_ID, secrets: { email: 'me@icloud.com', password: 'x' } }),
    );
    expect(icloud.smtp).toEqual({ host: 'smtp.mail.me.com', port: 587, security: 'starttls' });
    const custom = await loadMailConfig(
      fakeConn({
        appId: IMAP_APP_ID,
        secrets: {
          email: 'me@corp.test',
          password: 'x',
          imap_port: '143',
          smtp_port: '587',
          folders: 'INBOX, Lists/Team',
          username: 'me',
        },
      }),
    );
    expect(custom).toMatchObject({
      username: 'me',
      imap: { host: 'imap.corp.test', port: 143, security: 'starttls' },
      smtp: { host: 'smtp.corp.test', port: 587, security: 'starttls' },
      folders: ['INBOX', 'Lists/Team'],
    });
    const plain = await loadMailConfig(
      fakeConn({
        appId: IMAP_APP_ID,
        secrets: { email: 'me@lan.test', password: 'x', security: 'none', imap_host: '192.168.1.50' },
      }),
    );
    expect(plain.imap).toEqual({ host: '192.168.1.50', port: 143, security: 'none' });
    // Loopback, link-local/metadata, and container-gateway hosts are refused.
    for (const badHost of ['127.0.0.1', '::1', 'localhost', '169.254.169.254', 'host.containers.internal']) {
      await expect(
        loadMailConfig(
          fakeConn({
            appId: IMAP_APP_ID,
            secrets: { email: 'me@lan.test', password: 'x', imap_host: badHost },
          }),
        ),
      ).rejects.toThrow(/not allowed/);
    }
    // Missing '@' in email does not crash with TypeError.
    await expect(
      loadMailConfig(fakeConn({ appId: IMAP_APP_ID, secrets: { email: 'not-an-email', password: 'x' } })),
    ).rejects.toThrow(/not a valid email/);
    // Linear-time htmlToText handles thousands of unclosed <style> / <a> tags without ReDoS.
    const t0 = performance.now();
    expect(htmlToText(`${'<style>'.repeat(4_000)}x`)).toBe('');
    expect(htmlToText(`${'<a href="https://example.com">'.repeat(4_000)}hi`)).toBe('hi');
    expect(performance.now() - t0).toBeLessThan(200);
    expect(htmlToText('<p>See <a href="https://example.com/a">docs</a></p>')).toBe('See docs (https://example.com/a)');
    await expect(
      loadMailConfig(fakeConn({ appId: IMAP_APP_ID, secrets: { email: 'me@x.test' } })),
    ).rejects.toBeInstanceOf(AuthError);
    await expect(
      loadMailConfig(
        fakeConn({ appId: IMAP_APP_ID, secrets: { email: 'me@x.test', password: 'p', imap_port: '99999' } }),
      ),
    ).rejects.toThrow('port');
  });

  it('maps settings to imapflow and nodemailer options', async () => {
    const cfg = await loadMailConfig(
      fakeConn({
        appId: IMAP_APP_ID,
        secrets: { email: 'me@corp.test', password: 'pw', security: 'starttls', allow_invalid_certificates: 'yes' },
      }),
    );
    expect(imapOptions(cfg)).toMatchObject({
      host: 'imap.corp.test',
      port: 143,
      secure: false,
      doSTARTTLS: true,
      auth: { user: 'me@corp.test', pass: 'pw' },
      tls: { rejectUnauthorized: false },
    });
    expect(smtpOptions(cfg)).toMatchObject({
      host: 'smtp.corp.test',
      port: 587,
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
    });
    const tls = await loadMailConfig(
      fakeConn({ appId: IMAP_APP_ID, secrets: { email: 'me@gmail.com', password: 'pw' } }),
    );
    expect(imapOptions(tls)).toMatchObject({ secure: true, tls: { rejectUnauthorized: true } });
    expect(smtpOptions(tls)).toMatchObject({ secure: true, requireTLS: false });
  });

  it('parses message ids', () => {
    expect(parseMessageId('INBOX:42')).toEqual({ folder: 'INBOX', uid: 42 });
    expect(parseMessageId('Lists:Team:7')).toEqual({ folder: 'Lists:Team', uid: 7 });
    expect(parseMessageId('INBOX')).toBeUndefined();
    expect(parseMessageId('INBOX:0')).toBeUndefined();
  });

  it('reads hostile HTML, quote runs and References headers in linear time', () => {
    // Each of these took seconds: a `<` with no `>` after it made every tag pattern rescan to the end.
    const unclosed = '<li'.repeat(40_000);
    const quotes = '>\n'.repeat(100_000);
    const t0 = performance.now();
    expect(htmlToText(unclosed)).toBe(unclosed);
    expect(htmlToText(`<p>one</p>${unclosed}`)).toBe(`one\n${unclosed}`);
    expect(htmlToText(`<a href="https://example.com/a">${'<'.repeat(40_000)}</a>`)).toBe(
      `${'<'.repeat(40_000)} (https://example.com/a)`,
    );
    expect(stripQuoted(`Sounds good.\n\n${quotes}`)).toBe('Sounds good.');
    expect(stripQuoted(quotes)).toBe(quotes.trim());
    expect(replyReferences({ messageId: '<b@x>', references: `<a@x> ${'<'.repeat(60_000)}` })).toEqual([
      '<a@x>',
      '<b@x>',
    ]);
    expect(performance.now() - t0).toBeLessThan(1_000);
    // Ordinary markup renders as before.
    expect(
      htmlToText('<ul><li class="x">a</li><li>b</li></ul><p>c<br>d</p><table><tr><td>e</td><td>f</td></tr></table>'),
    ).toBe('• a\n• b\n\nc\nd\n\ne f');
  });
});

describe('IMAP tools', () => {
  it('lists folders and searches newest first', async () => {
    const { imap, tools } = setup();
    imap.deliver('INBOX', { subject: 'Invoice 1' });
    imap.deliver('INBOX', { subject: 'Lunch?', unread: false });
    imap.deliver('INBOX', { subject: 'Invoice 2' });
    const folders = await call(tools, 'list_folders', {});
    expect(folders.content).toContain('- INBOX: 3 messages, 2 unread');
    expect(folders.content).toContain('- Sent (sent)');
    const r = await call(tools, 'search', { query: 'invoice', unread_only: true });
    expect((r.data as { messages: { id: string }[] }).messages.map((m) => m.id)).toEqual(['INBOX:3', 'INBOX:1']);
    expect(imap.log.find((l) => l.startsWith('search'))).toBe('search INBOX {"text":"invoice","seen":false}');
    expect(imap.log.find((l) => l.startsWith('fetch'))).toBe('fetch INBOX 1,3 body=false');
  });

  it('uses Gmail search syntax on Gmail servers', async () => {
    const { imap, tools } = setup({ gmail: true });
    await call(tools, 'search', { query: 'from:alice has:attachment' });
    expect(imap.log[0]).toBe('search INBOX {"gmraw":"from:alice has:attachment"}');
  });

  it('reads a message', async () => {
    const { imap, tools } = setup();
    imap.deliver('INBOX', { subject: 'Hello', text: 'Long body' });
    const r = await call(tools, 'read_message', { id: 'INBOX:1' });
    expect(r.content).toContain('Subject: Hello');
    expect(r.content).toContain('Long body');
    const missing = await call(tools, 'read_message', { id: 'INBOX:9' });
    expect(missing.isError).toBe(true);
    const bad = await call(tools, 'read_message', { id: 'nope' });
    expect(bad.content).toContain('not a message id');
  });

  it('sends a reply over SMTP, saves it to Sent and marks the original answered', async () => {
    const { imap, tools, sent } = setup();
    imap.deliver('INBOX', {
      subject: 'Plans',
      cc: [{ address: 'bob@example.com' }, { address: 'me@example.com' }],
      references: '<root@example.com>',
    });
    const r = await call(tools, 'send_email', {
      reply_to_id: 'INBOX:1',
      reply_all: true,
      body: 'Sounds good',
      bcc: 'secret@example.com',
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('A copy was saved to Sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.envelope).toEqual({
      from: 'me@example.com',
      to: ['alice@example.com', 'bob@example.com', 'secret@example.com'],
    });
    const mail = await PostalMime.parse(sent[0]!.raw);
    expect(mail.subject).toBe('Re: Plans');
    expect(mail.from).toMatchObject({ name: 'Me Myself', address: 'me@example.com' });
    expect(mail.inReplyTo).toBe('<INBOX-1@example.com>');
    expect(mail.references).toBe('<root@example.com> <INBOX-1@example.com>');
    expect(mail.bcc).toBeUndefined();
    expect(mail.messageId).toMatch(/@example\.com>$/);
    expect(imap.log).toContain('flags INBOX 1 +\\Answered -');
    expect(imap.log.some((l) => l.startsWith('append Sent \\Seen'))).toBe(true);
  });

  it('reports a sent mail as sent when the mailbox fails afterwards', async () => {
    const { imap, tools, sent } = setup();
    // The IMAP connection drops while SMTP delivers: looking up the Sent folder throws.
    imap.session.specialFolder = async () => {
      throw new Error('Connection not available');
    };
    const r = await call(tools, 'send_email', { to: 'x@example.com', subject: 'Hi', body: 'b' });
    expect(sent).toHaveLength(1);
    // An error here would make the model send the same mail a second time.
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe('Sent "Hi" to x@example.com.');
  });

  it('does not double-file sent mail on Gmail', async () => {
    const { imap, tools } = setup({ gmail: true });
    await call(tools, 'send_email', { to: 'x@example.com', subject: 'Hi', body: 'b' });
    expect(imap.log.some((l) => l.startsWith('append'))).toBe(false);
  });

  it('saves drafts, moves, archives, marks and trashes messages', async () => {
    const { imap, tools } = setup();
    for (const s of ['a', 'b', 'c']) imap.deliver('INBOX', { subject: s });
    const d = await call(tools, 'save_draft', { to: 'x@example.com', subject: 'Draft', body: 'later' });
    expect(d.data).toMatchObject({ folder: 'Drafts', id: 'Drafts:1' });
    expect(imap.log.at(-1)).toMatch(/^append Drafts \\Draft \\Seen/);

    await call(tools, 'mark_messages', { ids: ['INBOX:1', 'INBOX:2'], read: true, flagged: true });
    expect(imap.log.at(-1)).toBe('flags INBOX 1,2 +\\Seen,\\Flagged -');
    expect((await call(tools, 'mark_messages', { ids: 'INBOX:1' })).isError).toBe(true);

    const arch = await call(tools, 'move_messages', { ids: 'INBOX:1', to_folder: 'archive' });
    expect(arch.content).toBe('Moved 1 message(s) to Archive.');
    const mv = await call(tools, 'move_messages', { ids: ['INBOX:2'], to_folder: 'drafts' });
    expect(mv.content).toBe('Moved 1 message(s) to Drafts.');
    const tr = await call(tools, 'trash_messages', { ids: ['INBOX:3'] });
    expect(tr.content).toBe('Moved 1 message(s) to Trash.');
    expect(imap.folders.get('INBOX')!.msgs.size).toBe(0);
    expect(imap.closed()).toBeGreaterThan(5);
  });

  it('reports rejected credentials as auth failures', async () => {
    const conn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const app = createImapApp({
      connect: async () => {
        throw new AuthError('connecting: the IMAP server rejected the login');
      },
    });
    const r = await call(app.foreground!(conn), 'list_folders', {});
    expect(r.isError).toBe(true);
    expect(conn.authFailures).toEqual(['connecting: the IMAP server rejected the login']);
  });
});

describe('IMAP background cycle', () => {
  it('backfills recent mail, then ingests only new UIDs', async () => {
    const { imap, app, conn } = setup();
    imap.deliver('INBOX', { subject: 'ancient', date: Date.UTC(2026, 10, 1) });
    imap.deliver('INBOX', { subject: 'recent', importance: 'high', references: '<x>' });
    imap.deliver('INBOX', { subject: 'news', bulk: true, messageId: undefined });
    const sink = memorySink();
    const signal = new AbortController().signal;
    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(2);
    expect(sink.items.map((i) => [i.external_id, i.priority])).toEqual([
      ['msgid:<INBOX-2@example.com>', 'high'],
      ['imap:INBOX:1:3', 'low'],
    ]);
    expect(sink.items[0]!.content).toMatch(/^Email received \(Email · work \(me@example\.com\)\)/);
    expect(sink.items[0]!.uris).toEqual([
      'imap://me%40example.com@imap.example.com/INBOX;UIDVALIDITY=1/;UID=2',
      'mid:INBOX-2%40example.com',
    ]);
    expect(JSON.parse(r.cursor!)).toMatchObject({ folders: { INBOX: { uv: '1', last: 3 } } });
    expect(JSON.parse(conn.stored.cursor!)).toMatchObject({ folders: { INBOX: { uv: '1', last: 3 } } });

    imap.deliver('INBOX', { subject: 'fresh' });
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(1);
    expect(sink.items.at(-1)!.content).toContain('Subject: fresh');
    expect(imap.log.filter((l) => l.startsWith('search')).at(-1)).toBe('search INBOX {"uid":"4:*"}');

    // Nothing new: no search at all.
    const searches = imap.log.filter((l) => l.startsWith('search')).length;
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(0);
    expect(imap.log.filter((l) => l.startsWith('search')).length).toBe(searches);
  });

  it('re-reads a window when UIDVALIDITY changes and skips missing folders', async () => {
    const cursor = JSON.stringify({
      v: 1,
      synced_at: Date.UTC(2026, 11, 8, 6),
      folders: { INBOX: { uv: '0', last: 900 } },
    });
    const { imap, app, conn } = setup({ cursor, secrets: { folders: 'INBOX,Gone' } });
    imap.deliver('INBOX', { subject: 'after reset' });
    const sink = memorySink();
    const r = await app.background!.cycle(conn, sink, new AbortController().signal);
    expect(r.error).toBeUndefined();
    expect(sink.items).toHaveLength(1);
    expect(JSON.parse(r.cursor!).folders).toEqual({ INBOX: { uv: '1', last: 1 } });
  });

  it('caps a pass and resumes where it stopped', async () => {
    const imap = fakeImap();
    imap.addFolder('INBOX');
    const app = createImapApp({
      connect: async () => imap.session,
      idle: false,
      maxPerCycle: 2,
      now: () => Date.UTC(2026, 11, 8, 12),
    });
    const conn = fakeConn({
      appId: IMAP_APP_ID,
      secrets: SECRETS,
      cursor: JSON.stringify({ v: 1, synced_at: 1, folders: { INBOX: { uv: '1', last: 0 } } }),
    });
    for (let i = 0; i < 5; i++) imap.deliver('INBOX', { subject: `m${i}` });
    const sink = memorySink();
    const r = await app.background!.cycle(conn, sink, new AbortController().signal);
    expect(sink.items).toHaveLength(2);
    expect(JSON.parse(r.cursor!).folders.INBOX.last).toBe(2);
  });

  it('IDLEs for new mail until aborted (supervised always-schedule)', async () => {
    const { imap, app, conn } = setup({ idle: true });
    expect(app.background!.defaultSchedule).toEqual({ kind: 'always', restart_backoff: '30s' });
    const sink = memorySink();
    const ac = new AbortController();
    let waits = 0;
    imap.events.on('waiting', () => {
      waits++;
      if (waits === 1) setTimeout(() => imap.deliver('INBOX', { subject: 'pushed' }), 5);
      else setTimeout(() => ac.abort(), 5);
    });
    const r = await app.background!.cycle(conn, sink, ac.signal);
    expect(sink.items.map((i) => /Subject: (.*)/.exec(i.content)?.[1])).toEqual(['pushed']);
    expect(r.items).toBe(1);
    expect(JSON.parse(conn.stored.cursor!).folders.INBOX.last).toBe(1);
    expect(imap.closed()).toBe(1);
  });

  it('does not miss mail that arrives between a catch-up and the next IDLE', async () => {
    const { imap, app, conn } = setup({ idle: true });
    imap.deliver('INBOX', { subject: 'first' });
    const inner = memorySink();
    const ac = new AbortController();
    let raced = false;
    // Mail lands while the first message is being handed over: after the catch-up's search, so
    // its EXISTS fires while nobody is waiting.
    const sink = {
      ...inner,
      async submit(item: Parameters<typeof inner.submit>[0]) {
        await inner.submit(item);
        if (!raced) {
          raced = true;
          imap.deliver('INBOX', { subject: 'raced' });
        }
      },
    };
    imap.events.on('waiting', () => setTimeout(() => ac.abort(), 5));
    const r = await app.background!.cycle(conn, sink, ac.signal);
    expect(inner.items.map((i) => /Subject: (.*)/.exec(i.content)?.[1])).toEqual(['first', 'raced']);
    expect(r.items).toBe(2);
    // The first wait returned at once (UIDNEXT beyond the last ingested UID); the second idled.
    expect(imap.log.filter((l) => l.startsWith('wait'))).toEqual(['wait INBOX since 1', 'wait INBOX since 2']);
  });

  it('turns login failures into auth failures', async () => {
    const conn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const app = createImapApp({
      idle: false,
      connect: async () => {
        throw new AuthError('the IMAP server rejected the login');
      },
    });
    const r = await app.background!.cycle(conn, memorySink(), new AbortController().signal);
    expect(r).toMatchObject({ items: 0, auth_failure: true });
  });
});

describe('MIME composition & outbound attachments', () => {
  const hasBareLf = (buf: Buffer) => {
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) return true;
    }
    return false;
  };

  it('composes text + binary attachment as multipart/mixed with CRLF line endings and bcc stripped', async () => {
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff, 0xfe, 0x80]);
    const raw = await composeMime({
      from: 'Me <me@example.com>',
      to: ['bob@example.com'],
      bcc: ['hidden@example.com'],
      subject: 'Invoice',
      text: 'Line 1\nLine 2',
      attachments: [{ filename: 'invoice.pdf', content: pdfBytes, contentType: 'application/pdf' }],
    });
    const rawStr = raw.toString('utf8');
    expect(hasBareLf(raw)).toBe(false);
    expect(rawStr).toMatch(/^Content-Type: multipart\/mixed;/im);
    expect(rawStr).not.toMatch(/^Bcc:/im);
    const parsed = await PostalMime.parse(raw);
    expect(parsed.text?.trim()).toBe('Line 1\nLine 2');
    expect(parsed.bcc).toBeUndefined();
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      filename: 'invoice.pdf',
      mimeType: 'application/pdf',
      disposition: 'attachment',
    });
    expect(attBuffer(parsed.attachments[0]!.content)).toEqual(pdfBytes);
  });

  it('composes text + html + attachments as multipart/mixed wrapping multipart/alternative', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const raw = await composeMime({
      from: 'Me <me@example.com>',
      to: ['bob@example.com'],
      subject: 'Report',
      text: 'Plain report',
      html: '<p><strong>HTML</strong> report</p>',
      attachments: [{ filename: 'chart.png', content: pngBytes, contentType: 'image/png' }],
    });
    const rawStr = raw.toString('utf8');
    expect(hasBareLf(raw)).toBe(false);
    expect(rawStr).toMatch(/^Content-Type: multipart\/mixed;/im);
    expect(rawStr).toMatch(/Content-Type: multipart\/alternative;/i);
    const parsed = await PostalMime.parse(raw);
    expect(parsed.text?.trim()).toBe('Plain report');
    expect(parsed.html).toContain('<strong>HTML</strong> report');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]!.filename).toBe('chart.png');
    expect(attBuffer(parsed.attachments[0]!.content)).toEqual(pngBytes);
  });

  it('round-trips Unicode/Thai filenames and forces attachment disposition for message/rfc822', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\nthai-doc\n');
    const emlBytes = Buffer.from('From: a@example.com\r\nTo: b@example.com\r\nSubject: Inner\r\n\r\nNested body\r\n');
    const raw = await composeMime({
      from: 'Me <me@example.com>',
      to: ['bob@example.com'],
      subject: 'Documents',
      text: 'See attached.',
      attachments: [
        { filename: 'หนังสือเดินทาง.pdf', content: pdfBytes, contentType: 'application/pdf' },
        { filename: 'forwarded.eml', content: emlBytes, contentType: 'message/rfc822' },
      ],
    });
    expect(hasBareLf(raw)).toBe(false);
    expect(raw.toString('utf8')).toMatch(/Content-Disposition:\s*attachment;\s*filename=forwarded\.eml/i);
    const parsed = await PostalMime.parse(raw);
    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.attachments[0]!.filename).toBe('หนังสือเดินทาง.pdf');
    expect(attBuffer(parsed.attachments[0]!.content)).toEqual(pdfBytes);
    expect(parsed.attachments[1]!.filename).toBe('forwarded.eml');
    expect(parsed.attachments[1]!.disposition).toBe('attachment');
    expect(attBuffer(parsed.attachments[1]!.content)).toEqual(emlBytes);
  });

  it('keeps empty attachments: [] as a plain non-multipart message with CRLF', async () => {
    const raw = await composeMime({
      from: 'Me <me@example.com>',
      to: ['bob@example.com'],
      subject: 'Plain',
      text: 'Hello\nWorld',
      attachments: [],
    });
    const rawStr = raw.toString('utf8');
    expect(hasBareLf(raw)).toBe(false);
    expect(rawStr).not.toMatch(/multipart\/mixed/i);
    expect(rawStr).toMatch(/^Content-Type: text\/plain/im);
    const parsed = await PostalMime.parse(raw);
    expect(parsed.attachments).toHaveLength(0);
    expect(parsed.text?.trim()).toBe('Hello\nWorld');
  });

  it('sanitizes attachment filenames cleanly', () => {
    expect(sanitizeAttachmentFilename('../../etc/passwd', 0)).toBe('passwd');
    expect(sanitizeAttachmentFilename('C:\\Users\\alice\\secret.pdf', 0, 'application/pdf')).toBe('secret.pdf');
    expect(sanitizeAttachmentFilename('bad\r\nBcc: evil@x.com\x00\x7f.txt', 0)).toBe('badBcc: evil@x.com.txt');
    expect(sanitizeAttachmentFilename('...', 0, 'application/pdf')).toBe('attachment-1.pdf');
    expect(sanitizeAttachmentFilename('   ', 1, 'image/png')).toBe('attachment-2.png');
    expect(sanitizeAttachmentFilename(null, 2, 'application/octet-stream')).toBe('attachment-3.bin');
    expect(sanitizeAttachmentFilename('หนังสือเดินทาง.pdf', 0, 'application/pdf')).toBe('หนังสือเดินทาง.pdf');
  });

  it('sends and saves drafts with single, multiple, overridden, sanitized and reply attachments', async () => {
    const store = fakeAttachments();
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xaa, 0xbb]);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10, 0x20]);
    const pdf = store.seed(pdfBytes, { mime: 'application/pdf', filename: '../../etc/passwd' });
    const png = store.seed(pngBytes, { mime: 'image/png', filename: 'photo.png' });

    const { imap, tools, sent } = setup({ attachments: store });
    imap.deliver('INBOX', { subject: 'Need files', text: 'Please send the docs.' });

    // 1. Reply with quote_original + multiple attachments (string shorthand + { attachment_id, filename } override).
    const r = await call(tools, 'send_email', {
      reply_to_id: 'INBOX:1',
      quote_original: true,
      body: 'Here are the files.',
      attachments: [pdf.id, { attachment_id: png.id, filename: 'หนังสือเดินทาง.png' }],
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('with 2 attachment(s): passwd, หนังสือเดินทาง.png');
    expect(r.content).toContain('A copy was saved to Sent.');
    expect(r.data).toMatchObject({
      subject: 'Re: Need files',
      attachment_count: 2,
      attachments: [
        { attachment_id: pdf.id, filename: 'passwd', mime: 'application/pdf', bytes: pdfBytes.length },
        { attachment_id: png.id, filename: 'หนังสือเดินทาง.png', mime: 'image/png', bytes: pngBytes.length },
      ],
    });
    expect(sent).toHaveLength(1);
    expect(imap.appended).toHaveLength(1);
    // Exact byte-for-byte identity between SMTP payload and Sent folder copy.
    expect(imap.appended[0]!.folder).toBe('Sent');
    expect(imap.appended[0]!.flags).toEqual(['\\Seen']);
    expect(imap.appended[0]!.raw.equals(sent[0]!.raw)).toBe(true);

    const parsedSent = await PostalMime.parse(sent[0]!.raw);
    expect(parsedSent.inReplyTo).toBe('<INBOX-1@example.com>');
    expect(parsedSent.text).toContain('Here are the files.');
    expect(parsedSent.text).toContain('> Please send the docs.');
    expect(parsedSent.attachments).toHaveLength(2);
    expect(parsedSent.attachments[0]!.filename).toBe('passwd');
    expect(attBuffer(parsedSent.attachments[0]!.content)).toEqual(pdfBytes);
    expect(parsedSent.attachments[1]!.filename).toBe('หนังสือเดินทาง.png');
    expect(attBuffer(parsedSent.attachments[1]!.content)).toEqual(pngBytes);

    // 2. save_draft with duplicate filenames deduplicated cleanly as `name (2).ext`.
    const dup = store.seed(Buffer.from('second copy'), { mime: 'application/pdf', filename: 'report.pdf' });
    const draftRes = await call(tools, 'save_draft', {
      to: 'bob@example.com',
      subject: 'Draft with attachments',
      body: 'Review before sending',
      attachments: [
        { attachment_id: pdf.id, filename: 'report.pdf' },
        { attachment_id: dup.id, filename: 'report.pdf' },
      ],
    });
    expect(draftRes.isError).toBeFalsy();
    expect(draftRes.content).toBe(
      'Draft "Draft with attachments" saved to Drafts with 2 attachment(s): report.pdf, report (2).pdf.',
    );
    expect(draftRes.data).toMatchObject({
      folder: 'Drafts',
      attachment_count: 2,
      attachments: [
        { attachment_id: pdf.id, filename: 'report.pdf' },
        { attachment_id: dup.id, filename: 'report (2).pdf' },
      ],
    });
    const draftAppended = imap.appended.at(-1)!;
    expect(draftAppended.folder).toBe('Drafts');
    expect(draftAppended.flags).toEqual(['\\Draft', '\\Seen']);
    const parsedDraft = await PostalMime.parse(draftAppended.raw);
    expect(parsedDraft.attachments.map((a) => a.filename)).toEqual(['report.pdf', 'report (2).pdf']);
    expect(attBuffer(parsedDraft.attachments[0]!.content)).toEqual(pdfBytes);
    expect(attBuffer(parsedDraft.attachments[1]!.content)).toEqual(Buffer.from('second copy'));
  });

  it('still reports send_email with attachments as sent if Sent append fails afterwards', async () => {
    const store = fakeAttachments();
    const att = store.seed(Buffer.from('hello'), { mime: 'text/plain', filename: 'note.txt' });
    const { imap, tools, sent } = setup({ attachments: store });
    imap.session.append = async () => {
      throw new Error('IMAP APPEND failed');
    };
    const r = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'See note',
      attachments: [att.id],
    });
    expect(sent).toHaveLength(1);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe('Sent "Hi" to bob@example.com with 1 attachment(s): note.txt.');
    expect((await PostalMime.parse(sent[0]!.raw)).attachments).toHaveLength(1);
  });

  it('validates outbound attachments and rejects oversized files before calling read()', async () => {
    // 1. conn.attachments absent -> 501 ConnectorError
    const noStore = setup();
    const fakeId = 'a'.repeat(64);
    expect(() => resolveOutboundAttachments(noStore.conn, [fakeId])).toThrowError(ConnectorError);
    try {
      resolveOutboundAttachments(noStore.conn, [fakeId]);
    } catch (err) {
      expect((err as ConnectorError).status).toBe(501);
    }
    const r501 = await call(noStore.tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: [fakeId],
    });
    expect(r501.isError).toBe(true);
    expect(r501.content).toContain('attachment storage is not available');

    // 2. Missing attachment_id
    const store = fakeAttachments();
    const { tools, sent } = setup({ attachments: store });
    const missing = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: ['b'.repeat(64)],
    });
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain('not found');
    expect(sent).toHaveLength(0);

    // 3. Missing blob on disk (read() returns null)
    const ghost = store.seed(Buffer.from('ghost'), {
      mime: 'application/pdf',
      filename: 'ghost.pdf',
      dropBlob: true,
    });
    const ghostRes = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: [ghost.id],
    });
    expect(ghostRes.isError).toBe(true);
    expect(ghostRes.content).toContain('missing from storage');

    // 4. >20 attachments rejected by schema
    const tiny = store.seed(Buffer.from('x'), { mime: 'text/plain', filename: 'x.txt' });
    const tooMany = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: Array.from({ length: MAX_OUTBOUND_ATTACHMENTS + 1 }, () => tiny.id),
    });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content).toContain('invalid arguments');

    // 5. >20 MiB single file rejected BEFORE read() is called (prevents OOM)
    store.readCalls.length = 0;
    const hugeSingle = store.seed(Buffer.from('placeholder-single'), {
      mime: 'application/pdf',
      filename: 'huge.pdf',
      metaBytes: MAX_OUTBOUND_ATTACHMENT_BYTES + 1,
    });
    const hugeRes = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: [hugeSingle.id],
    });
    expect(hugeRes.isError).toBe(true);
    expect(hugeRes.content).toContain('too large');
    expect(store.readCalls).toEqual([]);

    // 6. >20 MiB aggregate total rejected BEFORE read() is called (even when each file is <= 20 MiB)
    const halfPlus = store.seed(Buffer.from('placeholder-a'), {
      mime: 'application/pdf',
      filename: 'part1.pdf',
      metaBytes: Math.floor(MAX_OUTBOUND_TOTAL_BYTES / 2) + 1024,
    });
    const halfPlus2 = store.seed(Buffer.from('placeholder-b'), {
      mime: 'application/pdf',
      filename: 'part2.pdf',
      metaBytes: Math.floor(MAX_OUTBOUND_TOTAL_BYTES / 2) + 1024,
    });
    const aggRes = await call(tools, 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'b',
      attachments: [halfPlus.id, halfPlus2.id],
    });
    expect(aggRes.isError).toBe(true);
    expect(aggRes.content).toContain('total attachment size exceeds');
    expect(store.readCalls).toEqual([]);

    // 7. Encoded MIME size guard (>28 MiB)
    expect(() => assertOutboundMimeSize(Buffer.alloc(MAX_OUTBOUND_MIME_BYTES + 1))).toThrowError(ConnectorError);
  });
});
