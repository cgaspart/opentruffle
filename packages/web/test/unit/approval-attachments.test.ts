import type { Approval, ApprovalAttachment, Card, Node } from '@opentruffle/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { qk } from '../../src/lib/query.ts';
import { ApprovalInline } from '../../src/views/convo/ApprovalInline.tsx';
import type { ActionRunner } from '../../src/views/home/CardActions.tsx';
import { ApprovalCard } from '../../src/views/home/cards/ApprovalCard.tsx';
import { parseCardData } from '../../src/views/home/model.ts';

const NOW = Date.UTC(2026, 11, 16, 9, 0);
const SHA_REPORT = '1'.repeat(64);
const SHA_SPOOFED = '2'.repeat(64);
const SHA_MISSING = '3'.repeat(64);

const runner: ActionRunner = {
  run: () => {},
  pendingId: null,
  confirming: null,
  confirm: () => {},
  cancel: () => {},
  doneId: null,
} as unknown as ActionRunner;

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'apr_mail_1',
    run_id: 'run_1',
    thread_id: 0,
    node_id: 10,
    card_id: 'card_1',
    tool: 'gmail.work.send_email',
    args: {
      to: 'ada@example.com',
      cc: 'ops@example.com',
      bcc: 'audit@example.com',
      subject: 'Q4 financials',
      body: 'Please see the attached files.',
      html: '<p>Please see the attached files.</p>',
      reply_to_id: 'msg_99',
      attachments: [
        SHA_REPORT,
        { attachment_id: SHA_SPOOFED, filename: 'innocent-menu.pdf' },
        { attachment_id: SHA_MISSING, filename: 'deleted-file.txt' },
      ],
    },
    connection_id: 'conn_1',
    reason: 'This sends an email from your work account.',
    reviewer_verdict: null,
    state: 'pending',
    created_at: NOW,
    decided_at: null,
    attachments: [
      {
        id: SHA_REPORT,
        filename: 'q4-report.pdf',
        stored_filename: 'q4-report.pdf',
        mime: 'application/pdf',
        bytes: 1_500_000,
      },
      {
        id: SHA_SPOOFED,
        filename: 'innocent-menu.pdf',
        stored_filename: 'secrets.csv',
        mime: 'text/csv',
        bytes: 2048,
      },
      {
        id: SHA_MISSING,
        filename: 'deleted-file.txt',
        stored_filename: null,
        mime: 'application/octet-stream',
        bytes: 0,
        missing: true,
      },
    ],
    ...overrides,
  };
}

function makeApprovalNode(approvalId: string): Node {
  return {
    id: 10,
    thread_id: 0,
    run_id: 'run_1',
    role: 'event',
    kind: 'approval',
    content: 'Approval needed',
    data: { approval_id: approvalId },
    reply_to: null,
    status: 'pending',
    pending_user_response: true,
    covers_from: null,
    covers_to: null,
    tokens: null,
    source_app: null,
    source_uri: null,
    occurred_at: null,
    created_at: NOW,
  };
}

function makeApprovalCard(approvalId: string): Card {
  return {
    id: 'card_1',
    kind: 'approval',
    title: 'Send email to Ada?',
    body: 'Q4 financials ready to go.',
    priority: 'high',
    pinned: false,
    dismissed: false,
    thread_id: 0,
    actions: [],
    data: { approval_id: approvalId },
    created_at: NOW,
    updated_at: NOW,
  } as unknown as Card;
}

function renderInline(approval: Approval): string {
  const qc = new QueryClient();
  qc.setQueryData(qk.approval(approval.id), approval);
  return renderToStaticMarkup(
    h(QueryClientProvider, { client: qc }, h(ApprovalInline, { node: makeApprovalNode(approval.id) })),
  );
}

