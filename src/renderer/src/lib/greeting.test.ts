import { describe, expect, test } from 'vitest';
import { greeting } from './greeting';

describe('greeting', () => {
  test.each([
    [5, 'Good morning.'],
    [11, 'Good morning.'],
    [12, 'Good afternoon.'],
    [17, 'Good afternoon.'],
    [18, 'Good evening.'],
    [22, 'Good evening.'],
    [23, 'Still up?'],
    [0, 'Still up?'],
    [4, 'Still up?'],
  ])('at %i:00 it is %s', (hour, expected) => {
    expect(greeting(hour)).toBe(expected);
  });

  test('every hour of the day has one', () => {
    for (let hour = 0; hour < 24; hour++) expect(greeting(hour)).toMatch(/[.?]$/);
  });
});
