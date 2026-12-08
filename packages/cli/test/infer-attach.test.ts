import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadImage, MAX_IMAGE_BYTES, sniffImageMime, userMessage } from '../src/commands/infer.js';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

// Image input for `ot infer` (§1.6 D9/D11: the if2 API takes image_url parts): --attach and /attach.

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 2)]);

interface ChatBody {
  messages: { role: string; content: unknown }[];
  temperature?: number;
  max_tokens?: number;
}

/** A /v1 engine that records each chat request and answers with how many images it saw. */
async function setup() {
  const bodies: ChatBody[] = [];
  core = await startFakeCore({
    extra: async (req, res, body) => {
      if (req.url !== '/v1/chat/completions') return false;
      const b = JSON.parse(body.toString('utf8')) as ChatBody;
      bodies.push(b);
      const images = b.messages
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((p) => (p as { type: string }).type === 'image_url').length;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          created: 1,
          model: 'core',
          choices: [
            { index: 0, message: { role: 'assistant', content: `I see ${images} image(s)` }, finish_reason: 'stop' },
          ],
        }),
      );
      return true;
    },
  });
  t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
  writeFileSync(join(t.dir, 'cat.png'), PNG);
  writeFileSync(join(t.dir, 'dog.jpg'), JPEG);
  writeFileSync(join(t.dir, 'notes.txt'), 'not an image at all');
  return { t, bodies };
}

describe('ot infer --attach', () => {
  it('sends images as data: URL parts after the text', async () => {
    const { t, bodies } = await setup();
    const r = await ot(t, 'infer', '--json', '--attach', 'cat.png', '--attach', 'dog.jpg', 'what animals are these?');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json()).toMatchObject({
      ok: true,
      text: 'I see 2 image(s)',
      images: [
        { name: 'cat.png', mime: 'image/png', bytes: PNG.length },
        { name: 'dog.jpg', mime: 'image/jpeg', bytes: JPEG.length },
      ],
    });
    expect(bodies[0]!.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what animals are these?' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG.toString('base64')}` } },
        ],
      },
    ]);
  });

  it('passes http(s) image URLs through and refuses files that are not images', async () => {
    const { t, bodies } = await setup();
    let r = await ot(t, 'infer', '--json', '--attach', 'https://example.com/a.png', 'describe');
    expect(r.code).toBe(EXIT.ok);
    expect(bodies[0]!.messages[0]!.content).toEqual([
      { type: 'text', text: 'describe' },
      { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    ]);
    r = await ot(t, 'infer', '--json', '--attach', 'notes.txt', 'describe');
    expect(r.code).toBe(EXIT.usage);
    expect(r.json()).toMatchObject({ ok: false, error: { message: expect.stringMatching(/not a png, jpeg/) } });
    r = await ot(t, 'infer', '--attach', 'missing.png', 'describe');
    expect(r.code).toBe(EXIT.usage);
    expect(bodies).toHaveLength(1);
  });
});

describe('ot infer REPL /attach', () => {
  it('attaches to the next message only, lists, detaches, and sets generation controls', async () => {
    const { t, bodies } = await setup();
    t.deps.io = { ...t.io, stdinIsTTY: true };
    const lines = [
      '/attach',
      '/attach cat.png',
      '/attach',
      'what is this?',
      'and now?',
      '/attach dog.jpg',
      '/detach',
      '/temperature 0.2',
      '/max-tokens 64',
      'plain question',
      '/temperature off',
      '/attach notes.txt',
      '/exit',
    ];
    t.deps.io.prompt = async () => lines.shift() ?? null;
    const r = await ot(t, 'infer');
    expect(r.code).toBe(EXIT.ok);
    expect(r.err).toMatch(/no images attached \(\/attach <file\|url>\)/);
    expect(r.err).toMatch(/attached cat\.png \(image\/png, 1 KiB\); it goes with your next message/);
    expect(r.err).toMatch(/dropped 1 image\(s\)/);
    expect(r.err).toMatch(/temperature 0\.2/);
    expect(r.err).toMatch(/max tokens 64/);
    expect(r.err).toMatch(/error: notes\.txt is not a png, jpeg, gif or bmp image/);
    expect(r.out).toMatch(/I see 1 image\(s\)/);

    expect(bodies).toHaveLength(3);
    // First turn: text + the image.
    expect(bodies[0]!.messages.at(-1)!.content).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
    ]);
    // Second turn: plain text; the image stays in the history it belongs to.
    expect(bodies[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'and now?' });
    expect(Array.isArray(bodies[1]!.messages[0]!.content)).toBe(true);
    // The detached image never went out; the generation controls did.
    expect(bodies[2]!.messages.at(-1)).toEqual({ role: 'user', content: 'plain question' });
    expect(bodies[2]).toMatchObject({ temperature: 0.2, max_tokens: 64 });
  });

  it('keeps the images attached when the turn fails', async () => {
    let calls = 0;
    core = await startFakeCore({
      extra: async (req, res) => {
        if (req.url !== '/v1/chat/completions') return false;
        calls++;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":{"code":"engine","message":"engine down"}}');
        return true;
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    writeFileSync(join(t.dir, 'cat.png'), PNG);
    t.deps.io = { ...t.io, stdinIsTTY: true };
    const lines = ['/attach cat.png', 'what is this?', '/attach'];
    t.deps.io.prompt = async () => lines.shift() ?? null;
    const r = await ot(t, 'infer');
    expect(calls).toBe(1);
    expect(r.err).toMatch(/engine down/);
    expect(r.err).toMatch(/ {2}cat\.png \(image\/png/);
  });
});

describe('image helpers', () => {
  it('sniffs the type from the bytes', () => {
    expect(sniffImageMime(PNG)).toBe('image/png');
    expect(sniffImageMime(JPEG)).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImageMime(Buffer.concat([Buffer.from('BM'), Buffer.alloc(30)]))).toBe('image/bmp');
    expect(sniffImageMime(Buffer.from('RIFF....WEBPVP8 '))).toBeNull();
    expect(sniffImageMime(Buffer.alloc(0))).toBeNull();
  });

  it('takes data: URLs and refuses oversized or malformed ones', () => {
    const url = `data:image/png;base64,${PNG.toString('base64')}`;
    expect(loadImage('/', url)).toMatchObject({ mime: 'image/png', url });
    expect(() => loadImage('/', 'data:text/plain;base64,aGk=')).toThrow(/data: URL must be/);
    const big = `data:image/png;base64,${'A'.repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8)}`;
    expect(() => loadImage('/', big)).toThrow(/larger than 20 MiB/);
    expect(() => loadImage('/', 'https://exa mple.com/x.png')).toThrow(/not a valid URL/);
  });

  it('builds plain or multimodal user messages', () => {
    expect(userMessage('hi', [])).toEqual({ role: 'user', content: 'hi' });
    const img = { name: 'x', mime: 'image/png', bytes: 1, url: 'data:image/png;base64,AA==' };
    expect(userMessage('', [img])).toEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: img.url } }],
    });
    expect(() => userMessage('hi', Array(9).fill(img))).toThrow(/at most 8 images/);
  });
});
