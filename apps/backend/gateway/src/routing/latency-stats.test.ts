import { describe, expect, it } from 'vitest';
import { median } from './latency-stats';

describe('median', () => {
  it.each([
    [[], undefined],
    [[5], 5],
    [[3, 1, 2], 2],
    [[4, 1, 3, 2], 2.5],
  ])('%j -> %s', (values, expected) => {
    expect(median(values)).toBe(expected);
  });
});
