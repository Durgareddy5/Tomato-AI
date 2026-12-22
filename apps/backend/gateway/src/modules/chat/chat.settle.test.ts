import { budgetPeriods, costOf, encodeUsageEvent, parseUsageEvent, toMicroInr } from '@tomato/core';
import type { Usage } from '@tomato/providers';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BillingOutcome } from '../../billing/billing-session';
import type { TeamBudgets } from '../../billing/budget-limits';
import { TEST_USD_INR_RATE, testPriceId } from '../../test-support/catalog-prices';
import { startTestGateway } from '../../test-support/test-gateway';

/**
 * Phase 4b over real HTTP: every request is settled exactly once, from the
 * provider's usage (or an estimate when there is none), and a team's spend
 * never passes its budget (§7.2, §7.3). mock-fast is priced like
 * gpt-oss-20b ($0.17 / $0.36 per 1M), mock-quality like qwen.
 */
const MOCK_FAST = {
  inputPer1M: '0.17',
  cachedInputPer1M: null,
  outputPer1M: '0.36',
  usdInrRate: TEST_USD_INR_RATE,
};
let gw: Awaited<ReturnType<typeof startTestGateway>>;

beforeAll(async () => {
  gw = await startTestGateway({
    priceOverrides: {
      'mock-fast': { inputPer1M: '0.17', outputPer1M: '0.36' },
      'mock-quality': { inputPer1M: '0.80', outputPer1M: '4.00' },
    },
  });
});
afterAll(async () => gw.close());
beforeEach(() => {
  gw.mock.configure({ scenario: 'ok', modelScenarios: null, tokenDelayMs: 1, tokens: 12 });
  gw.resetResilience();
});

const monthly = (rupees: number): TeamBudgets => ({
  daily: null,
  monthly: { limitMicroInr: BigInt(Math.round(rupees * 1e6)), limitTokens: null, warnPct: 80 },
});
const newTeam = (budgets?: TeamBudgets) => {
  const teamId = randomUUID();
  return { teamId, key: gw.keys.add({ teamId, rpm: 1000, ...(budgets && { budgets }) }) };
};

async function chat(key: string, body: Record<string, unknown> = {}) {
  const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'Say hello in five words.' }],
      ...body,
    }),
  });
  const text = await res.text();
  const requestId = res.headers.get('x-tomato-request-id')!;
  return { res, text, requestId };
}
/** The request's log line: written after settle, so it carries the charge. */
const billingOf = async (requestId: string) =>
  (await gw.finalLog(requestId)).billing as BillingOutcome | undefined;

/** The team's counters, read the way the gateway reads them. */
async function countersOf(teamId: string) {
  const r = await gw.budgetStore.admit({
    keyId: `inspect-${randomUUID()}`,
    rpm: 1_000_000,
    teamId,
    requestId: randomUUID(),
    periods: budgetPeriods(Date.now()),
  });
  if (!r.allowed) throw new Error('inspection was rate limited');
  return r.usage;
}
const expectedMicroInr = (usage: Usage) =>
  toMicroInr(
    costOf(MOCK_FAST, {
      promptTokens: usage.prompt_tokens,
      cachedPromptTokens: 0,
      completionTokens: usage.completion_tokens,
    }).inrUnits,
  );

