import { describe, expect, it } from 'vitest';
import { budgetPeriods } from './periods';

const at = (iso: string) => budgetPeriods(Date.parse(iso));
const iso = (ms: number) => new Date(ms).toISOString();

describe('budgetPeriods (IST)', () => {
  it('a UTC evening is already the next IST day', () => {
    // 2026-12-22 18:30 UTC = 2026-12-23 00:00 IST
    const before = at('2026-12-22T18:29:59.999Z');
    const after = at('2026-12-22T18:30:00.000Z');
    expect(before.daily.id).toBe('2026-12-22');
    expect(after.daily.id).toBe('2026-12-23');
    expect(iso(before.daily.endsAtMs)).toBe('2026-12-22T18:30:00.000Z');
    expect(iso(after.daily.endsAtMs)).toBe('2026-12-23T18:30:00.000Z');
    expect(iso(before.daily.startsAtMs)).toBe('2026-12-21T18:30:00.000Z');
    expect(iso(after.daily.startsAtMs)).toBe('2026-12-22T18:30:00.000Z');
  });

  it('the month and the year roll over at 00:00 IST on the 1st', () => {
    const lastMoment = at('2026-12-31T18:29:59.999Z'); // 23:59:59.999 IST, 31 Dec
    const firstMoment = at('2026-12-31T18:30:00.000Z'); // 00:00 IST, 1 Jan 2027
    expect([lastMoment.daily.id, lastMoment.monthly.id]).toEqual(['2026-12-31', '2026-12']);
    expect([firstMoment.daily.id, firstMoment.monthly.id]).toEqual(['2027-01-01', '2027-01']);
    expect(iso(lastMoment.monthly.endsAtMs)).toBe('2026-12-31T18:30:00.000Z');
    expect(iso(firstMoment.monthly.endsAtMs)).toBe('2027-01-31T18:30:00.000Z');
    expect(iso(lastMoment.monthly.startsAtMs)).toBe('2026-11-30T18:30:00.000Z'); // 1 Dec, 00:00 IST
    expect(iso(firstMoment.monthly.startsAtMs)).toBe('2026-12-31T18:30:00.000Z'); // 1 Jan, 00:00 IST
  });

  it('handles February and leap years', () => {
    expect(iso(at('2027-02-10T00:00:00Z').monthly.endsAtMs)).toBe('2027-02-28T18:30:00.000Z');
    expect(iso(at('2028-02-10T00:00:00Z').monthly.endsAtMs)).toBe('2028-02-29T18:30:00.000Z');
    expect(at('2028-02-29T10:00:00Z').daily.id).toBe('2028-02-29');
  });

  it('a period always contains the moment it was computed for', () => {
    for (
      let ms = Date.parse('2026-12-30T00:00:00Z');
      ms < Date.parse('2027-01-03T00:00:00Z');
      ms += 37 * 60_000
    ) {
      const p = budgetPeriods(ms);
      expect(p.daily.startsAtMs).toBeLessThanOrEqual(ms);
      expect(p.monthly.startsAtMs).toBeLessThanOrEqual(p.daily.startsAtMs);
      expect(p.daily.endsAtMs - p.daily.startsAtMs).toBe(86_400_000); // IST has no DST
      expect(p.daily.endsAtMs).toBeGreaterThan(ms);
      expect(p.daily.endsAtMs - ms).toBeLessThanOrEqual(86_400_000);
      expect(p.monthly.endsAtMs).toBeGreaterThanOrEqual(p.daily.endsAtMs);
    }
  });
});
