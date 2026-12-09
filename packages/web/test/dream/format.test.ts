import { describe, expect, it } from 'vitest';
import {
  adaptersServe,
  advanceStatus,
  backByLine,
  canRollBackTo,
  canRunNow,
  evalBar,
  evalGroups,
  formatCount,
  formatDelta,
  formatNightLong,
  formatNightShort,
  formatWallTime,
  galleryItems,
  isInProgress,
  MAX_SE_UNITS,
  metricLabel,
  modeBanner,
  nextWindowLine,
  nightDate,
  selectedLabel,
  selectedNote,
  statusForPhase,
} from '../../src/views/dream/format.ts';
import { adapter, dream, dreamWorld, evalResult, promotedGate, status } from './seed.ts';

describe('dates', () => {
  it('reads the night as a local date', () => {
    const d = nightDate('2026-12-07');
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2026, 11, 7, 0]);
    expect(formatNightShort('2026-12-07', 'en-US')).toBe('Dec 7');
    expect(formatNightLong('2026-12-07', new Date(2026, 11, 8).getTime(), 'en-US')).toBe('Monday, December 7');
    expect(formatNightLong('2025-12-07', new Date(2026, 11, 8).getTime(), 'en-US')).toBe('Sunday, December 7, 2025');
  });

  it('formats durations and counts', () => {
    expect(formatWallTime(40 * 60)).toBe('40 min');
    expect(formatWallTime(2 * 3600)).toBe('2 h');
    expect(formatWallTime(5400)).toBe('1 h 30 min');
    expect(formatCount(999)).toBe('999');
    expect(formatCount(1500)).toBe('1.5K');
    expect(formatCount(2000)).toBe('2K');
    expect(formatCount(84_000)).toBe('84K');
    expect(formatCount(1_200_000)).toBe('1.2M');
  });

  it('says when the next dream is', () => {
    const evening = new Date(2026, 11, 8, 21, 30).getTime();
    expect(nextWindowLine(new Date(2026, 11, 9, 1, 0).getTime(), evening, 'en-US')).toBe(
      'Next dream tonight at 1:00 AM',
    );
    expect(nextWindowLine(new Date(2026, 11, 8, 23, 0).getTime(), evening, 'en-US')).toBe(
      'Next dream tonight at 11:00 PM',
    );
    const morning = new Date(2026, 11, 8, 0, 30).getTime();
    expect(nextWindowLine(new Date(2026, 11, 8, 1, 0).getTime(), morning, 'en-US')).toBe('Next dream today at 1:00 AM');
    expect(nextWindowLine(new Date(2026, 11, 9, 14, 0).getTime(), evening, 'en-US')).toBe(
      'Next dream tomorrow at 2:00 PM',
    );
    expect(nextWindowLine(new Date(2026, 11, 11, 1, 0).getTime(), evening, 'en-US')).toBe(
      'Next dream Friday at 1:00 AM',
    );
    expect(nextWindowLine(null)).toBeNull();
  });

  it('says the window is open while it is, instead of a "next" time already past', () => {
    // During a window the server reports that window's start (dream orchestrator `statusNow`).
    const opened = new Date(2026, 11, 9, 1, 0).getTime();
    const inside = new Date(2026, 11, 9, 2, 0).getTime();
    expect(nextWindowLine(opened, inside, 'en-US')).toBe('Dream window open since 1:00 AM');
    expect(nextWindowLine(opened, opened, 'en-US')).toBe('Dream window open since 1:00 AM');
    // A window that opened before midnight and is still open the next morning.
    const lateOpen = new Date(2026, 11, 8, 23, 0).getTime();
    expect(nextWindowLine(lateOpen, inside, 'en-US')).toBe('Dream window open since 11:00 PM');
    // One minute before it opens it is still the next dream.
    expect(nextWindowLine(opened, opened - 60_000, 'en-US')).toBe('Next dream today at 1:00 AM');
  });

  it('says when the next dream is in the box’s time zone, whatever the device’s zone', () => {
    // The box is in New York with a 01:00–07:00 window; the device is in Manila (13 h ahead).
    // 2026-12-09T06:00Z is 1:00 AM in New York and 2:00 PM in Manila.
    const next = Date.UTC(2026, 11, 9, 6, 0);
    const nyEvening = Date.UTC(2026, 11, 9, 2, 30); // Dec 8, 9:30 PM in New York
    expect(nextWindowLine(next, nyEvening, 'en-US', 'America/New_York')).toBe('Next dream tonight at 1:00 AM');
    expect(nextWindowLine(next, nyEvening, 'en-US', 'Asia/Manila')).toBe('Next dream today at 2:00 PM');
    // Two days out: the weekday is the box's.
    expect(nextWindowLine(Date.UTC(2026, 11, 11, 6, 0), nyEvening, 'en-US', 'America/New_York')).toBe(
      'Next dream Friday at 1:00 AM',
    );
    // An unknown zone falls back to the device's zone rather than throwing.
    expect(nextWindowLine(next, nyEvening, 'en-US', 'Not/AZone')).toBe(nextWindowLine(next, nyEvening, 'en-US'));
    expect(backByLine({ back_by: next }, 'en-US', 'America/New_York')).toBe('Dreaming — back by 1:00 AM');
  });

  it('shows when the core is back while training', () => {
    expect(backByLine({ back_by: new Date(2026, 11, 9, 5, 40).getTime() }, 'en-GB')).toBe('Dreaming — back by 5:40');
    expect(backByLine({ back_by: null })).toBeNull();
  });
});