describe('the charge is the provider’s usage, exactly', () => {
  it('non-streaming: tokens, exact ₹/USD and the counters match the usage in the response', async () => {
    const { teamId, key } = newTeam(monthly(1));
    const { text, requestId } = await chat(key);
    const usage = (JSON.parse(text) as { usage: Usage }).usage;
    const exact = costOf(MOCK_FAST, {
      promptTokens: usage.prompt_tokens,
      cachedPromptTokens: 0,
      completionTokens: usage.completion_tokens,
    });
    expect(await billingOf(requestId)).toEqual({
      status: 'settled',
      pricingId: testPriceId('mock', 'mock-fast', 0),
      promptTokens: usage.prompt_tokens,
      cachedPromptTokens: 0,
      completionTokens: usage.completion_tokens,
      reasoningTokens: 0, // the mock reports none
      costUsd: exact.usd,
      costInr: exact.inr,
      estimated: false,
    });
    expect(await countersOf(teamId)).toMatchObject({
      held: { microInr: 0n, tokens: 0 }, // the reservation was released
      monthly: {
        spentMicroInr: expectedMicroInr(usage),
        spentTokens: usage.prompt_tokens + usage.completion_tokens,
      },
    });
  });

  it('streaming: charged from the final usage chunk', async () => {
    const { teamId, key } = newTeam(monthly(1));
    const { text, requestId } = await chat(key, {
      stream: true,
      stream_options: { include_usage: true },
    });
    const usageLine = text
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)) as { usage?: Usage })
      .find((c) => c.usage)!;
    const usage = usageLine.usage!;
    expect(await billingOf(requestId)).toMatchObject({
      status: 'settled',
      estimated: false,
      completionTokens: usage.completion_tokens,
    });
    expect((await countersOf(teamId)).monthly.spentMicroInr).toBe(expectedMicroInr(usage));
  });

  it('the usage stream gets exactly one reserve and one settle event, valid for the ledger writer', async () => {
    const { teamId, key } = newTeam(monthly(1));
    const before = Date.now();
    const { text, requestId } = await chat(key);
    await billingOf(requestId);
    const usage = (JSON.parse(text) as { usage: Usage }).usage;
    const events = gw.budgetStore.events.filter((e) => e.teamId === teamId);
    // Each one survives the JSON round trip and the schema the trace-worker uses.
    for (const e of events) expect(parseUsageEvent(encodeUsageEvent(e))).toEqual(e);
    expect(events.map((e) => [e.type, e.requestId])).toEqual([
      ['reserve', requestId],
      ['settle', requestId],
    ]);
    const settle = events[1]!;
    if (settle.type !== 'settle') throw new Error('expected a settle event');
    const exact = costOf(MOCK_FAST, {
      promptTokens: usage.prompt_tokens,
      cachedPromptTokens: 0,
      completionTokens: usage.completion_tokens,
    });
    expect(settle).toMatchObject({
      reserved: true,
      microInr: expectedMicroInr(usage).toString(),
      tokens: usage.prompt_tokens + usage.completion_tokens,
      charge: {
        provider: 'mock',
        model: 'mock-fast',
        pricingId: testPriceId('mock', 'mock-fast', 0),
        usdInrRate: TEST_USD_INR_RATE,
        promptTokens: usage.prompt_tokens,
        cachedTokens: 0,
        completionTokens: usage.completion_tokens,
        reasoningTokens: 0,
        costUsd: exact.usd,
        costInr: exact.inr,
        estimated: false,
      },
    });
    // created_at of the ledger row = admission time, before the settle.
    expect(settle.requestAtMs).toBeGreaterThanOrEqual(before);
    expect(settle.requestAtMs).toBeLessThanOrEqual(settle.atMs);
  });

  it('a team without a budget is charged too (nothing reserved, spend still counted)', async () => {
    const { teamId, key } = newTeam();
    const { requestId } = await chat(key);
    expect((await billingOf(requestId))?.status).toBe('settled');
    const events = gw.budgetStore.events.filter((e) => e.teamId === teamId);
    expect(events.map((e) => e.type)).toEqual(['settle']);
    expect(events[0]).toMatchObject({ reserved: false });
    expect((await countersOf(teamId)).monthly.spentTokens).toBeGreaterThan(0);
  });
});

describe('nothing served: the reservation is given back', () => {
  it('all providers fail -> 502, reservation released, nothing charged', async () => {
    gw.mock.configure({ scenario: 'error_503' });
    const { teamId, key } = newTeam(monthly(1));
    const { res, requestId } = await chat(key);
    expect(res.status).toBe(502);
    expect(await billingOf(requestId)).toEqual({ status: 'released' });
    expect(await countersOf(teamId)).toMatchObject({
      held: { microInr: 0n, tokens: 0 },
      monthly: { spentMicroInr: 0n, spentTokens: 0 },
    });
  });

  it('refused before any reservation (budget used up) -> nothing to settle', async () => {
    const { key } = newTeam(monthly(0));
    const { res, requestId } = await chat(key);
    expect(res.status).toBe(429);
    expect(await billingOf(requestId)).toEqual({ status: 'nothing' });
  });
});

