import { describe, expect, it } from 'vitest';
import type { CellSums } from './evals.repository';
import { compare } from './evals.service';

const run = {
  promptVersionIds: ['id-v1', 'id-v2'],
  promptVersions: [1, 2],
  models: ['m-a', 'm-b'],
  caseCount: 25,
};

const sums = (
  promptVersionId: string,
  model: string,
  s: Partial<CellSums> & { n: number; correct: number },
): CellSums => ({
  promptVersionId,
  model,
  errors: 0,
  jsonChecked: s.n,
  jsonValid: s.n,
  latencies: [100, 200, 300, 400],
  promptTokens: 1000,
  completionTokens: 100,
  billable: s.n,
  ...s,
});

describe('compare (the eval comparison table)', () => {
  it('one cell per version x model, in the order asked for, with a 95% interval', () => {
    const cells = compare(
      run,
      [
        sums('id-v1', 'm-a', { n: 25, correct: 20 }),
        sums('id-v1', 'm-b', { n: 25, correct: 15 }),
        sums('id-v2', 'm-a', { n: 25, correct: 25 }),
        sums('id-v2', 'm-b', { n: 25, correct: 10 }),
      ],
      [],
    );
    expect(cells.map((c) => [c.version, c.model])).toEqual([
      [1, 'm-a'],
      [1, 'm-b'],
      [2, 'm-a'],
      [2, 'm-b'],
    ]);
    const [v1a, v1b, v2a, v2b] = cells;
    expect(v2a).toMatchObject({
      accuracy: 1,
      ci95: { low: 0.8668, high: 1 },
      isBest: true,
      withinNoise: true,
    });
    // 20/25 overlaps 25/25: the data cannot tell them apart.
    expect(v1a).toMatchObject({
      accuracy: 0.8,
      ci95: { low: 0.6087, high: 0.9114 },
      withinNoise: true,
    });
    // 15/25 and 10/25 sit clearly below.
    expect(v1b!.withinNoise).toBe(false);
    expect(v2b!.withinNoise).toBe(false);
    expect(cells.filter((c) => c.isBest)).toHaveLength(1);
  });

  it('errors count as wrong, and are reported apart', () => {
    const [cell] = compare(
      { ...run, promptVersionIds: ['id-v1'], promptVersions: [1], models: ['m-a'] },
      [sums('id-v1', 'm-a', { n: 20, correct: 15, errors: 5, jsonChecked: 15, jsonValid: 12 })],
      [],
    );
    expect(cell).toMatchObject({ n: 20, correct: 15, accuracy: 0.75, errors: 5, errorRate: 0.25 });
    expect(cell!.validJsonRate).toBe(0.8); // of the answers a JSON scorer looked at
  });

  it('a tie on accuracy goes to fewer errors, then to the cheaper cell', () => {
    const cells = compare(
      run,
      [
        sums('id-v1', 'm-a', { n: 10, correct: 8, errors: 1 }),
        sums('id-v1', 'm-b', { n: 10, correct: 8 }),
        sums('id-v2', 'm-a', { n: 10, correct: 8 }),
      ],
      [
        { promptVersionId: 'id-v1', model: 'm-b', costInr: '0.0300', charged: 10 },
        { promptVersionId: 'id-v2', model: 'm-a', costInr: '0.0100', charged: 10 },
      ],
    );
    expect(cells.find((c) => c.isBest)).toMatchObject({ version: 2, model: 'm-a' });
  });

  it('latency, tokens and ₹ per cell; cost is complete only once the ledger has every answer', () => {
    const [cell] = compare(
      { ...run, promptVersionIds: ['id-v1'], promptVersions: [1], models: ['m-a'] },
      [sums('id-v1', 'm-a', { n: 4, correct: 4, latencies: [100, 200, 300, 900] })],
      [{ promptVersionId: 'id-v1', model: 'm-a', costInr: '0.0123456700000000', charged: 3 }],
    );
    expect(cell).toMatchObject({
      latencyMsAvg: 375,
      latencyMsP95: 900,
      promptTokens: 1000,
      completionTokens: 100,
      costInr: '0.0123456700000000',
      costPerCaseInr: '0.003086',
      costComplete: false, // 3 of 4 answers charged so far
    });
  });

  it('a cell with no results yet: planned, n = 0, no accuracy, never "best"', () => {
    const cells = compare(run, [sums('id-v1', 'm-a', { n: 3, correct: 1 })], []);
    const empty = cells.find((c) => c.version === 2 && c.model === 'm-b')!;
    expect(empty).toMatchObject({
      planned: 25,
      n: 0,
      accuracy: null,
      ci95: null,
      errorRate: null,
      latencyMsAvg: null,
      latencyMsP95: null,
      costInr: '0',
      costPerCaseInr: null,
      costComplete: true,
      isBest: false,
      withinNoise: false,
    });
    expect(cells.find((c) => c.isBest)).toMatchObject({ version: 1, model: 'm-a' });
  });
});
