import { describe, expect, it } from 'vitest';
import { candidateTitles, moodboardAsItem, moodboardIdOf } from '../../src/views/map/create.ts';
import { openTarget } from '../../src/views/map/links.ts';
import {
  isMoodboardItem,
  parsePreviewTable,
  previewLine,
  richKind,
  richLabel,
  splitRow,
  tagColumns,
  tagTone,
} from '../../src/views/map/rich.ts';
import { mapIntent, mapSearch } from '../../src/views/map/search.ts';
import { activeHighlight, useMapUi } from '../../src/views/map/store.ts';
import { item } from './fixtures.ts';

/** M8 on the Map: link intents, the create panel state and the rich item kinds. */

// The map module's table preview (packages/map/src/tables.ts `tableMarkdown`).
const SHOT_LIST = [
  '| Shot | Look | Tag |',
  '| --- | --- | --- |',
  '| Coat on the pier | Rust wool | Select |',
  '| Dunes at dusk | Camel | Hero |',
  '| Café window | Charcoal \\| grey | Hold |',
  '…and 3 more rows',
].join('\n');

describe('map link intents', () => {
  it('keeps q, project and item from the URL (the router may hand numbers over)', () => {
    expect(mapSearch.parse({ q: ' fall coats ', project: 'Fall campaign' })).toEqual({
      q: 'fall coats',
      project: 'Fall campaign',
    });
    expect(mapSearch.parse({ q: 2024 })).toEqual({ q: '2024' });
    expect(mapSearch.parse({ q: '', project: { x: 1 }, item: 'mb:b1' })).toEqual({ item: 'mb:b1' });
  });

  it('reads the one-shot intent', () => {
    expect(mapIntent({ q: 'autumn shoot', project: 'Fall campaign' })).toEqual({
      kind: 'project',
      name: 'Fall campaign',
      query: 'autumn shoot',
    });
    expect(mapIntent({ project: 'Fall campaign' })).toEqual({
      kind: 'project',
      name: 'Fall campaign',
      query: 'Fall campaign',
    });
    expect(mapIntent({ item: 'mb:b1', q: 'x' })).toEqual({ kind: 'item', id: 'mb:b1' });
    expect(mapIntent({ q: 'billboard', c: 'launch' })).toEqual({ kind: 'search', query: 'billboard' });
    expect(mapIntent({ view: 'now', c: 'launch' })).toBeNull();
  });
});

describe('create panel state', () => {
  it('opens prefilled, closes search and the peek, and its matches light up', () => {
    const s = useMapUi.getState();
    s.reset();
    s.setSearchOpen(true);
    s.setSearchHighlight(['a']);
    s.openPeek('x');
    s.openCreate('project', { name: 'Fall campaign', query: 'coats' });
    let st = useMapUi.getState();
    expect(st.create).toMatchObject({ mode: 'project', name: 'Fall campaign', query: 'coats' });
    expect(st.searchOpen).toBe(false);
    expect(st.peek).toBeNull();
    const first = st.create!.nonce;
    s.openCreate('project', { name: 'Other' });
    expect(useMapUi.getState().create!.nonce).not.toBe(first);

    s.setProjectHighlight(['p1', 'p2']);
    st = useMapUi.getState();
    expect(activeHighlight(st)).toEqual(['p1', 'p2']);
    s.setAsk(['q1'], null, null);
    expect(activeHighlight(useMapUi.getState())).toEqual(['q1']);
    s.clearAsk();
    s.openPeek('y');
    st = useMapUi.getState();
    expect(st.create).toBeNull();
    expect(st.projectHighlight).toEqual([]);
    s.reset();
  });

  it('shows a few candidates and counts the rest', () => {
    const items = Array.from({ length: 8 }, (_, i) => item({ id: `i${i}` }));
    const r = candidateTitles(items);
    expect(r.shown.map((i) => i.id)).toEqual(['i0', 'i1', 'i2', 'i3', 'i4', 'i5']);
    expect(r.more).toBe(2);
    expect(candidateTitles(items.slice(0, 2)).more).toBe(0);
  });
});

