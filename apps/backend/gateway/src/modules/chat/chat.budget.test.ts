import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TeamBudgets } from '../../billing/budget-limits';
import { startTestGateway } from '../../test-support/test-gateway';

/**
 * Phase 4 over real HTTP: per-key RPM, budgets and output caps (§7).
 * The mock models are priced like real ones, so rupee amounts are realistic:
 * mock-fast like gpt-oss-20b ($0.17 / $0.36), mock-quality like qwen ($0.80 / $4.00).
 * Policy: cheapest, mock-fast primary, mock-quality fallback.
 */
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
  gw.mock.configure({ scenario: 'ok', modelScenarios: null });
  gw.resetResilience();
});

const monthly = (rupees: number | null, tokens: number | null = null): TeamBudgets => ({
  daily: null,
  monthly: {
    limitMicroInr: rupees === null ? null : BigInt(Math.round(rupees * 1_000_000)),
    limitTokens: tokens,
    warnPct: 80,
  },
});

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
  const json = (await res.json()) as {
    error?: { code: string; message: string };
    model?: string;
    choices?: Array<{ finish_reason: string }>;
  };
  return { res, json, header: (name: string) => res.headers.get(name) };
}
const lastSent = () => gw.mock.received.at(-1)!;
/**
 * A key of a team of its own. Budgets are per team, and until a request
 * settles its reservation stays held against the team: tests must not share one.
 */
const teamKey = (over: Parameters<typeof gw.keys.add>[0] = {}) =>
  gw.keys.add({ teamId: randomUUID(), ...over });