describe('status', () => {
  it('maps progress phases onto the run state machine', () => {
    expect(statusForPhase('generating')).toBe('generating');
    expect(statusForPhase('linting')).toBe('generating');
    expect(statusForPhase('teacher')).toBe('training');
    expect(statusForPhase('evals_likelihood')).toBe('training');
    expect(statusForPhase('converting')).toBe('training');
    expect(statusForPhase('evals_generation')).toBe('evaluating');
    expect(statusForPhase('gating')).toBe('evaluating');
    // After the gate or a Wake only the server knows how the night ended.
    expect(statusForPhase('summarising')).toBeNull();
    expect(statusForPhase('restoring')).toBeNull();
    expect(isInProgress('training')).toBe(true);
    expect(isInProgress('awaiting_review')).toBe(false);
    expect(isInProgress(null)).toBe(false);
  });

  it('explains every mode except full weights', () => {
    expect(modeBanner(status())).toBeNull();
    const io = modeBanner(status({ mode: 'insights_only', mode_reason: ' grouped_mm crashed on gfx1151 ' }));
    expect(io?.tone).toBe('warn');
    expect(io?.title).toMatch(/insights-only/);
    expect(io?.reason).toBe('grouped_mm crashed on gfx1151');
    const prof = modeBanner(status({ mode: 'disabled_profile' }));
    expect(prof?.title).toBe('Weight updates require the standard profile');
    expect(prof?.body).toMatch(/can’t load dream adapters/);
    expect(prof?.link?.to).toBe('/settings/models');
    expect(prof?.reason).toBeNull();
    expect(modeBanner(status({ mode: 'disabled' }))?.link?.to).toBe('/settings/dream');
  });

  it('only moves a running night forward', () => {
    expect(advanceStatus('scheduled', 'generating')).toBe('generating');
    expect(advanceStatus('generating', 'teacher')).toBe('training');
    expect(advanceStatus('awaiting_review', 'stopping_engines')).toBe('training');
    expect(advanceStatus('training', 'gating')).toBe('evaluating');
    // Never backwards.
    expect(advanceStatus('evaluating', 'converting')).toBe('evaluating');
    expect(advanceStatus('awaiting_review', 'exporting')).toBe('awaiting_review');
    // Post-gate and post-Wake phases keep the status as it is.
    expect(advanceStatus('evaluating', 'summarising')).toBe('evaluating');
    expect(advanceStatus('training', 'restoring')).toBe('training');
    // An ended night never comes back.
    for (const end of ['promoted', 'rejected', 'aborted', 'failed', 'skipped'] as const) {
      for (const phase of ['generating', 'training', 'gating', 'summarising', 'restoring'] as const) {
        expect(advanceStatus(end, phase)).toBe(end);
      }
    }
  });

  it('says when the selected version cannot serve under the engine profile', () => {
    expect(adaptersServe('weights')).toBe(true);
    expect(adaptersServe('disabled_profile')).toBe(false);
    expect(selectedLabel('weights')).toBe('Active');
    expect(selectedLabel('disabled_profile')).toBe('Selected');
    expect(selectedNote('weights')).toMatch(/talking to now/);
    expect(selectedNote('disabled_profile')).not.toMatch(/talking to now/);
    expect(selectedNote('disabled_profile')).toMatch(/Standard profile/);
  });

  it('offers Dream now only when a dream could start', () => {
    expect(canRunNow(status())).toBe(true);
    expect(canRunNow(status({ mode: 'insights_only' }))).toBe(true);
    expect(canRunNow(status({ mode: 'disabled' }))).toBe(false);
    expect(canRunNow(status({ mode: 'disabled_profile' }))).toBe(false);
    expect(canRunNow(status({ current: dream({ id: 'x', night: '2026-12-08', status: 'training' }) }))).toBe(false);
    expect(canRunNow(status({ current: dream({ id: 'x', night: '2026-12-08', status: 'awaiting_review' }) }))).toBe(
      false,
    );
    expect(canRunNow(status({ current: dream({ id: 'x', night: '2026-12-08', status: 'promoted' }) }))).toBe(true);
  });
});