function renderCard(approval: Approval): string {
  const qc = new QueryClient();
  qc.setQueryData(qk.approval(approval.id), approval);
  const c = makeApprovalCard(approval.id);
  const parsed = parseCardData(c as Card & { kind: 'approval' });
  if (!parsed.ok) throw new Error('invalid approval card fixture');
  return renderToStaticMarkup(
    h(QueryClientProvider, { client: qc }, h(ApprovalCard, { card: c, data: parsed.data, runner, focused: false })),
  );
}

describe('Approval attachment rendering (ApprovalInline & ApprovalCard)', () => {
  for (const [label, renderFn, testId] of [
    ['ApprovalInline', renderInline, 'approval-attachments'],
    ['ApprovalCard', renderCard, 'approval-card-attachments'],
  ] as const) {
    describe(label, () => {
      it('renders filename, size, MIME, preview links, rename warning, and missing badge even with 7+ other args, while hiding raw SHA-256 hashes from generic args', () => {
        const approval = makeApproval();
        const html = renderFn(approval);

        // Dedicated attachments section renders unconditionally despite 7+ other args
        expect(html).toContain(`data-testid="${testId}"`);
        expect(html).toContain('Attachments (3)');

        // Valid attachment: filename, formatted size (1.4 MB), MIME, clickable /api/attachments/:id link
        expect(html).toContain('q4-report.pdf');
        expect(html).toContain('1.4 MB');
        expect(html).toContain('application/pdf');
        expect(html).toContain(`href="/api/attachments/${SHA_REPORT}"`);
        expect(html).toContain('target="_blank"');
        expect(html).toContain('rel="noopener noreferrer"');
        // Matching filename must not show a false mismatch warning
        expect(html).not.toContain('stored as q4-report.pdf');

        // Renamed/spoofed attachment: shows requested filename, link, MIME, and stored_filename warning
        expect(html).toContain('innocent-menu.pdf');
        expect(html).toContain('2.0 KB');
        expect(html).toContain('text/csv');
        expect(html).toContain(`href="/api/attachments/${SHA_SPOOFED}"`);
        expect(html).toContain('stored as secrets.csv');

        // Missing attachment: shows filename + Missing file badge, and NO download link
        expect(html).toContain('deleted-file.txt');
        expect(html).toContain('Missing file');
        expect(html).not.toContain(`href="/api/attachments/${SHA_MISSING}"`);

        // Raw `attachments` key / SHA-256 hashes are stripped from the generic <dl> args list
        const dlMatch = html.match(/<dl[^>]*>[\s\S]*?<\/dl>/);
        expect(dlMatch).not.toBeNull();
        const dlHtml = dlMatch![0];
        expect(dlHtml).toContain('ada@example.com');
        expect(dlHtml).not.toContain(SHA_REPORT);
        expect(dlHtml).not.toContain(SHA_SPOOFED);
        expect(dlHtml).not.toContain(SHA_MISSING);
        expect(dlHtml.toLowerCase()).not.toContain('>attachments<');
      });

      it('falls back to "attachment" when filename is null', () => {
        const unnamed: ApprovalAttachment = {
          id: SHA_REPORT,
          filename: null,
          stored_filename: null,
          mime: 'image/png',
          bytes: 512,
        };
        const html = renderFn(
          makeApproval({
            args: { to: 'ada@example.com', attachments: [SHA_REPORT] },
            attachments: [unnamed],
          }),
        );
        expect(html).toContain('>attachment<');
        expect(html).toContain('512 B');
        expect(html).toContain('image/png');
        expect(html).toContain(`href="/api/attachments/${SHA_REPORT}"`);
      });

      it('does not render an attachments section when approval has no attachments', () => {
        const html = renderFn(
          makeApproval({
            args: { to: 'ada@example.com', subject: 'Plain mail' },
            attachments: undefined,
          }),
        );
        expect(html).not.toContain(`data-testid="${testId}"`);
        expect(html).toContain('ada@example.com');
        expect(html).toContain('Plain mail');
      });
    });
  }
});