describe('per-key RPM (§7.1)', () => {
  it('the request over the key limit gets 429 rate_limit_exceeded, with Retry-After and X-RateLimit-*', async () => {
    const key = gw.keys.add({ rpm: 2 });
    const first = await chat(key);
    expect(first.res.status).toBe(200);
    expect([first.header('x-ratelimit-limit'), first.header('x-ratelimit-remaining')]).toEqual([
      '2',
      '1',
    ]);
    expect((await chat(key)).res.status).toBe(200);

    const sent = gw.mock.stats.requests;
    const over = await chat(key);
    expect(over.res.status).toBe(429);
    expect(over.json.error?.code).toBe('rate_limit_exceeded');
    expect(Number(over.header('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(Number(over.header('retry-after'))).toBeLessThanOrEqual(60);
    expect(over.header('x-ratelimit-remaining')).toBe('0');
    expect(gw.mock.stats.requests).toBe(sent); // never reached a provider
  });

  it('each key has its own window', async () => {
    const a = gw.keys.add({ rpm: 1 });
    const b = gw.keys.add({ rpm: 1 });
    expect((await chat(a)).res.status).toBe(200);
    expect((await chat(b)).res.status).toBe(200);
    expect((await chat(a)).res.status).toBe(429);
  });

  it("a client's X-Request-Id is never our id: repeating it dodges neither the limit nor the charge", async () => {
    // Budgets, the RPM window, the settle marker and the ledger are keyed on
    // our request id. If a client could choose it, one repeated value would
    // collapse the window to one entry and make every later settle a no-op.
    const key = teamKey({ rpm: 2, budgets: monthly(5) });
    const send = () =>
      fetch(`${gw.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          'x-request-id': 'client-chosen-id-0001',
        },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
      });
    const served = [await send(), await send()];
    expect(served.map((r) => r.status)).toEqual([200, 200]);
    expect((await send()).status).toBe(429);

    const ids = served.map((r) => r.headers.get('x-tomato-request-id')!);
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain('client-chosen-id-0001');
    for (const id of ids) {
      const log = await gw.finalLog(id);
      expect(log.clientRequestId).toBe('client-chosen-id-0001'); // kept for correlation only
      expect((log.billing as { status: string }).status).toBe('settled'); // each one charged
    }
  });
});

describe('output caps (§7.2, §15A)', () => {
  it('no max_tokens: the default 4,096 is sent upstream and reported', async () => {
    const { res, header } = await chat(gw.keys.add());
    expect(res.status).toBe(200);
    expect([header('x-tomato-max-tokens'), header('x-tomato-max-tokens-source')]).toEqual([
      '4096',
      'default',
    ]);
    expect(lastSent().max_completion_tokens).toBe(4096);
    expect(header('x-tomato-budget-remaining-inr')).toBeNull(); // no budget, no budget headers
  });

  it("the client's max_tokens is sent as is, and a cut answer says finish_reason length", async () => {
    const { json, header } = await chat(gw.keys.add(), { max_tokens: 5 });
    expect([header('x-tomato-max-tokens'), header('x-tomato-max-tokens-source')]).toEqual([
      '5',
      'client',
    ]);
    expect(lastSent().max_completion_tokens).toBe(5);
    expect(json.choices?.[0]?.finish_reason).toBe('length');
  });

  it('works for streams too', async () => {
    const key = gw.keys.add();
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'auto',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    await res.text();
    expect(res.headers.get('x-tomato-max-tokens')).toBe('4096');
    expect(lastSent()).toMatchObject({ stream: true, max_completion_tokens: 4096 });
  });
});

describe('budgets (§7.2)', () => {
  it('₹1: the cheap model at the full default cap; remaining budget in the headers', async () => {
    const { res, json, header } = await chat(teamKey({ budgets: monthly(1) }));
    expect(res.status).toBe(200);
    expect(json.model).toBe('mock-fast');
    expect(header('x-tomato-max-tokens-source')).toBe('default');
    expect(header('x-tomato-budget-remaining-inr')).toBe('1.000000');
  });

  it('₹0.10: a short request without max_tokens still succeeds, with a lowered cap', async () => {
    const { res, header } = await chat(teamKey({ budgets: monthly(0.1) }));
    expect(res.status).toBe(200);
    expect(header('x-tomato-max-tokens-source')).toBe('lowered');
    const cap = Number(header('x-tomato-max-tokens'));
    expect(cap).toBeGreaterThanOrEqual(256);
    expect(cap).toBeLessThan(4096);
    expect(lastSent().max_completion_tokens).toBe(cap);
  });

  it('a token budget lowers the cap the same way', async () => {
    const { res, header } = await chat(teamKey({ budgets: monthly(null, 2000) }));
    expect(res.status).toBe(200);
    expect(header('x-tomato-max-tokens-source')).toBe('lowered');
    expect(header('x-tomato-budget-remaining-tokens')).toBe('2000');
  });

  it('₹0: 429 budget_exceeded, no provider call, and the trace says why', async () => {
    const sent = gw.mock.stats.requests;
    const { res, json, header } = await chat(teamKey({ budgets: monthly(0) }));
    expect(res.status).toBe(429);
    expect(json.error?.code).toBe('budget_exceeded');
    expect(header('retry-after')).toBeNull(); // a used-up budget is not fixed by waiting seconds
    expect(header('x-should-retry')).toBe('false'); // so OpenAI SDKs do not retry it
    expect(header('x-tomato-budget-remaining-inr')).toBe('0.000000');
    expect(gw.mock.stats.requests).toBe(sent);
    const log = await gw.finalLog(header('x-tomato-request-id')!);
    expect(log.skipped).toEqual([
      { model: 'mock-fast', provider: 'mock', reason: 'budget' },
      { model: 'mock-quality', provider: 'mock', reason: 'budget' },
    ]);
  });

  it("a client's max_tokens is never lowered: if it does not fit, 429", async () => {
    const { res, json } = await chat(teamKey({ budgets: monthly(0.1) }), { max_tokens: 4096 });
    expect(res.status).toBe(429);
    expect(json.error?.code).toBe('budget_exceeded');
  });

  it('a pinned model is served with a lowered cap rather than switched', async () => {
    const key = teamKey({ budgets: monthly(0.1) });
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'x-tomato-fallback': 'off',
      },
      body: JSON.stringify({ model: 'mock-fast', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-tomato-model')).toBe('mock-fast');
    expect(res.headers.get('x-tomato-max-tokens-source')).toBe('lowered');
  });
});