describe('galleryItems', () => {
  const w = dreamWorld(new Date(2026, 11, 8, 12).getTime());

  it('orders nights oldest first and resolves adapters', () => {
    const items = galleryItems([...w.dreams].reverse(), w.adapters, 'ad4');
    expect(items.map((i) => i.dream.id)).toEqual(['dr1', 'dr2', 'dr3', 'dr4', 'dr5']);
    const by = Object.fromEntries(items.map((i) => [i.dream.id, i]));
    expect(by.dr4?.active).toBe(true);
    expect(by.dr2?.active).toBe(false);
    expect(by.dr1?.depth).toBe(1);
    expect(by.dr2?.depth).toBe(2);
    expect(by.dr4?.depth).toBe(3);
    expect(by.dr4?.kept).toBe(true);
    // The gate rejected dr3 and dr5 had nothing to learn: hollow, uncoloured orbs.
    expect(by.dr3?.kept).toBe(false);
    expect(by.dr3?.palette).toBeNull();
    expect(by.dr5?.adapter).toBeNull();
    expect(by.dr5?.depth).toBe(0);
  });

  it('borrows the adapter palette when the night has none', () => {
    const items = galleryItems(
      [dream({ id: 'd', night: '2026-12-01', adapter_id: 'a' })],
      [adapter({ id: 'a', status: 'active', palette: ['#112233'] })],
      'a',
    );
    expect(items[0]?.palette).toEqual(['#112233']);
  });

  it('colours a night still forming like the version it grows from', () => {
    const forming = dream({ id: 'dr6', night: '2026-12-09', status: 'training' });
    const items = galleryItems([...w.dreams, forming], w.adapters, 'ad4');
    const last = items.at(-1)!;
    expect(last.dream.id).toBe('dr6');
    expect(last.palette).toEqual(w.adapters.find((a) => a.id === 'ad4')?.palette);
    expect(last.depth).toBe(3);
    expect(last.kept).toBe(false);
    // After a reset there is nothing to grow from.
    expect(galleryItems([forming], w.adapters, null)[0]?.palette).toBeNull();
  });

  it('colours a night training its candidate like the version it grows from', () => {
    const candidate = adapter({ id: 'ad6', status: 'candidate', parent_id: 'ad4', palette: [] });
    for (const s of ['training', 'evaluating'] as const) {
      const forming = dream({ id: 'dr6', night: '2026-12-09', status: s, adapter_id: 'ad6' });
      const last = galleryItems([...w.dreams, forming], [...w.adapters, candidate], 'ad4').at(-1)!;
      expect(last.adapter?.id).toBe('ad6');
      expect(last.kept).toBe(false);
      expect(last.active).toBe(false);
      expect(last.palette).toEqual(w.adapters.find((a) => a.id === 'ad4')?.palette);
      expect(last.depth).toBe(3);
    }
    // Once the gate rejects it, the night is hollow again.
    const rejected = dream({ id: 'dr6', night: '2026-12-09', status: 'rejected', adapter_id: 'ad6' });
    const gone = galleryItems([rejected], [...w.adapters, { ...candidate, status: 'rejected' }], 'ad4')[0]!;
    expect(gone.palette).toBeNull();
    expect(gone.depth).toBe(0);
  });

  it('orders two runs of one night by start time', () => {
    const items = galleryItems(
      [
        dream({ id: 'late', night: '2026-12-01', started_at: 20 }),
        dream({ id: 'early', night: '2026-12-01', started_at: 10 }),
      ],
      [],
      null,
    );
    expect(items.map((i) => i.dream.id)).toEqual(['early', 'late']);
  });

  it('allows rolling back only to kept, inactive adapters', () => {
    expect(canRollBackTo(adapter({ id: 'a', status: 'previous' }), 'b')).toBe(true);
    expect(canRollBackTo(adapter({ id: 'a', status: 'retired' }), null)).toBe(true);
    expect(canRollBackTo(adapter({ id: 'a', status: 'active' }), 'a')).toBe(false);
    expect(canRollBackTo(adapter({ id: 'a', status: 'rejected' }), 'b')).toBe(false);
    expect(canRollBackTo(adapter({ id: 'a', status: 'candidate' }), 'b')).toBe(false);
    expect(canRollBackTo(null, 'b')).toBe(false);
  });
});

