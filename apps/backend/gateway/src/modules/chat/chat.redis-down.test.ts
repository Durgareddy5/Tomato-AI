import { encodeUsageEvent, parseUsageEvent } from '@tomato/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BillingOutcome } from '../../billing/billing-session';
import type { TeamBudgets } from '../../billing/budget-limits';
import { startTestGateway } from '../../test-support/test-gateway';
import { testUuid } from '../../test-support/test-ids';

/**
 * Over real HTTP: what each limit says when it is hit, and what happens
 * when the budget store (Redis) cannot be reached (§7.1, §7.2).
 * Decided 2026-12-22: teams with a budget FAIL CLOSED (503
 * budget_unavailable); teams without one keep being served; per-key RPM
 * falls back to this replica's share (here 2 replicas: rpm / 2).
 */
let gw: Awaited<ReturnType<typeof startTestGateway>>;

beforeAll(async () => {
  gw = await startTestGateway({
    gatewayReplicas: 2,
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
  gw.budgetSwitch.down = false;
  gw.budgetSwitch.downFrom = 'admit';
  gw.ledgerDirect.failWith = undefined;
});

const monthly = (rupees: number): TeamBudgets => ({
  daily: null,
  monthly: { limitMicroInr: BigInt(Math.round(rupees * 1e6)), limitTokens: null, warnPct: 80 },
});
const budgetedKey = (rpm = 1000) => gw.keys.add({ teamId: testUuid(), rpm, budgets: monthly(1) });
const unlimitedKey = (rpm = 1000) => gw.keys.add({ teamId: testUuid(), rpm });

async function chat(key: string) {
  const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  const json = (await res.json()) as { error?: { code: string; message: string } };
  return {
    res,
    code: json.error?.code,
    requestId: res.headers.get('x-tomato-request-id')!,
    header: (name: string) => res.headers.get(name),
  };
}

describe('each limit answers with its own code', () => {
  it('own RPM, own budget and provider capacity are three different 429s; one team does not affect another', async () => {
    const overRpm = gw.keys.add({ teamId: testUuid(), rpm: 1 });
    const overBudget = gw.keys.add({ teamId: testUuid(), budgets: monthly(0) });
    const healthy = budgetedKey();

    await chat(overRpm);
    const rpm = await chat(overRpm);
    const budget = await chat(overBudget);
    expect([rpm.res.status, rpm.code]).toEqual([429, 'rate_limit_exceeded']);
    expect([budget.res.status, budget.code]).toEqual([429, 'budget_exceeded']);
    expect((await chat(healthy)).res.status).toBe(200); // the others' limits are theirs

    gw.mock.configure({ scenario: 'error_429' });
    const providers = await chat(healthy);
    expect([providers.res.status, providers.code]).toEqual([429, 'providers_rate_limited']);
    expect(providers.header('retry-after')).not.toBeNull();
    expect(budget.header('retry-after')).toBeNull(); // waiting does not refill a budget
  });
});

describe('Redis down (fail closed for budgets)', () => {
  it('a team with a budget gets 503 budget_unavailable with Retry-After, and no provider is called', async () => {
    const key = budgetedKey();
    gw.budgetSwitch.down = true;
    const sent = gw.mock.stats.requests;
    const r = await chat(key);
    expect([r.res.status, r.code]).toEqual([503, 'budget_unavailable']);
    expect(r.header('retry-after')).toBe('5');
    expect(r.header('x-ratelimit-limit')).toBe('500'); // the per-process share: 1000 / 2
    expect(r.header('x-tomato-budget-remaining-inr')).toBeNull(); // nothing trustworthy to show
    expect(gw.mock.stats.requests).toBe(sent);
    // Refused at admission, before routing: no billing session, nothing to release.
    const log = await gw.finalLog(r.requestId);
    expect(log.billing).toBeUndefined();
    expect(log.attempts).toBeUndefined();
  });

  it('a team without a budget is still served; its charge goes straight to the ledger', async () => {
    const teamId = testUuid();
    const key = gw.keys.add({ teamId, rpm: 1000 });
    gw.budgetSwitch.down = true;
    const r = await chat(key);
    expect(r.res.status).toBe(200);
    const billing = (await gw.finalLog(r.requestId)).billing as BillingOutcome;
    expect(billing.status).toBe('ledger_direct');

    const [event, ...more] = gw.ledgerDirect.events.filter((e) => e.teamId === teamId);
    expect(more).toEqual([]);
    // A valid settle event, exactly what the trace-worker would have written.
    expect(parseUsageEvent(encodeUsageEvent(event!))).toEqual(event);
    expect(event).toMatchObject({
      type: 'settle',
      requestId: r.requestId,
      reserved: false,
      charge: { pricingId: billing.pricingId, costInr: billing.costInr, estimated: false },
    });
  });

  it('Redis and Postgres both down: served, and the charge is logged as failed', async () => {
    const key = unlimitedKey();
    gw.budgetSwitch.down = true;
    gw.ledgerDirect.failWith = new Error('connect ECONNREFUSED 127.0.0.1:5432');
    const r = await chat(key);
    expect(r.res.status).toBe(200);
    expect(((await gw.finalLog(r.requestId)).billing as BillingOutcome).status).toBe('failed');
  });

  it("per-key RPM falls back to this replica's share: rpm 4 with 2 replicas -> 2 per minute here", async () => {
    const key = unlimitedKey(4);
    gw.budgetSwitch.down = true;
    expect((await chat(key)).res.status).toBe(200);
    expect((await chat(key)).res.status).toBe(200);
    const third = await chat(key);
    expect([third.res.status, third.code]).toEqual([429, 'rate_limit_exceeded']);
    expect(third.header('x-ratelimit-limit')).toBe('2');
  });

  it('Redis lost after admission: the reserve fails -> 503 budget_unavailable, no provider call', async () => {
    const key = budgetedKey();
    gw.budgetSwitch.down = true;
    gw.budgetSwitch.downFrom = 'reserve';
    const sent = gw.mock.stats.requests;
    const r = await chat(key);
    expect([r.res.status, r.code]).toEqual([503, 'budget_unavailable']);
    expect(gw.mock.stats.requests).toBe(sent);
    expect((await gw.finalLog(r.requestId)).status).toBe(503);
  });

  it('when Redis is back, the same team is served and charged normally', async () => {
    const key = budgetedKey();
    gw.budgetSwitch.down = true;
    expect((await chat(key)).res.status).toBe(503);
    gw.budgetSwitch.down = false;
    const r = await chat(key);
    expect(r.res.status).toBe(200);
    expect(r.header('x-ratelimit-limit')).toBe('1000'); // the shared limit again
    expect(((await gw.finalLog(r.requestId)).billing as BillingOutcome).status).toBe('settled');
  });
});
