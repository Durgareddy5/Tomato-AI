import { describe, expect, it } from 'vitest';
import { MODEL_CATALOG, QUALITY_SCORE, priceAt } from './catalog';

const byId = (id: string) => {
  const spec = MODEL_CATALOG.find((m) => m.id === id);
  if (!spec) throw new Error(`missing ${id}`);
  return spec;
};

describe('catalog prices (official list prices, checked 2026-12-22)', () => {
  const today = new Date('2026-12-22T12:00:00Z');

  // The exact table the user approved. A typo in catalog.ts fails here.
  it.each([
    ['openai/gpt-oss-20b', '0.17', '0.36', null],
    ['openai/gpt-oss-120b', '0.33', '0.71', null],
    ['qwen/qwen3.8-27b', '0.80', '4.00', null],
    ['gemini-3.1-flash-lite', '0.25', '1.50', '0.025'],
    ['gemini-3.5-flash-lite', '0.30', '2.50', '0.03'],
    ['gemini-3.6-flash', '0.75', '3.75', '0.075'],
  ])('%s: input %s, output %s, cached %s', (id, input, output, cached) => {
    const p = priceAt(byId(id).pricing, today);
    expect([p.inputPer1M, p.outputPer1M, p.cachedInputPer1M]).toEqual([input, output, cached]);
  });

  it('gemini-3.6-flash switches to the new price on 2027-01-01 (UTC)', () => {
    const pricing = byId('gemini-3.6-flash').pricing;
    expect(priceAt(pricing, new Date('2026-12-31T23:59:59Z')).inputPer1M).toBe('0.75');
    expect(priceAt(pricing, new Date('2027-01-01T00:00:00Z'))).toMatchObject({
      inputPer1M: '1.50',
      outputPer1M: '7.50',
      cachedInputPer1M: '0.15',
    });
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