describe('client disconnects mid-stream', () => {
  it('charges an o200k estimate of what was streamed, flagged estimated, and releases the rest', async () => {
    gw.mock.configure({ tokenDelayMs: 40, tokens: 50 });
    const { teamId, key } = newTeam(monthly(1));
    const abort = new AbortController();
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'auto',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: abort.signal,
    });
    const requestId = res.headers.get('x-tomato-request-id')!;
    const reader = res.body!.getReader();
    let seen = '';
    while (!seen.includes('token2')) seen += new TextDecoder().decode((await reader.read()).value);
    abort.abort();

    const billing = await billingOf(requestId);
    expect(billing).toMatchObject({ status: 'settled', estimated: true });
    expect(billing!.completionTokens).toBeGreaterThan(0);
    expect(billing!.completionTokens).toBeLessThan(50); // only what was streamed
    const counters = await countersOf(teamId);
    expect(counters.held).toEqual({ microInr: 0n, tokens: 0 });
    expect(counters.monthly.spentMicroInr).toBeGreaterThan(0n);
  });
});

describe('a team can never spend more than its budget', () => {
  it('repeated requests are served until the budget cannot cover one more, then 429; spend <= budget', async () => {
    const budget = monthly(0.02);
    const { teamId, key } = newTeam(budget);
    const statuses: number[] = [];
    for (let i = 0; i < 100 && statuses.at(-1) !== 429; i++) {
      const { res, requestId } = await chat(key);
      statuses.push(res.status);
      await gw.finalLog(requestId); // settled before the next one
    }
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.slice(0, -1).every((s) => s === 200)).toBe(true);
    expect(statuses.length).toBeGreaterThan(2);
    const counters = await countersOf(teamId);
    expect(counters.monthly.spentMicroInr).toBeLessThanOrEqual(budget.monthly!.limitMicroInr!);
    expect(counters.held).toEqual({ microInr: 0n, tokens: 0 });
    expect((await chat(key)).res.status).toBe(429); // and it stays refused
  });

  it('20 parallel requests on a small budget: spend <= budget, every reservation released', async () => {
    const budget = monthly(0.05);
    const { teamId, key } = newTeam(budget);
    const results = await Promise.all(Array.from({ length: 20 }, () => chat(key)));
    const logs = await Promise.all(results.map((r) => billingOf(r.requestId)));
    expect(results.some((r) => r.res.status === 200)).toBe(true);
    expect(results.every((r) => r.res.status === 200 || r.res.status === 429)).toBe(true);

    const counters = await countersOf(teamId);
    expect(counters.held).toEqual({ microInr: 0n, tokens: 0 });
    expect(counters.monthly.spentMicroInr).toBeLessThanOrEqual(budget.monthly!.limitMicroInr!);
    // The counters are exactly the sum of the charges in the request logs.
    const settled = logs.filter((b) => b?.status === 'settled');
    expect(settled.length).toBe(results.filter((r) => r.res.status === 200).length);
    const sum = settled.reduce(
      (acc, b) =>
        acc +
        expectedMicroInr({
          prompt_tokens: b!.promptTokens!,
          completion_tokens: b!.completionTokens!,
          total_tokens: b!.promptTokens! + b!.completionTokens!,
        }),
      0n,
    );
    expect(counters.monthly.spentMicroInr).toBe(sum);
  });
});

describe('truncation by the output cap is reported as such', () => {
  const header = async (body: Record<string, unknown>) => {
    const { res, text } = await chat(newTeam().key, body);
    const json = JSON.parse(text) as { choices: Array<{ finish_reason: string }> };
    return [json.choices[0]?.finish_reason, res.headers.get('x-tomato-truncated')];
  };

  it('plain text', async () => {
    expect(await header({ max_tokens: 5 })).toEqual(['length', 'text']);
  });

  it('a tool call whose arguments were cut mid-JSON', async () => {
    const tools = [
      { type: 'function', function: { name: 'get_order', parameters: { type: 'object' } } },
    ];
    expect(await header({ max_tokens: 3, tools })).toEqual(['length', 'tool_call_arguments']);
  });

  it('a JSON answer', async () => {
    expect(await header({ max_tokens: 5, response_format: { type: 'json_object' } })).toEqual([
      'length',
      'json_output',
    ]);
  });

  it('nothing when the answer was complete', async () => {
    expect(await header({})).toEqual(['stop', null]);
  });

  it('streams: recorded on the trace (the headers left before the end)', async () => {
    const { requestId } = await chat(newTeam().key, { stream: true, max_tokens: 5 });
    expect((await gw.finalLog(requestId)).truncated).toBe('text');
  });
});