describe('rich items', () => {
  it('reads a table preview, with escaped pipes and the hidden row count', () => {
    const t = parsePreviewTable(SHOT_LIST)!;
    expect(t.header).toEqual(['Shot', 'Look', 'Tag']);
    expect(t.rows).toHaveLength(3);
    expect(t.rows[2]).toEqual(['Café window', 'Charcoal | grey', 'Hold']);
    expect(t.more).toBe(3);
    expect(splitRow('| a | b \\| c |')).toEqual(['a', 'b | c']);
    expect(parsePreviewTable('Embargoed until March 3.')).toBeNull();
    expect(parsePreviewTable('| a | b |\nnot a separator\n| 1 | 2 |')).toBeNull();
    expect(previewLine({ preview: SHOT_LIST })).toBe('Table · 3 columns · 6 rows · Shot, Look, Tag');
    expect(previewLine({ preview: 'plain' })).toBe('plain');
  });

  it('finds the tag columns (Select/Hero/Hold/Alt) by header or by repetition', () => {
    expect([...tagColumns(parsePreviewTable(SHOT_LIST)!)]).toEqual([2]);
    const repeated = parsePreviewTable(
      [
        '| Look | Choice | Note |',
        '| --- | --- | --- |',
        '| a | Hero | the long one with words |',
        '| b | Alt | another sentence here |',
        '| c | Hero | and a third |',
        '| d | Alt | more |',
      ].join('\n'),
    )!;
    expect([...tagColumns(repeated)]).toEqual([1]);
    const noTags = parsePreviewTable(
      ['| Name | Email |', '| --- | --- |', '| Ana | ana@x.test |', '| Bo | bo@x.test |'].join('\n'),
    )!;
    expect(tagColumns(noTags).size).toBe(0);
    expect(tagTone('Hero')).toBe(tagTone(' hero '));
  });

  it('tells mood boards, tables and videos apart by their item type', () => {
    expect(richKind(item({ id: 'mb:b1', item_type: 'moodboard' }))).toBe('moodboard');
    expect(isMoodboardItem({ item_type: 'moodboard' })).toBe(true);
    expect(isMoodboardItem({ item_type: 'image' })).toBe(false);
    expect(richKind(item({ id: 'att:1', item_type: 'table', preview: SHOT_LIST }))).toBe('table');
    // A table whose preview is not a Markdown table gets the plain card (labelled by its type).
    expect(richKind(item({ id: 'att:7', item_type: 'table', preview: 'Rows of numbers' }))).toBeNull();
    expect(richKind(item({ id: 'att:2', item_type: 'video', title: 'Lighthouse.MOV' }))).toBe('video');
    // Older types are what they say: a document with a table preview is no table card.
    expect(richKind(item({ id: 'att:3', item_type: 'document', preview: SHOT_LIST }))).toBeNull();
    expect(richKind(item({ id: 'att:6', item_type: 'attachment', title: 'clip.mp4' }))).toBeNull();
    expect(richKind(item({ id: 'p1', item_type: 'image', title: 'Hero shot' }))).toBeNull();
    expect(richLabel('moodboard')).toBe('Mood board');
    expect(richLabel(null)).toBeNull();
  });

  it('a mood board is not a file to open, and peeks from its own record', () => {
    expect(openTarget({ id: 'mb:b1', item_type: 'moodboard', item_id: 'b1' })).toBeNull();
    expect(openTarget({ id: 'att:1', item_type: 'image', item_id: 'a'.repeat(64) })).toMatchObject({ kind: 'href' });
    expect(openTarget({ id: 'att:2', item_type: 'video', item_id: 'b'.repeat(64) })).toMatchObject({ kind: 'href' });
    expect(moodboardIdOf('mb:b1')).toBe('b1');
    expect(moodboardIdOf('att:1')).toBeNull();
    expect(moodboardIdOf('mb:')).toBeNull();
    const it = moodboardAsItem({
      id: 'b1',
      item_id: 'mb:b1',
      title: 'Fall mood board',
      query: 'autumn coats',
      attachment_ids: ['a'.repeat(64), 'b'.repeat(64)],
      layout: 'collage',
      project_entity_id: null,
      card_id: null,
      created_at: 1,
      updated_at: 2,
    });
    expect(it).toMatchObject({
      id: 'mb:b1',
      item_type: 'moodboard',
      item_id: 'b1',
      mime: null,
      thumb_id: 'a'.repeat(64),
      preview: 'Mood board · 2 images · autumn coats',
      x: null,
    });
    expect(richKind(it)).toBe('moodboard');
  });
});
