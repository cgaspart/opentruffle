import { THREAD_IDS } from '@opentruffle/shared';
import { createFakeSpeechEngine } from '@opentruffle/speech';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Booted, boot, type Client, signedIn, until } from './helpers.js';

/** 16 kHz mono 16-bit PCM WAV of a 440 Hz tone (what ffmpeg hands speech-to-text). */
function wav(seconds: number): Buffer {
  const rate = 16_000;
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), 44 + i * 2);
  return b;
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

interface CardJson {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  data: Record<string, unknown>;
  actions: { type: string; id: string; href?: string; tool?: string }[];
}

/**
 * M8 end to end, through the composed server and mock-llm: one sentence in Convo starts a project
 * (project_create), its confirmation card's File action files the items and produces the project's
 * mood board card (and Map item); a mood board from saved images straight from a sentence; and a
 * video found from a vague description through its keyframe caption and transcript.
 */
describe('integration: projects, mood boards and videos (M8)', { timeout: 90_000 }, () => {
  let b: Booted;
  let c: Client;
  const transcribed: number[] = [];

  beforeAll(async () => {
    b = await boot({
      scenarios: [
        {
          name: 'flow-project-ask',
          priority: 60,
          match: { last_user_regex: 'start a project called Fall campaign', has_tool_result: false },
          steps: [
            { text: 'Gathering everything about the fall campaign.' },
            {
              tool_call: {
                name: 'project_create',
                args: { name: 'Fall campaign', query: 'fall campaign wool coats autumn shoot' },
              },
            },
          ],
        },
        {
          name: 'flow-project-done',
          priority: 60,
          match: { last_tool_name: 'project_create', has_tool_result: true },
          steps: [{ text: 'I found the related items; confirm on Home to file them.' }],
        },
        {
          name: 'flow-moodboard-ask',
          priority: 60,
          match: { last_user_regex: 'mood board from my beach', has_tool_result: false },
          steps: [{ tool_call: { name: 'moodboard_create', args: { query: 'beach sunset surf waves' } } }],
        },
        {
          name: 'flow-moodboard-done',
          priority: 60,
          match: { last_tool_name: 'moodboard_create', has_tool_result: true },
          steps: [{ text: 'Your beach mood board is on Home.' }],
        },
        {
          name: 'flow-video-caption',
          priority: 60,
          match: { system_contains: 'You caption videos' },
          steps: [
            {
              text: 'A red and white lighthouse on a windy clifftop above the ocean, filmed on a phone at dusk.',
            },
          ],
        },
      ],
      start: {
        videoAnalyzer: {
          analyze: async () => ({ frames: [JPEG, JPEG], audio: wav(1), durationMs: 12_000 }),
        },
        speechEngine: createFakeSpeechEngine({
          recognize: (samples) => {
            transcribed.push(samples.length);
            return 'the wind up here at the lighthouse is unreal';
          },
        }),
      },
    });
    c = await signedIn(b.url);

    // Saved images (an app or the PWA stored them with a caption) and a few notes.
    const att = b.ot.core.agent.attachments;
    const png = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
    for (const [i, caption] of [
      'fall campaign wool coat in camel on a cobbled street, autumn shoot',
      'fall campaign scarf close-up, wool coats, autumn leaves',
      'fall campaign model in a long wool coat by the river, autumn shoot',
    ].entries()) {
      await att.put(png(i), { mime: 'image/png', filename: `fall-${i}.png`, caption });
    }
    for (const [i, caption] of ['beach sunset with surfboards', 'surf waves at the beach at sunset'].entries()) {
      await att.put(png(10 + i), { mime: 'image/png', filename: `beach-${i}.png`, caption });
    }
    await b.ot.core.map.rebuildNow({ full: true });
  }, 90_000);

  afterAll(async () => {
    await b?.close();
  });

  const cards = async () => (await c.req<{ cards: CardJson[] }>('GET', '/api/home/cards')).body.cards;

  it('one sentence starts a project; File on its card files the items and makes the mood board', async () => {
    const sent = await c.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'start a project called Fall campaign with everything from the autumn coats shoot',
    });
    expect(sent.status).toBe(202);
    const out = await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 20_000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('I found the related items; confirm on Home to file them.');

    const confirm = (await cards()).find((x) => x.kind === 'action' && x.title.includes('Fall campaign'))!;
    expect(confirm).toBeTruthy();
    const review = confirm.actions.find((a) => a.type === 'navigate')!;
    expect(review.href).toBe('/map?q=fall+campaign+wool+coats+autumn+shoot&project=Fall+campaign');
    expect(confirm.actions.find((a) => a.id === 'file')?.tool).toBe('project_create');

    const filed = await c.req<{ status: string; result: { filed: number; entity_id: string } }>(
      'POST',
      `/api/home/cards/${confirm.id}/action`,
      { action_id: 'file' },
    );
    expect(filed.status).toBe(200);
    expect(filed.body.status).toBe('done');
    expect(filed.body.result.filed).toBeGreaterThanOrEqual(3);

    const after = await cards();
    expect(after.some((x) => x.id === confirm.id)).toBe(false);
    const mood = after.find((x) => x.kind === 'moodboard' && x.title === 'Fall campaign mood board')!;
    expect(mood).toBeTruthy();
    expect((mood.data.attachment_ids as string[]).length).toBe(3);
    const entityId = mood.data.project_entity_id as string;
    const entity = await c.req<{ kind: string; name: string; links: { rel: string }[] }>(
      'GET',
      `/api/memory/entities/${entityId}`,
    );
    expect(entity.body).toMatchObject({ kind: 'project', name: 'Fall campaign' });
    expect(entity.body.links.filter((l) => l.rel === 'project_item').length).toBeGreaterThanOrEqual(3);

    // The board is on the Map too (an item of its own once the map is redrawn).
    const boards = await c.req<{ moodboards: { id: string; item_id: string; attachment_ids: string[] }[] }>(
      'GET',
      '/api/map/moodboards',
    );
    const board = boards.body.moodboards.find((x) => x.attachment_ids.length === 3)!;
    await b.ot.core.map.rebuildNow({ full: true });
    const items = await c.req<{ items: { id: string; item_type: string; title: string }[] }>(
      'GET',
      `/api/map/items?ids=${encodeURIComponent(board.item_id)}`,
    );
    expect(items.body.items).toEqual([
      expect.objectContaining({ id: board.item_id, item_type: 'moodboard', title: 'Fall campaign mood board' }),
    ]);
  });

  it('builds a mood board from saved images from one sentence (Convo and the Map)', async () => {
    const sent = await c.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'make a mood board from my beach photos',
    });
    const out = await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 20_000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('Your beach mood board is on Home.');
    const mood = (await cards()).find(
      (x) => x.kind === 'moodboard' && x.title === 'Beach sunset surf waves mood board',
    )!;
    expect((mood.data.attachment_ids as string[]).length).toBe(2);

    // The Map's own route (the PWA's "Mood board" button) refreshes the same board.
    const again = await c.req<{ moodboard: { id: string; title: string } }>('POST', '/api/map/moodboards', {
      query: 'beach sunset surf waves',
    });
    expect(again.status).toBe(200);
    expect(again.body.moodboard.title).toBe('Beach sunset surf waves mood board');
    const none = await c.req('POST', '/api/map/moodboards', { query: 'tax return receipts' });
    expect(none.status).toBe(422);
  });

  it('finds a video from a vague description (keyframe caption and transcript)', async () => {
    const form = new FormData();
    // Valid ISO BMFF `ftyp` header at bytes 4..7 (required by N-CR-2 magic-byte check); bytes 0..3 remain 'fake' for the range check below.
    form.append('file', new Blob([Buffer.from('fakeftypisom bytes')], { type: 'video/mp4' }), 'IMG_2231.mp4');
    const res = await fetch(`${b.url}/api/attachments`, { method: 'POST', body: form, headers: c.headers({}, true) });
    expect(res.status).toBe(201);
    const [video] = ((await res.json()) as { attachments: { id: string; mime: string }[] }).attachments;
    expect(video!.mime).toBe('video/mp4');

    const caption = () =>
      (
        b.ot.core.db.prepare('SELECT caption, thumb_id FROM attachments WHERE id = ?').get(video!.id) as {
          caption: string | null;
          thumb_id: string | null;
        }
      ).caption;
    await until(() => caption() !== null, 20_000, 'video caption');
    expect(caption()).toContain('lighthouse on a windy clifftop');
    expect(caption()).toContain('Speech: “the wind up here at the lighthouse is unreal”');
    expect(transcribed.length).toBeGreaterThan(0);

    await b.ot.core.map.rebuildNow({ full: true });
    const found = await c.req<{
      items: { id: string; item_type: string; title: string; thumb_id: string | null; mime?: string | null }[];
    }>('GET', `/api/map/search?q=${encodeURIComponent('that windy lighthouse clip')}`);
    const hit = found.body.items.find((i) => i.id === `att:${video!.id}`);
    expect(hit).toMatchObject({ item_type: 'video', mime: expect.stringMatching(/^video\//) });
    expect(hit!.thumb_id).toMatch(/^[a-f0-9]{64}$/);
    // The poster frame is the video's thumbnail and plays back in ranges.
    const range = await fetch(`${b.url}/api/attachments/${video!.id}`, {
      headers: { ...c.headers(), range: 'bytes=0-3' },
    });
    expect(range.status).toBe(206);
    expect(await range.text()).toBe('fake');
    // The item says its media type; a HEAD tells the peek too (a box without `MapItem.mime`).
    const head = await fetch(`${b.url}/api/attachments/${video!.id}`, { method: 'HEAD', headers: c.headers() });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toMatch(/^video\/mp4/);
    // The title the Map shows is the file name, so the PWA can tell it is a video.
    expect(hit!.title).toMatch(/\.mp4$/);
  });
});
