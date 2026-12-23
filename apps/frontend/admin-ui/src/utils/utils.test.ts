import { describe, expect, it } from 'vitest';
import { diffFields, diffLines } from './diff';
import { formatCount, formatInr, formatMs, formatPercent, initials, shortId } from './format';

describe('formatInr', () => {
  it('uses Indian grouping and keeps tiny amounts visible', () => {
    expect(formatInr('125000.5')).toBe('₹1,25,000.50');
    expect(formatInr('0')).toBe('₹0');
    expect(formatInr('0.000123456')).toBe('₹0.00012');
    expect(formatInr('0.0050')).toBe('₹0.005');
    expect(formatInr('0.42')).toBe('₹0.42');
    expect(formatInr(null)).toBe('—');
    expect(formatInr('not money')).toBe('—');
  });
});

describe('number formats', () => {
  it('counts, durations, percentages', () => {
    expect(formatCount(9_999)).toBe('9,999');
    expect(formatCount(12_400)).toBe('12.4K');
    expect(formatMs(812.4)).toBe('812 ms');
    expect(formatMs(1_940)).toBe('1.94 s');
    expect(formatMs(125_000)).toBe('2 m 05 s');
    expect(formatMs(null)).toBe('—');
    expect(formatPercent(0.0123)).toBe('1.2%');
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(0.0004)).toBe('<0.1%');
    expect(formatPercent(null)).toBe('—');
  });

  it('ids and initials', () => {
    expect(shortId('req_01JFABCDEFGHJKMNPQ')).toBe('req_01JF…MNPQ');
    expect(shortId('short')).toBe('short');
    expect(initials('Ananya Rao')).toBe('AR');
    expect(initials('neha')).toBe('N');
  });
});

describe('diffLines', () => {
  it('keeps common lines and marks the rest', () => {
    const d = diffLines('a\nb\nc', 'a\nx\nc\nd');
    expect(d.map((l) => `${l.kind}:${l.text}`)).toEqual([
      'same:a',
      'removed:b',
      'added:x',
      'same:c',
      'added:d',
    ]);
    expect(d[3]).toEqual({ kind: 'same', text: 'c', a: 3, b: 3 });
  });

  it('identical texts are all the same; past the size limit it degrades, never hangs', () => {
    expect(diffLines('x\ny', 'x\ny').every((l) => l.kind === 'same')).toBe(true);
    const big = diffLines('a\nb', 'a\nc', 1);
    expect(big.map((l) => l.kind)).toEqual(['removed', 'removed', 'added', 'added']);
  });
});

describe('diffFields', () => {
  it('lists changed paths only', () => {
    expect(
      diffFields(
        { rpm: 30, name: 'k', meta: { a: 1, b: 2 } },
        { rpm: 120, name: 'k', meta: { a: 1 } },
      ),
    ).toEqual([
      { path: 'meta.b', before: 2, after: undefined },
      { path: 'rpm', before: 30, after: 120 },
    ]);
    expect(diffFields(null, { a: 1 })).toEqual([
      { path: '(value)', before: null, after: { a: 1 } },
    ]);
    expect(diffFields([1, 2], [1, 2])).toEqual([]);
  });
});
