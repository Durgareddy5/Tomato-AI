import { costOf, toNanoInr, type PriceInput } from '@tomato/core';
import { MODEL_CATALOG, priceAt, type ChatRequest, type ModelSpec } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { planAffordable, type AffordabilityInput, type BudgetHeadroom } from './affordability';
import { inputTokenUpperBound } from './input-bound';
import { OutputCaps } from './output-caps';

const spec = (id: string): ModelSpec => MODEL_CATALOG.find((m) => m.id === id)!;
const gptOss20b = spec('openai/gpt-oss-20b'); // $0.17 in / $0.36 out
const qwen = spec('qwen/qwen3.8-27b'); // $0.80 in / $4.00 out, max output 16,384
const mockFast = spec('mock-fast'); // free

const priceOf = (s: ModelSpec): PriceInput => ({
  ...priceAt(s.pricing, new Date('2026-12-22T00:00:00Z')),
  usdInrRate: '92.3532',
});
const caps = new OutputCaps({ defaultCap: 4096, byModel: {} }, MODEL_CATALOG);
const request: ChatRequest = {
  model: 'auto',
  messages: [{ role: 'user', content: 'Say hello in five words.' }],
};
const inputTokens = inputTokenUpperBound(request); // 54 bytes + 8 + 256 = 318

const RUPEE = 1_000_000_000n; // nano-INR
const plan = (headroom: BudgetHeadroom, over: Partial<AffordabilityInput> = {}) =>
  planAffordable({
    candidates: [gptOss20b, qwen],
    request,
    inputTokens,
    headroom,
    caps,
    priceOf,
    ...over,
  });
const reservationOf = (s: ModelSpec, maxTokens: number) =>
  toNanoInr(
    costOf(priceOf(s), {
      promptTokens: inputTokens,
      cachedPromptTokens: 0,
      completionTokens: maxTokens,
    }).inrUnits,
  );
const summary = (p: ReturnType<typeof plan>) => ({
  attempts: p.attempts.map((a) => [a.spec.id, a.capSource]),
  unaffordable: p.unaffordable.map((s) => s.id),
});

describe('planAffordable', () => {
  it('needs no budget arithmetic surprises: the input bound for the sample request is 318', () => {
    expect(inputTokens).toBe(318);
  });

  it('₹1: gpt-oss-20b fits at the full 4,096 cap; qwen (₹1.51 at full cap) is tried after it, lowered', () => {
    // gpt-oss-20b: 318 x 0.17 + 4096 x 0.36 = 1528.62 µUSD -> ₹0.1412
    // qwen:        318 x 0.80 + 4096 x 4.00 = 16638.4 µUSD -> ₹1.5366
    const p = plan({ nanoInr: RUPEE, tokens: null });
    expect(summary(p)).toEqual({
      attempts: [
        ['openai/gpt-oss-20b', 'default'],
        ['qwen/qwen3.8-27b', 'lowered'],
      ],
      unaffordable: [],
    });
    expect(p.attempts[0]).toMatchObject({ maxTokens: 4096, reserveTokens: 318 + 4096 });
    expect(p.attempts[0]!.reserveNanoInr).toBe(reservationOf(gptOss20b, 4096));
  });

  it('₹0.10: gpt-oss-20b runs with a lowered cap; qwen cannot reach 256 tokens and is skipped', () => {
    const p = plan({ nanoInr: RUPEE / 10n, tokens: null });
    expect(summary(p)).toEqual({
      attempts: [['openai/gpt-oss-20b', 'lowered']],
      unaffordable: ['qwen/qwen3.8-27b'],
    });
  });

  it('a lowered cap is the largest that fits: one more token would not', () => {
    for (const nanoInr of [RUPEE / 10n, RUPEE / 7n, 123_456_789n]) {
      const p = plan({ nanoInr, tokens: null });
      for (const a of p.attempts.filter((x) => x.capSource === 'lowered')) {
        expect(a.reserveNanoInr).toBe(reservationOf(a.spec, a.maxTokens));
        expect(a.reserveNanoInr).toBeLessThanOrEqual(nanoInr);
        expect(reservationOf(a.spec, a.maxTokens + 1)).toBeGreaterThan(nanoInr);
      }
    }
  });

  it('full-cap fits go first even when a lowered candidate is earlier in the route', () => {
    const p = plan({ nanoInr: RUPEE, tokens: null }, { candidates: [qwen, gptOss20b] });
    expect(summary(p).attempts).toEqual([
      ['openai/gpt-oss-20b', 'default'],
      ['qwen/qwen3.8-27b', 'lowered'],
    ]);
  });

  it("never changes the client's max_tokens: a candidate it does not fit is skipped", () => {
    const p = plan(
      { nanoInr: RUPEE / 10n, tokens: null },
      { request: { ...request, max_tokens: 4096 } },
    );
    expect(summary(p)).toEqual({
      attempts: [],
      unaffordable: ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    });
    const small = plan(
      { nanoInr: RUPEE / 10n, tokens: null },
      { request: { ...request, max_completion_tokens: 100 } },
    );
    expect(small.attempts.map((a) => [a.spec.id, a.capSource, a.maxTokens])).toEqual([
      ['openai/gpt-oss-20b', 'client', 100],
      ['qwen/qwen3.8-27b', 'client', 100],
    ]);
  });

  it('applies the token budget too: input bound + cap must fit', () => {
    const p = plan({ nanoInr: null, tokens: 318 + 1000 });
    expect(p.attempts.map((a) => [a.spec.id, a.capSource, a.maxTokens, a.reserveTokens])).toEqual([
      ['openai/gpt-oss-20b', 'lowered', 1000, 1318],
      ['qwen/qwen3.8-27b', 'lowered', 1000, 1318],
    ]);
    expect(plan({ nanoInr: null, tokens: 318 + 255 }).attempts).toEqual([]);
  });

  it('with no limits every candidate gets the default cap, per-model override and model maximum applied', () => {
    const tuned = new OutputCaps(
      { defaultCap: 4096, byModel: { 'qwen/qwen3.8-27b': 50_000 } },
      MODEL_CATALOG,
    );
    const p = plan({ nanoInr: null, tokens: null }, { caps: tuned });
    expect(p.attempts.map((a) => [a.spec.id, a.capSource, a.maxTokens])).toEqual([
      ['openai/gpt-oss-20b', 'default', 4096],
      ['qwen/qwen3.8-27b', 'default', 16_384],
    ]);
  });

  it('a used-up or overspent budget serves nothing, not even a free model', () => {
    for (const headroom of [
      { nanoInr: 0n, tokens: null },
      { nanoInr: -5n, tokens: null },
      { nanoInr: null, tokens: 0 },
    ]) {
      const p = plan(headroom, { candidates: [gptOss20b, mockFast] });
      expect(summary(p)).toEqual({
        attempts: [],
        unaffordable: ['openai/gpt-oss-20b', 'mock-fast'],
      });
    }
  });

  it('while budget remains, a free model fits where a priced one does not', () => {
    const p = plan({ nanoInr: 1n, tokens: null }, { candidates: [gptOss20b, mockFast] });
    expect(summary(p)).toEqual({
      attempts: [['mock-fast', 'default']],
      unaffordable: ['openai/gpt-oss-20b'],
    });
  });
});

describe('OutputCaps', () => {
  it('refuses an override for a model that is not in the catalog (a typo)', () => {
    expect(
      () => new OutputCaps({ defaultCap: 4096, byModel: { 'gpt-oss-20b': 1 } }, MODEL_CATALOG),
    ).toThrow(/unknown model "gpt-oss-20b"/);
  });
});
