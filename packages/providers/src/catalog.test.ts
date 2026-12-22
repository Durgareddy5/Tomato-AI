import { describe, expect, it } from 'vitest';
import { MODEL_CATALOG, QUALITY_SCORE } from './catalog';

const byId = (id: string) => {
  const spec = MODEL_CATALOG.find((m) => m.id === id);
  if (!spec) throw new Error(`missing ${id}`);
  return spec;
};

describe('catalog prices (official list prices, checked 2026-12-22)', () => {
  // The exact table the user approved. A typo in catalog.ts fails here.
  it.each([
    ['openai/gpt-oss-20b', '0.17', '0.36', null],
    ['openai/gpt-oss-120b', '0.33', '0.71', null],
    ['qwen/qwen3.8-27b', '0.80', '4.00', null],
    ['gemini-3.1-flash-lite', '0.25', '1.50', '0.025'],
    ['gemini-3.5-flash-lite', '0.30', '2.50', '0.03'],
    ['gemini-3.6-flash', '0.75', '3.75', '0.075'],
  ])('%s: input %s, output %s, cached %s', (id, input, output, cached) => {
    const p = byId(id).pricing.prices[0]!;
    expect(p.effectiveFrom).toBeNull(); // in force when we checked
    expect([p.inputPer1M, p.outputPer1M, p.cachedInputPer1M]).toEqual([input, output, cached]);
  });

  // The switch itself (at 00:00 UTC) is tested where prices are served:
  // gateway billing/pricing-store.test.ts.
  it('gemini-3.6-flash has a second price from 2027-01-01', () => {
    expect(byId('gemini-3.6-flash').pricing.prices[1]).toEqual({
      effectiveFrom: '2027-01-01',
      inputPer1M: '1.50',
      cachedInputPer1M: '0.15',
      outputPer1M: '7.50',
    });
  });

  it('price entries are oldest first, and only the first may have no start date', () => {
    for (const m of MODEL_CATALOG) {
      const [first, ...later] = m.pricing.prices;
      expect(first, m.id).toBeDefined();
      const dates = later.map((p) => p.effectiveFrom);
      expect(
        dates.every((d) => d !== null),
        m.id,
      ).toBe(true);
      expect([...dates].sort(), m.id).toEqual(dates);
    }
  });

  it('every model has a source, a check date and decimal-string prices', () => {
    for (const m of MODEL_CATALOG) {
      expect(m.pricing.source.length).toBeGreaterThan(0);
      expect(m.pricing.checkedOn).toBe('2026-12-22');
      for (const p of m.pricing.prices) {
        expect(p.inputPer1M).toMatch(/^\d+(\.\d+)?$/);
        expect(p.outputPer1M).toMatch(/^\d+(\.\d+)?$/);
      }
    }
  });
});

describe('catalog metadata', () => {
  it('quality score comes from the tier only', () => {
    expect(QUALITY_SCORE).toEqual({ quality: 3, balanced: 2, fast: 1 });
  });

  it('only qwen is marked preview; every model can stream', () => {
    expect(MODEL_CATALOG.filter((m) => m.preview).map((m) => m.id)).toEqual(['qwen/qwen3.8-27b']);
    expect(MODEL_CATALOG.every((m) => m.capabilities.streaming)).toBe(true);
  });
});
