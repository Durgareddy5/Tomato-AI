import { describe, expect, it } from 'vitest';
import { divide, formatDecimal, parseDecimal, rescale } from './decimal';

describe('parseDecimal / formatDecimal', () => {
  it('round-trips exactly', () => {
    expect(parseDecimal('92.3532', 4)).toBe(923532n);
    expect(parseDecimal('0.025', 6)).toBe(25000n);
    expect(parseDecimal('7', 6)).toBe(7000000n);
    expect(parseDecimal('-1.5', 2)).toBe(-150n);
    expect(formatDecimal(923532n, 4)).toBe('92.3532');
    expect(formatDecimal(17n, 12)).toBe('0.000000000017');
    expect(formatDecimal(-150n, 2)).toBe('-1.50');
    expect(formatDecimal(5n, 0)).toBe('5');
  });

  it('never rounds on the way in', () => {
    expect(() => parseDecimal('0.1234567', 6)).toThrow(/more than 6 decimal places/);
  });

  it('rejects things that are not plain decimals', () => {
    for (const bad of ['', 'abc', '1e3', '1.', '.5', '1,5', 'NaN', '0x10']) {
      expect(() => parseDecimal(bad, 4), bad).toThrow();
    }
  });

  it('0.1 + 0.2 is exactly 0.3 (unlike floating point)', () => {
    expect(formatDecimal(parseDecimal('0.1', 1) + parseDecimal('0.2', 1), 1)).toBe('0.3');
  });
});

describe('divide', () => {
  it.each([
    // n, d, up, down, half_up
    [7n, 2n, 4n, 3n, 4n],
    [5n, 3n, 2n, 1n, 2n],
    [4n, 3n, 2n, 1n, 1n],
    [6n, 3n, 2n, 2n, 2n],
    [-7n, 2n, -3n, -4n, -4n],
    [-5n, 3n, -1n, -2n, -2n],
    [-4n, 3n, -1n, -2n, -1n],
    [0n, 5n, 0n, 0n, 0n],
  ])('%s / %s', (n, d, up, down, half) => {
    expect(divide(n, d, 'up')).toBe(up);
    expect(divide(n, d, 'down')).toBe(down);
    expect(divide(n, d, 'half_up')).toBe(half);
  });

  it('rejects a non-positive denominator', () => {
    expect(() => divide(1n, 0n, 'up')).toThrow();
  });
});

describe('rescale', () => {
  it('widens exactly and narrows with the chosen rounding', () => {
    expect(rescale(15n, 1, 3, 'down')).toBe(1500n);
    expect(rescale(1_000_000_1n, 16, 9, 'up')).toBe(2n); // tiny remainder still rounds up
    expect(rescale(1_000_000_1n, 16, 9, 'half_up')).toBe(1n);
  });
});
