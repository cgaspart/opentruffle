import { describe, expect, it } from 'vitest';
import { plainExcerpt, quoteText } from '../../src/views/convo/format';

describe('plainExcerpt', () => {
  it('drops the markdown markers a rendered reply does not show', () => {
    expect(plainExcerpt('Ada moved the launch to **the 12th**. The press embargo lifts at 9am.')).toBe(
      'Ada moved the launch to the 12th. The press embargo lifts at 9am.',
    );
    expect(plainExcerpt('You both ordered the *bacalhau à brás* and `vinho verde`.')).toBe(
      'You both ordered the bacalhau à brás and vinho verde.',
    );
    expect(plainExcerpt('# Trip plan\n\n1. Land before noon\n- [x] Passport\n> Next time, the octopus.')).toBe(
      'Trip plan Land before noon Passport Next time, the octopus.',
    );
    expect(plainExcerpt('See [the tavern](https://example.org/t) and ![a photo](/api/attachments/att_1).')).toBe(
      'See the tavern and a photo.',
    );
    expect(plainExcerpt('```ts\nconst nights = 3;\n```')).toBe('const nights = 3;');
  });

  it('leaves ordinary punctuation alone', () => {
    expect(plainExcerpt('Use snake_case_names, 2 * 3 * 4 and a_b.')).toBe('Use snake_case_names, 2 * 3 * 4 and a_b.');
    expect(plainExcerpt('Flights are $412 - not bad.')).toBe('Flights are $412 - not bad.');
  });
});

describe('quoteText', () => {
  it('strips markers from replies only: what the person typed is quoted as typed', () => {
    expect(quoteText({ role: 'assistant', content: 'Moved to **the 12th**.' })).toBe('Moved to the 12th.');
    expect(quoteText({ role: 'user', content: 'Is it **really** the 12th?' })).toBe('Is it **really** the 12th?');
  });
});
