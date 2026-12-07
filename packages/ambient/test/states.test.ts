import { describe, expect, it } from 'vitest';
import {
  autoState,
  DIM_FACTOR,
  effectiveState,
  emptySignals,
  haServiceCall,
  isDimmed,
  lightFor,
  matchEffect,
  nextDimBoundary,
  normaliseWledUrl,
  OFF_SPEC,
  pruneSignals,
  RUN_STALE_MS,
  THEMES,
  wledState,
} from '../src/index.js';

const T = Date.UTC(2026, 11, 8, 12, 0);

describe('state → light mapping', () => {
  it('maps every state of every theme to a lit spec, and off to dark', () => {
    for (const theme of Object.keys(THEMES)) {
      for (const state of ['idle', 'thinking', 'attention', 'dreaming'] as const) {
        const spec = lightFor(state, theme);
        expect(spec.on).toBe(true);
        expect(spec.brightness).toBeGreaterThan(0);
        expect(spec.color.every((c) => c >= 0 && c <= 255)).toBe(true);
      }
      expect(lightFor('off', theme)).toEqual(OFF_SPEC);
    }
    expect(lightFor('thinking', 'default')).toMatchObject({
      effect: 'breathe',
      color: [217, 70, 239],
      brightness: 160,
    });
    expect(lightFor('attention', 'tron')).toMatchObject({ effect: 'blink', color: [255, 100, 0] });
    expect(lightFor('idle', 'no-such-theme')).toEqual(lightFor('idle', 'default'));
  });

  it('dims brightness inside the dimming window, never to zero', () => {
    const full = lightFor('idle', 'default');
    expect(lightFor('idle', 'default', { dimmed: true }).brightness).toBe(Math.round(full.brightness * DIM_FACTOR));
    expect(lightFor('dreaming', 'calm', { dimmed: true }).brightness).toBe(2);
    expect(lightFor('off', 'default', { dimmed: true })).toEqual(OFF_SPEC);
  });
});

describe('WLED mapping', () => {
  it('maps states to WLED JSON state', () => {
    expect(wledState(lightFor('idle', 'default'))).toEqual({
      on: true,
      bri: 90,
      transition: 7,
      seg: {
        col: [
          [124, 58, 237],
          [0, 0, 0],
          [0, 0, 0],
        ],
        fx: 0,
        sx: 0,
        ix: 128,
      },
    });
    expect(wledState(lightFor('thinking', 'default')).seg).toMatchObject({ fx: 2, sx: 200 });
    expect(wledState(lightFor('attention', 'default')).seg).toMatchObject({ fx: 1 });
    expect(wledState(lightFor('thinking', 'tron')).seg).toMatchObject({ fx: 10 });
    expect(wledState(lightFor('idle', 'rainbow')).seg).toMatchObject({ fx: 8 });
    expect(wledState(lightFor('off', 'default'))).toEqual({ on: false, transition: 7 });
  });

  it('normalises device addresses', () => {
    expect(normaliseWledUrl('wled.local')).toBe('http://wled.local');
    expect(normaliseWledUrl('http://192.168.1.40/')).toBe('http://192.168.1.40');
    expect(normaliseWledUrl('https://lights.home/wled/')).toBe('https://lights.home/wled');
    expect(() => normaliseWledUrl('ftp://x')).toThrow();
  });
});

