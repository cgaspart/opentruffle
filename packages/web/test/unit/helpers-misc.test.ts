import { describe, expect, it } from 'vitest';
import { buildQuery, transcribeMime } from '../../src/lib/api.ts';
import { closeOpenFence } from '../../src/lib/markdown.ts';
import { defaultDeviceName, isIOS } from '../../src/lib/platform.ts';
import { parseBadge, parsePushPayload, resolveNavigate } from '../../src/lib/push-payload.ts';
import { formatBytes, formatDuration, formatRelative, formatSeparator, needsSeparator } from '../../src/lib/time.ts';
import {
  base64urlToBuffer,
  bufferToBase64url,
  credentialToJSON,
  isIpHostname,
  localhostPasskeyUrl,
  requestOptionsFromJSON,
} from '../../src/lib/webauthn.ts';
import { argPairs, humanizeTool, listPhrase, prettyJson, toolApp } from '../../src/views/convo/format.ts';

const origin = 'https://box.local';

describe('Declarative Web Push payloads', () => {
  it('parses the declarative shape with a badge', () => {
    const p = parsePushPayload(
      JSON.stringify({
        web_push: 8030,
        notification: { title: 'Ada replied', body: 'Launch moved', navigate: `${origin}/convo/3`, tag: 'thread:3' },
        app_badge: '3',
      }),
      origin,
    );
    expect(p).toEqual({
      title: 'Ada replied',
      body: 'Launch moved',
      navigate: `${origin}/convo/3`,
      tag: 'thread:3',
      silent: false,
      badge: 3,
    });
  });

  it('keeps only the path of cross-origin targets and falls back for bad input', () => {
    expect(resolveNavigate('https://evil.example/convo?x=1#y', origin)).toBe(`${origin}/convo?x=1#y`);
    expect(resolveNavigate('/home', origin)).toBe(`${origin}/home`);
    expect(resolveNavigate(undefined, origin)).toBe(`${origin}/`);
    expect(parsePushPayload('plain text', origin)?.title).toBe('plain text');
    expect(parsePushPayload('{"notification":{}}', origin)).toBeNull();
    expect(parsePushPayload('', origin)).toBeNull();
    expect(parseBadge(-1)).toBeNull();
    expect(parseBadge(4)).toBe(4);
  });
});

describe('time', () => {
  const now = new Date(2026, 11, 8, 15, 0).getTime();
  it('formats separators relative to today', () => {
    expect(formatSeparator(new Date(2026, 11, 8, 9, 52).getTime(), now, 'en-US')).toBe('Today 9:52 AM');
    expect(formatSeparator(new Date(2026, 11, 7, 18, 10).getTime(), now, 'en-US')).toBe('Yesterday 6:10 PM');
    expect(formatSeparator(new Date(2025, 2, 3, 8, 2).getTime(), now, 'en-US')).toBe('Mar 3, 2025 8:02 AM');
  });
  it('formats relative stamps, sizes and durations', () => {
    expect(formatRelative(now - 10_000, now)).toBe('now');
    expect(formatRelative(now - 5 * 60_000, now)).toBe('5m');
    expect(formatRelative(now - 3 * 3_600_000, now)).toBe('3h');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatDuration(65_400)).toBe('1:05');
    expect(needsSeparator(null, now)).toBe(true);
    expect(needsSeparator(now - 60_000, now)).toBe(false);
  });
});

describe('tool formatting', () => {
  it('humanizes qualified tool names and lists', () => {
    expect(humanizeTool('gmail.work.send_email')).toBe('Send email');
    expect(humanizeTool('webSearch')).toBe('Web search');
    expect(toolApp('slack.studio.search_messages')).toBe('slack');
    expect(toolApp('web_search')).toBeNull();
    expect(listPhrase(['a', 'b', 'a'])).toBe('a and b');
    expect(listPhrase(['a', 'b', 'c', 'd'])).toBe('a, b and 2 more');
    expect(argPairs({ party_size: 2, where: { city: 'Lisbon' } })).toEqual([
      ['party size', '2'],
      ['where', '{\n  "city": "Lisbon"\n}'],
    ]);
    expect(prettyJson('x'.repeat(10), 4)).toBe('xxxx\n…');
  });
});