describe('eval deltas', () => {
  it('formats each measure in its own unit', () => {
    expect(formatDelta(evalResult({ metric: 'wikitext_ppl', kind: 'likelihood', best: 8, delta: 0.12 }))).toBe('+1.5%');
    expect(
      formatDelta(
        evalResult({
          metric: 'mmlu_pro',
          kind: 'likelihood',
          measure: 'accuracy',
          candidate: 0.6,
          best: 0.61,
          delta: -0.01,
        }),
      ),
    ).toBe('-1.0 pt');
    expect(
      formatDelta(
        evalResult({ metric: 'ifeval', kind: 'generation', measure: 'generation', candidate: 81, best: 80, delta: 1 }),
      ),
    ).toBe('+1.0 pt');
    expect(
      formatDelta(
        evalResult({ metric: 'preference_margin', kind: 'personalization', measure: 'margin', delta: 0.0721 }),
      ),
    ).toBe('+0.072 nats/token');
    expect(
      formatDelta(evalResult({ metric: 'needle_16k_ll', kind: 'likelihood', measure: 'loglik', delta: -0.0001 })),
    ).toBe('0.000 nats');
  });

  it('scales bars in standard errors, positive = better', () => {
    // Perplexity down is better.
    const ppl = evalBar(
      evalResult({ metric: 'gold_ppl', kind: 'personalization', delta: -0.3, se: 0.1, improved: true }),
    );
    expect(ppl.score).toBeCloseTo(3);
    expect(ppl.fraction).toBeCloseTo(3 / MAX_SE_UNITS);
    expect(ppl.tone).toBe('better');
    expect(ppl.description).toMatch(/improved/);
    // Accuracy down is worse, and clamps.
    const acc = evalBar(
      evalResult({
        metric: 'arc_challenge',
        kind: 'likelihood',
        higher_is_better: true,
        delta: -0.5,
        se: 0.01,
        regressed: true,
      }),
    );
    expect(acc.score).toBe(-MAX_SE_UNITS);
    expect(acc.fraction).toBe(-1);
    expect(acc.tone).toBe('worse');
    // Zero SE: full bar in the direction of the change, none for no change.
    expect(evalBar(evalResult({ metric: 'x', kind: 'likelihood', delta: -1, se: 0 })).score).toBe(MAX_SE_UNITS);
    expect(evalBar(evalResult({ metric: 'x', kind: 'likelihood', delta: 0, se: 0 })).score).toBe(0);
  });

  it('groups personalization first, in spec order', () => {
    const groups = evalGroups(promotedGate().results);
    expect(groups.map((g) => g.kind)).toEqual(['personalization', 'generation', 'likelihood']);
    expect(groups[0]?.bars.map((b) => b.metric)).toEqual(['gold_ppl', 'preference_margin']);
    expect(groups[2]?.bars.map((b) => b.metric)).toEqual(['wikitext_ppl', 'mmlu_pro']);
    expect(evalGroups([])).toEqual([]);
  });

  it('labels metrics for people', () => {
    expect(metricLabel('authorship_margin')).toBe('Sounds like you');
    expect(metricLabel('some_new_metric')).toBe('Some new metric');
  });
});