describe('Home Assistant mapping', () => {
  it('maps states to light services, adding an effect only when the entity has one', () => {
    expect(haServiceCall(lightFor('idle', 'default'), 'light.desk')).toEqual({
      service: 'turn_on',
      data: { entity_id: 'light.desk', rgb_color: [124, 58, 237], brightness: 90, transition: 0.7 },
    });
    const wledViaHa = ['Solid', 'Blink', 'Breathe', 'Colorloop', 'Scan'];
    expect(haServiceCall(lightFor('thinking', 'default'), 'light.desk', wledViaHa).data).toMatchObject({
      effect: 'Breathe',
    });
    expect(haServiceCall(lightFor('idle', 'default'), 'light.desk', wledViaHa).data).toMatchObject({ effect: 'Solid' });
    expect(haServiceCall(lightFor('off', 'default'), 'light.desk')).toEqual({
      service: 'turn_off',
      data: { entity_id: 'light.desk', transition: 0.7 },
    });
  });

  it('matches effect names case-insensitively in candidate order', () => {
    expect(matchEffect('breathe', ['rainbow', 'pulse', 'BREATHING'])).toBe('BREATHING');
    expect(matchEffect('colorloop', ['Rainbow', 'Colorful'])).toBe('Colorful');
    expect(matchEffect('scan', ['Rainbow'])).toBeUndefined();
    expect(matchEffect('blink', null)).toBeUndefined();
  });
});

describe('automatic state', () => {
  it('prioritises attention over thinking over dreaming over idle', () => {
    const s = emptySignals();
    expect(autoState(s, T)).toBe('idle');
    s.dreamingUntil = T + 1000;
    expect(autoState(s, T)).toBe('dreaming');
    s.runs.set('r1', T);
    expect(autoState(s, T)).toBe('thinking');
    s.approvals.add('a1');
    expect(autoState(s, T)).toBe('attention');
    s.approvals.clear();
    s.attentionUntil = T + 1;
    expect(autoState(s, T)).toBe('attention');
    expect(autoState(s, T + 1)).toBe('thinking');
  });

  it('expires stale signals', () => {
    const s = emptySignals();
    s.runs.set('r1', T);
    s.dreamingUntil = T + 5;
    expect(pruneSignals(s, T + 1)).toBe(false);
    expect(pruneSignals(s, T + RUN_STALE_MS)).toBe(true);
    expect(s.runs.size).toBe(0);
    expect(s.dreamingUntil).toBeNull();
  });

  it('applies overrides until they expire', () => {
    expect(effectiveState('thinking', { state: 'off', until: null }, T)).toBe('off');
    expect(effectiveState('thinking', { state: 'attention', until: T + 10 }, T)).toBe('attention');
    expect(effectiveState('thinking', { state: 'attention', until: T + 10 }, T + 10)).toBe('thinking');
    expect(effectiveState('idle', null, T)).toBe('idle');
  });
});

describe('scheduled dimming', () => {
  const dim = { enabled: true, from: '20:00', to: '06:00' };

  it('knows when the window applies, in the user timezone', () => {
    expect(isDimmed(Date.UTC(2026, 11, 8, 21, 0), dim, 'UTC')).toBe(true);
    expect(isDimmed(Date.UTC(2026, 11, 8, 6, 0), dim, 'UTC')).toBe(false);
    expect(isDimmed(Date.UTC(2026, 11, 8, 12, 0), dim, 'UTC')).toBe(false);
    // 20:30 UTC is 21:30 in Rome (dim) and 15:30 in New York (not).
    expect(isDimmed(Date.UTC(2026, 11, 8, 20, 30), dim, 'Europe/Rome')).toBe(true);
    expect(isDimmed(Date.UTC(2026, 11, 8, 20, 30), dim, 'America/New_York')).toBe(false);
    expect(isDimmed(Date.UTC(2026, 11, 8, 21, 0), { ...dim, enabled: false }, 'UTC')).toBe(false);
  });

  it('finds the next boundary', () => {
    expect(nextDimBoundary(Date.UTC(2026, 11, 8, 12, 0), dim, 'UTC')).toBe(Date.UTC(2026, 11, 8, 20, 0));
    expect(nextDimBoundary(Date.UTC(2026, 11, 8, 20, 0), dim, 'UTC')).toBe(Date.UTC(2026, 11, 9, 6, 0));
    expect(nextDimBoundary(Date.UTC(2026, 11, 8, 19, 59, 30), dim, 'Europe/London')).toBe(Date.UTC(2026, 11, 8, 20, 0));
    expect(nextDimBoundary(T, { ...dim, enabled: false }, 'UTC')).toBeNull();
  });
});