describe('api helpers', () => {
  it('maps recorder mimes to ones the transcribe route accepts', () => {
    expect(transcribeMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(transcribeMime('audio/mp4;codecs=mp4a.40.2')).toBe('audio/mp4');
    expect(transcribeMime('audio/x-m4a')).toBe('audio/mp4');
    expect(transcribeMime('')).toBe('audio/webm');
  });
  it('builds query strings without empty values', () => {
    expect(buildQuery({ q: 'a b', thread: undefined, ids: [1, 2], n: 0 })).toBe('?q=a+b&ids=1%2C2&n=0');
    expect(buildQuery(undefined)).toBe('');
  });
});

describe('platform and webauthn', () => {
  it('names devices from the user agent', () => {
    const iphone =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1';
    expect(defaultDeviceName(iphone)).toBe('Safari on iPhone');
    expect(isIOS(iphone)).toBe(true);
    expect(
      defaultDeviceName(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0',
      ),
    ).toBe('Edge on Windows');
    expect(defaultDeviceName('')).toBe('Browser on this device');
  });

  it('round-trips base64url and decodes request options', () => {
    const bytes = new Uint8Array([0, 251, 255, 62, 63]);
    const s = bufferToBase64url(bytes);
    expect(s).not.toMatch(/[+/=]/);
    expect(new Uint8Array(base64urlToBuffer(s))).toEqual(bytes);
    const o = requestOptionsFromJSON({
      challenge: s,
      rpId: 'box.local',
      allowCredentials: [{ id: s, type: 'public-key', transports: [] }],
    });
    expect(new Uint8Array(o.challenge as ArrayBuffer)).toEqual(bytes);
    expect(o.rpId).toBe('box.local');
    expect(o.allowCredentials).toHaveLength(1);
    expect(o.allowCredentials?.[0]).not.toHaveProperty('transports');
  });

  it('detects IP hostnames and suggests localhost for loopback IPs', () => {
    expect(isIpHostname('127.0.0.1')).toBe(true);
    expect(isIpHostname('192.168.1.25')).toBe(true);
    expect(isIpHostname('[::1]')).toBe(true);
    expect(isIpHostname('localhost')).toBe(false);
    expect(isIpHostname('strix.tailf3a999.ts.net')).toBe(false);
    expect(
      localhostPasskeyUrl({
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: '7300',
        pathname: '/settings/account',
        search: '',
        hash: '',
      }),
    ).toBe('http://localhost:7300/settings/account');
    expect(
      localhostPasskeyUrl({
        protocol: 'https:',
        hostname: 'strix.tailf3a999.ts.net',
        port: '',
        pathname: '/',
        search: '',
        hash: '',
      }),
    ).toBeNull();
  });

  it('falls back to manual encoding when credential.toJSON() is malformed or mismatched', () => {
    const rawId = new Uint8Array([1, 2, 3, 4]).buffer;
    const expectedId = bufferToBase64url(rawId);
    const fakeCred = {
      id: `${expectedId}==`,
      rawId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      toJSON: () => ({ id: `${expectedId}==`, rawId: expectedId, type: 'public-key', response: {} }),
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: new Uint8Array([123, 125]).buffer,
        attestationObject: new Uint8Array([10, 20]).buffer,
        getTransports: () => [],
      },
    } as unknown as PublicKeyCredential;
    const out = credentialToJSON(fakeCred);
    expect(out.id).toBe(expectedId);
    expect(out.rawId).toBe(expectedId);
    expect(out.response).toMatchObject({
      clientDataJSON: bufferToBase64url(new Uint8Array([123, 125])),
      attestationObject: bufferToBase64url(new Uint8Array([10, 20])),
    });
    expect(out.response as Record<string, unknown>).not.toHaveProperty('transports');
  });
});

describe('markdown streaming', () => {
  it('closes a dangling code fence', () => {
    expect(closeOpenFence('a\n```js\nconst x')).toBe('a\n```js\nconst x\n```');
    expect(closeOpenFence('```\nx\n```')).toBe('```\nx\n```');
  });
});
