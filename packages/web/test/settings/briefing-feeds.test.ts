import type { InstallSession } from '@opentruffle/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  addFeed,
  FEEDS_APP_ID,
  type FeedInstallApi,
  FeedInstallError,
  feedLabel,
  normalizeFeedInput,
} from '../../src/views/settings/schedules/feeds.ts';

const session = (o: Partial<InstallSession> = {}): InstallSession => ({
  id: 's1',
  app_id: FEEDS_APP_ID,
  connection_id: null,
  status: 'running',
  step_index: 0,
  step_count: 1,
  step_type: null,
  prompt: null,
  error: null,
  ...o,
});

const feedsForm = (): Partial<InstallSession> => ({
  status: 'awaiting_user',
  step_type: 'text',
  prompt: { type: 'form', fields: [{ id: 'feeds', label: 'Feed URLs', secret: false }] },
});

function fakeApi(script: { gets: Partial<InstallSession>[]; answer?: Partial<InstallSession> | Error }) {
  const gets = [...script.gets];
  const api: FeedInstallApi & { answers: Record<string, unknown>[] } = {
    answers: [],
    startInstall: vi.fn(async () => session()),
    addConnection: vi.fn(async () => session()),
    get: vi.fn(async () => session(gets.shift() ?? { status: 'error', error: 'script ran out' })),
    answer: vi.fn(async (_id: string, answers: Record<string, unknown>) => {
      api.answers.push(answers);
      if (script.answer instanceof Error) throw script.answer;
      return session(script.answer ?? { status: 'done' });
    }),
    cancel: vi.fn(async () => {}),
    sleep: async () => {},
  };
  return api;
}

describe('briefing feeds (H11)', () => {
  it('validates one feed address at a time', () => {
    expect(normalizeFeedInput(' news.example.com/rss ')).toEqual({ ok: true, url: 'https://news.example.com/rss' });
    expect(normalizeFeedInput('http://192.168.1.5/feed#x')).toEqual({ ok: true, url: 'http://192.168.1.5/feed' });
    expect(normalizeFeedInput('')).toMatchObject({ ok: false, error: /Enter a feed/ });
    expect(normalizeFeedInput('a.com b.com')).toMatchObject({ ok: false, error: /one address/ });
    expect(normalizeFeedInput('ftp://a.example/feed')).toMatchObject({ ok: false, error: /http and https/ });
    expect(normalizeFeedInput('intranet')).toMatchObject({ ok: false, error: /no domain/ });
  });

  it('labels feeds by address, uniquely', () => {
    expect(feedLabel('https://www.example.com/feed/')).toBe('example.com/feed');
    expect(feedLabel('https://example.com/feed', ['Example.com/feed'])).toBe('example.com/feed 2');
    expect(feedLabel(`https://a.example/${'p'.repeat(80)}`)).toHaveLength(60);
  });

  it('installs the feeds app with the first feed, answering its form', async () => {
    const api = fakeApi({ gets: [{ status: 'running' }, feedsForm()] });
    const r = await addFeed(api, { url: 'https://news.example.com/rss', installed: false, takenLabels: [] });
    expect(r.kind).toBe('done');
    expect(api.startInstall).toHaveBeenCalledWith('news.example.com/rss');
    expect(api.addConnection).not.toHaveBeenCalled();
    expect(api.answers).toEqual([{ feeds: 'https://news.example.com/rss' }]);
  });

  it('adds a connection when the app is installed, and waits while the box works', async () => {
    const api = fakeApi({ gets: [feedsForm(), { status: 'done' }], answer: { status: 'running' } });
    const r = await addFeed(api, {
      url: 'https://jo.example.org/atom.xml',
      installed: true,
      takenLabels: ['jo.example.org/atom.xml'],
    });
    expect(r).toMatchObject({ kind: 'done', session: { status: 'done' } });
    expect(api.addConnection).toHaveBeenCalledWith('jo.example.org/atom.xml 2');
  });

  it('hands an unexpected prompt to the install dialog', async () => {
    const api = fakeApi({
      gets: [feedsForm()],
      answer: { status: 'awaiting_user', prompt: { type: 'oauth', authorize_url: 'https://x.example' } },
    });
    const r = await addFeed(api, { url: 'https://a.example/rss', installed: true, takenLabels: [] });
    expect(r.kind).toBe('continue');
  });

  it('reports failures and drops a session whose answer was rejected', async () => {
    const failing = fakeApi({ gets: [{ status: 'error', error: 'RSS & Atom feeds is not in the catalog' }] });
    await expect(addFeed(failing, { url: 'https://a.example/rss', installed: false, takenLabels: [] })).rejects.toThrow(
      'not in the catalog',
    );
    const rejected = fakeApi({ gets: [feedsForm()], answer: new Error('Feed URLs is not valid') });
    await expect(addFeed(rejected, { url: 'https://a.example/rss', installed: true, takenLabels: [] })).rejects.toThrow(
      'not valid',
    );
    expect(rejected.cancel).toHaveBeenCalledWith('s1');
    const stuck = fakeApi({ gets: Array.from({ length: 200 }, () => ({ status: 'running' as const })) });
    await expect(
      addFeed(stuck, { url: 'https://a.example/rss', installed: true, takenLabels: [] }),
    ).rejects.toBeInstanceOf(FeedInstallError);
  });
});
