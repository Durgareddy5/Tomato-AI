import { describe, expect, it } from 'vitest';
import { costOf, outputTokenInrUnits, toNanoInr, type PriceInput } from './cost';
import { parseDecimal } from './decimal';

const RATE = '92.3532';
const gptOss20b: PriceInput = {
  inputPer1M: '0.17',
  cachedInputPer1M: null,
  outputPer1M: '0.36',
  usdInrRate: RATE,
};
const flashLite: PriceInput = {
  inputPer1M: '0.25',
  cachedInputPer1M: '0.025',
  outputPer1M: '1.50',
  usdInrRate: RATE,
};

describe('costOf (exact, worked by hand)', () => {
  it('prices the recorded gpt-oss-20b call: 81 prompt + 42 completion tokens', () => {
    // USD: (81 x 0.17 + 42 x 0.36) / 1e6 = 28.89e-6
    // INR: 28.89e-6 x 92.3532 = 0.002668083948
    expect(
      costOf(gptOss20b, { promptTokens: 81, cachedPromptTokens: 0, completionTokens: 42 }),
    ).toEqual({
      usd: '0.000028890000',
      inr: '0.0026680839480000',
      inrUnits: 26_680_839_480_000n,
    });
  });

  it('bills cached prompt tokens at the cached price when one is listed', () => {
    // USD: (600 x 0.25 + 400 x 0.025 + 100 x 1.50) / 1e6 = 310e-6
    // INR: 310e-6 x 92.3532 = 0.028629492
    const cost = costOf(flashLite, {
      promptTokens: 1000,
      cachedPromptTokens: 400,
      completionTokens: 100,
    });
    expect(cost.usd).toBe('0.000310000000');
    expect(cost.inr).toBe('0.0286294920000000');
  });

  it('bills cached tokens at the input price when no cached price is listed', () => {
    const all = costOf(gptOss20b, {
      promptTokens: 500,
      cachedPromptTokens: 0,
      completionTokens: 0,
    });
    const cached = costOf(gptOss20b, {
      promptTokens: 500,
      cachedPromptTokens: 300,
      completionTokens: 0,
    });
    expect(cached).toEqual(all);
  });

  it('is exact where floating point is not: 3 x 0.1 per 1M', () => {
    const price = { ...gptOss20b, inputPer1M: '0.1', usdInrRate: '1' };
    // 0.1 * 3 === 0.30000000000000004 in floating point.
    expect(costOf(price, { promptTokens: 3, cachedPromptTokens: 0, completionTokens: 0 }).usd).toBe(
      '0.000000300000',
    );
  });

  it('costs nothing for zero tokens and for the free mock models', () => {
    const zero = { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0 };
    expect(costOf(gptOss20b, zero).inrUnits).toBe(0n);
    const free = { inputPer1M: '0', cachedInputPer1M: null, outputPer1M: '0', usdInrRate: RATE };
    expect(costOf(free, { promptTokens: 9, cachedPromptTokens: 0, completionTokens: 9 }).inr).toBe(
      '0.0000000000000000',
    );
  });

  it('rejects impossible token counts instead of guessing', () => {
    const t = { promptTokens: 10, cachedPromptTokens: 0, completionTokens: 0 };
    expect(() => costOf(gptOss20b, { ...t, cachedPromptTokens: 11 })).toThrow(/cannot exceed/);
    expect(() => costOf(gptOss20b, { ...t, promptTokens: -1 })).toThrow(/non-negative/);
    expect(() => costOf(gptOss20b, { ...t, completionTokens: 1.5 })).toThrow(/integer/);
    expect(() => costOf({ ...gptOss20b, outputPer1M: '0.1234567' }, t)).toThrow(/decimal places/);
  });
});

describe('toNanoInr', () => {
  it('rounds up to whole nano-rupees, so the budget counter never undercounts', () => {
    // 0.002668083948 INR = 2,668,083.948 nano-INR -> 2,668,084
    expect(toNanoInr(26_680_839_480_000n)).toBe(2_668_084n);
    expect(toNanoInr(parseDecimal('1', 16))).toBe(1_000_000_000n);
    expect(toNanoInr(1n)).toBe(1n);
    expect(toNanoInr(0n)).toBe(0n);
  });
});

describe('outputTokenInrUnits', () => {
  it('equals the cost of exactly one completion token', () => {
    const one = costOf(flashLite, { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 1 });
    expect(outputTokenInrUnits(flashLite)).toBe(one.inrUnits);
  });
});
