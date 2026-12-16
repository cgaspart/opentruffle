import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createImapApp, IMAP_APP_ID } from '../../src/imap/index.js';
import { type Container, startContainer, waitForBanner } from '../container.js';
import {
  call,
  containerTests,
  type FakeAttachmentStore,
  fakeAttachments,
  fakeConn,
  memorySink,
} from '../mail-helpers.js';

const IMAGE = 'greenmail/standalone:2.1.16';

/** Real IMAP/SMTP against GreenMail (container tier, OT_CONTAINER_TESTS=1). */
describe.skipIf(!containerTests)('IMAP/SMTP against GreenMail', () => {
  let c: Container;
  let imapPort = 0;
  let smtpPort = 0;

  const secretsFor = (user: string, password = 'pw') => ({
    email: `${user}@example.com`,
    password,
    imap_host: c.host,
    imap_port: String(imapPort),
    smtp_host: c.host,
    smtp_port: String(smtpPort),
    security: 'none',
    name: user === 'me' ? 'Me Myself' : undefined,
  });
  const connFor = (user: string, password = 'pw', attachments?: FakeAttachmentStore) =>
    fakeConn({ appId: IMAP_APP_ID, secrets: secretsFor(user, password), ...(attachments ? { attachments } : {}) });

  /** An IMAP session, retried while the server refuses the login. */
  const signIn = async (user: string, timeoutMs = 30_000): Promise<ImapFlow> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const client = new ImapFlow({
        host: c.host,
        port: imapPort,
        secure: false,
        doSTARTTLS: false,
        auth: { user: `${user}@example.com`, pass: 'pw' },
        logger: false,
      });
      try {
        await client.connect();
        return client;
      } catch (err) {
        client.close();
        const { authenticationFailed, responseText } = err as { authenticationFailed?: boolean; responseText?: string };
        if (!authenticationFailed) throw err;
        if (Date.now() >= deadline) {
          throw new Error(`GreenMail kept refusing ${user}: ${responseText ?? 'no reason given'}`, { cause: err });
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  beforeAll(async () => {
    c = startContainer(IMAGE, [3025, 3143], {
      GREENMAIL_OPTS:
        '-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=me:pw@example.com,ann:pw@example.com -Dgreenmail.users.login=email',
    });
    imapPort = c.port(3143);
    smtpPort = c.port(3025);
    await waitForBanner(c.host, imapPort, '* OK');
    await waitForBanner(c.host, smtpPort, '220');
    // GreenMail greets before it has added its users, so log in until each one is known.
    await (await signIn('ann')).logout();
    // A folder to move into (the app does not create folders).
    const admin = await signIn('me');
    await admin.mailboxCreate('Projects');
    await admin.logout();
  }, 120_000);

  // Removing the container can take longer than the default 10 s on a busy CI runner.
  afterAll(() => c?.stop(), 60_000);

  it('sends, searches, reads, flags and moves mail', async () => {
    const app = createImapApp({ idle: false });
    const ann = app.foreground!(connFor('ann'));
    const sent = await call(ann, 'send_email', {
      to: ['me@example.com'],
      subject: 'Quarterly numbers',
      body: 'Hi,\n\nthe numbers are attached in spirit.\n\nAnn',
    });
    expect(sent.isError).toBeFalsy();
    expect(sent.content).toContain('Sent "Quarterly numbers" to me@example.com.');

    const me = app.foreground!(connFor('me'));
    let found = await call(me, 'search', { query: 'numbers' });
    for (let i = 0; i < 20 && (found.data as { total: number }).total === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
      found = await call(me, 'search', { query: 'numbers' });
    }
    const [msg] = (found.data as { messages: { id: string; subject: string; unread: boolean }[] }).messages;
    expect(msg).toMatchObject({ subject: 'Quarterly numbers', unread: true });
    expect(msg!.id).toMatch(/^INBOX:\d+$/);

    const read = await call(me, 'read_message', { id: msg!.id });
    expect(read.content).toContain('From: ann@example.com');
    expect(read.content).toContain('the numbers are attached in spirit.');

    // Reply: subject and recipient default to the original.
    const reply = await call(me, 'send_email', { reply_to_id: msg!.id, body: 'Thanks!' });
    expect(reply.isError).toBeFalsy();
    expect(reply.data).toMatchObject({ to: ['ann@example.com'], subject: 'Re: Quarterly numbers' });

    expect((await call(me, 'mark_messages', { ids: msg!.id, read: true, flagged: true })).isError).toBeFalsy();
    const flagged = await call(me, 'search', { flagged_only: true });
    expect((flagged.data as { total: number }).total).toBe(1);

    const moved = await call(me, 'move_messages', { ids: [msg!.id], to_folder: 'projects' });
    expect(moved.data).toMatchObject({ moved: 1, to_folder: 'Projects' });
    expect(((await call(me, 'search', { folder: 'Projects' })).data as { total: number }).total).toBe(1);
    expect(((await call(me, 'search', {})).data as { total: number }).total).toBe(0);

    const folders = await call(me, 'list_folders', {});
    expect(folders.content).toContain('Projects');

    // Ann received the reply with threading headers.
    const annInbox = await call(ann, 'search', { subject: 'Re: Quarterly' });
    expect((annInbox.data as { total: number }).total).toBe(1);
  });

  it('ingests new mail in a polling cycle and then waits in IDLE', async () => {
    const sender = createImapApp({ idle: false }).foreground!(connFor('ann'));
    await call(sender, 'send_email', { to: ['me@example.com'], subject: 'Before sync', body: 'old news' });

    const conn = connFor('me');
    const polling = createImapApp({ idle: false });
    const sink = memorySink();
    const first = await polling.background!.cycle(conn, sink, new AbortController().signal);
    expect(first.error).toBeUndefined();
    expect(sink.items.map((i) => i.content)).toEqual(
      expect.arrayContaining([expect.stringContaining('Subject: Before sync')]),
    );
    const backfilled = sink.items.length;
    conn.stored.cursor = first.cursor;

    // Nothing new: nothing submitted.
    const again = await polling.background!.cycle(conn, sink, new AbortController().signal);
    expect(again.items).toBe(0);
    conn.stored.cursor = again.cursor;

    // IDLE: a message arriving while the cycle waits is ingested promptly.
    const idling = createImapApp({ idleCheckMs: 30_000 });
    expect(idling.background!.defaultSchedule).toMatchObject({ kind: 'always' });
    const ac = new AbortController();
    const running = idling.background!.cycle(conn, sink, ac.signal);
    await new Promise((r) => setTimeout(r, 1500));
    await call(sender, 'send_email', { to: ['me@example.com'], subject: 'Pushed', body: 'fresh' });
    const deadline = Date.now() + 20_000;
    while (sink.items.length === backfilled && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    const r = await running;
    expect(r.error).toBeUndefined();
    const item = sink.items.at(-1)!;
    expect(item.content).toContain('Subject: Pushed');
    expect(item.app_id).toBe(IMAP_APP_ID);
    expect(item.uris?.[0]).toContain(`imap://me%40example.com@${c.host}:${imapPort}/INBOX;`);
    expect(item.uris?.[0]).toMatch(/;UIDVALIDITY=\d+\/;UID=\d+$/);
    expect(JSON.parse(r.cursor!).folders.INBOX.last).toBeGreaterThan(JSON.parse(again.cursor!).folders.INBOX.last);
  }, 60_000);

  it('round-trips binary PDF and Thai-named PNG attachments over SMTP/IMAP send_email and save_draft', async () => {
    const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
    const pdfBytes = Buffer.from([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a, 0x00, 0xff, 0x42,
    ]);
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0xde, 0xad, 0xbe,
      0xef,
    ]);

    const annAdmin = await signIn('ann');
    await annAdmin.mailboxCreate('Drafts').catch(() => undefined);
    await annAdmin.logout();

    const annStore = fakeAttachments();
    const pdfMeta = annStore.seed(pdfBytes, { mime: 'application/pdf', filename: 'contract.pdf' });
    const pngMeta = annStore.seed(pngBytes, { mime: 'image/png', filename: 'หนังสือเดินทาง.png' });

    const app = createImapApp({ idle: false });
    const ann = app.foreground!(connFor('ann', 'pw', annStore));

    const sent = await call(ann, 'send_email', {
      to: ['me@example.com'],
      subject: 'Signed docs round-trip',
      body: 'Please verify both attachments.',
      attachments: [pdfMeta.id, pngMeta.id],
    });
    expect(sent.isError).toBeFalsy();
    expect(sent.data).toMatchObject({ attachment_count: 2 });

    const meStore = fakeAttachments();
    const me = app.foreground!(connFor('me', 'pw', meStore));
    let found = await call(me, 'search', { subject: 'Signed docs round-trip' });
    for (let i = 0; i < 20 && (found.data as { total: number }).total === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
      found = await call(me, 'search', { subject: 'Signed docs round-trip' });
    }
    const [msg] = (found.data as { messages: { id: string }[] }).messages;
    expect(msg).toBeDefined();

    const read = await call(me, 'read_message', { id: msg!.id });
    expect(read.isError).toBeFalsy();
    const readAtts = (read.data as { attachments: { filename: string; mimeType: string }[] }).attachments;
    expect(readAtts).toHaveLength(2);
    expect(readAtts[0]!.filename).toBe('contract.pdf');

    const dl0 = await call(me, 'download_attachment', { id: msg!.id, index: 0 });
    expect(dl0.isError).toBeFalsy();
    const dl0Id = (dl0.data as { attachment_id: string }).attachment_id;
    expect(dl0Id).toBe(sha256(pdfBytes));
    expect(Buffer.from(meStore.read(dl0Id)!)).toEqual(pdfBytes);

    const dl1 = await call(me, 'download_attachment', { id: msg!.id, index: 1 });
    expect(dl1.isError).toBeFalsy();
    const dl1Id = (dl1.data as { attachment_id: string }).attachment_id;
    expect(dl1Id).toBe(sha256(pngBytes));
    expect(Buffer.from(meStore.read(dl1Id)!)).toEqual(pngBytes);

    // save_draft with attachment -> read back from Drafts -> download_attachment -> identical SHA-256
    const draft = await call(ann, 'save_draft', {
      to: ['me@example.com'],
      subject: 'Draft attachment round-trip',
      body: 'Draft body',
      attachments: [pdfMeta.id],
    });
    expect(draft.isError).toBeFalsy();
    const draftId = (draft.data as { id?: string }).id;
    let resolvedDraftId = draftId;
    if (!resolvedDraftId) {
      const searchDraft = await call(ann, 'search', { folder: 'Drafts', subject: 'Draft attachment round-trip' });
      resolvedDraftId = (searchDraft.data as { messages: { id: string }[] }).messages[0]!.id;
    }
    const readDraft = await call(ann, 'read_message', { id: resolvedDraftId });
    expect(readDraft.isError).toBeFalsy();
    expect((readDraft.data as { attachments: { filename: string }[] }).attachments[0]!.filename).toBe('contract.pdf');
    const dlDraft = await call(ann, 'download_attachment', { id: resolvedDraftId, filename: 'contract.pdf' });
    expect(dlDraft.isError).toBeFalsy();
    expect((dlDraft.data as { attachment_id: string }).attachment_id).toBe(sha256(pdfBytes));
  }, 60_000);

  it('reports a rejected password as an auth failure', async () => {
    const conn = connFor('me', 'wrong');
    const r = await createImapApp({ idle: false }).background!.cycle(conn, memorySink(), new AbortController().signal);
    expect(r.auth_failure).toBe(true);
    expect(conn.authFailures).toHaveLength(1);
  });
});
