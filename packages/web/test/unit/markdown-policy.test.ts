import { describe, expect, it } from 'vitest';
import { ALLOWED_URI, isAllowedPlainAttr, isAttachmentHref } from '../../src/lib/markdown.ts';

describe('link targets in untrusted replies', () => {
  it('accepts an attachment (or its thumbnail) and nothing else under /api/attachments/', () => {
    expect(ALLOWED_URI.test('/api/attachments/01JABCDEFG')).toBe(true);
    expect(ALLOWED_URI.test('/api/attachments/att_9-x/thumb')).toBe(true);
    expect(ALLOWED_URI.test('/api/attachments/01JABCDEFG#page=2')).toBe(true);
    // A dot segment used to pass the prefix check and resolve to any other GET route.
    expect(ALLOWED_URI.test('/api/attachments/../auth/logout')).toBe(false);
    expect(ALLOWED_URI.test('/api/attachments/../system/backup')).toBe(false);
    expect(ALLOWED_URI.test('/api/attachments/a/../../settings')).toBe(false);
    expect(ALLOWED_URI.test('/api/attachments/a%2F..%2Fb')).toBe(false);
    expect(ALLOWED_URI.test('/api/attachments/')).toBe(false);
    expect(ALLOWED_URI.test('/api/attachments/a/thumb/extra')).toBe(false);
  });

  it('opens attachment links in a new tab, like every other link that leaves the app', () => {
    expect(isAttachmentHref('/api/attachments/01JABCDEFG')).toBe(true);
    expect(isAttachmentHref('/api/attachments/01JABCDEFG/thumb')).toBe(true);
    expect(isAttachmentHref('/api/attachments/../auth/logout')).toBe(false);
    expect(isAttachmentHref('#section')).toBe(false);
    expect(isAttachmentHref('https://example.com/api/attachments/a')).toBe(false);
  });
});

describe('plain attributes Markdown produces', () => {
  it('keeps a list start and a table cell alignment, by exact value only', () => {
    expect(isAllowedPlainAttr('OL', 'start', '3')).toBe(true);
    expect(isAllowedPlainAttr('ol', 'start', '120')).toBe(true);
    expect(isAllowedPlainAttr('TD', 'align', 'right')).toBe(true);
    expect(isAllowedPlainAttr('TH', 'align', 'center')).toBe(true);
    expect(isAllowedPlainAttr('OL', 'start', '-1')).toBe(false);
    expect(isAllowedPlainAttr('OL', 'start', '3;x')).toBe(false);
    expect(isAllowedPlainAttr('UL', 'start', '3')).toBe(false);
    expect(isAllowedPlainAttr('TD', 'align', 'justify')).toBe(false);
    expect(isAllowedPlainAttr('P', 'align', 'right')).toBe(false);
    expect(isAllowedPlainAttr('A', 'href', 'javascript:alert(1)')).toBe(false);
    expect(isAllowedPlainAttr('INPUT', 'type', 'password')).toBe(false);
  });
});
