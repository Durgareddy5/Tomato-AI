import { budgetPeriods, parseUsageEvent, type UsageCharge, type UsageEvent } from '@tomato/core';
import { describe, expect, it } from 'vitest';
import { testRequestId, testUuid } from '../test-support/test-ids';
import { headroomOf, NO_BUDGETS, type TeamBudgets } from './budget-limits';
import type { AdmitResult, BudgetStore } from './budget-store';

/**
 * One behaviour suite for every BudgetStore (in-memory and Redis). Both must
 * pass it, which keeps the Lua scripts and the TypeScript rules identical.
 * State is observed through the store's own methods and its usage events.
 */
/**
 * 10:00 IST today. Not a fixed date: the Redis store sets a real expiry on each
 * key (end of its period + 1 day), and Redis deletes a key at once when that
 * time is already past, so a fixed date breaks the Redis suite from two days
 * later. Mid-morning keeps every clock step in a test inside one daily period.
 */
export const CONTRACT_T0 = budgetPeriods(Date.now()).daily.startsAtMs + 10 * 3_600_000;
const periods = budgetPeriods(CONTRACT_T0);
const RUPEE = 1_000_000n; // micro-INR

export const monthlyBudget = (
  limitMicroInr: bigint | null,
  limitTokens: number | null = null,
): TeamBudgets => ({
  daily: null,
  monthly: { limitMicroInr, limitTokens, warnPct: 80 },
});

export interface ContractSubject {
  store: BudgetStore;
  /** Every event the store has written to its usage stream, oldest first, as stored (JSON). */
  rawEvents: () => Promise<string[]>;
}

export function budgetStoreContract(
  name: string,
  makeStore: (clock: { now: number }) => ContractSubject,
) {
  describe(`BudgetStore contract: ${name}`, () => {
    const setup = () => {
      const clock = { now: CONTRACT_T0 };
      const { store, rawEvents } = makeStore(clock);
      // Test UUIDs and "test-" request ids: the Redis suite deletes keys by those prefixes.
      const team = { teamId: testUuid(), keyId: testUuid() };
      const rid = testRequestId;
      /** This team's events; each must be valid by the schema the ledger writer uses. */
      const events = async (): Promise<UsageEvent[]> =>
        (await rawEvents())
          .map((raw) => {
            const e = parseUsageEvent(raw);
            if (!e) throw new Error(`invalid usage event: ${raw}`);
            return e;
          })
          .filter((e) => e.teamId === team.teamId);
      const admit = (rpm = 1000) => store.admit({ ...team, rpm, requestId: rid(), periods });
      const usage = async () => {
        const r = await admit();
        if (!r.allowed) throw new Error('unexpectedly rate limited');
        return r;
      };
      const reserve = (requestId: string, microInr: bigint, budgets: TeamBudgets, tokens = 0) =>
        store.reserve({
          ...team,
          requestId,
          microInr,
          tokens,
          expiresAtMs: clock.now + 300_000,
          budgets,
          periods,
        });
      const settle = (requestId: string, microInr: bigint, tokens: number, charge?: UsageCharge) =>
        store.settle({
          ...team,
          requestId,
          requestAtMs: CONTRACT_T0,
          reserved: true,
          microInr,
          tokens,
          ...(charge && { charge }),
          periods,
        });
      return { clock, store, team, rid, admit, usage, reserve, settle, events };
    };

    it('per-key RPM: a sliding 60 s window; a refused request does not use a slot', async () => {
      const { clock, admit } = setup();
      const results: AdmitResult[] = [];
      for (const dt of [0, 1000, 2000]) {
        clock.now = CONTRACT_T0 + dt;
        results.push(await admit(3));
      }
      expect(results.map((r) => [r.allowed, r.rateLimit.remaining])).toEqual([
        [true, 2],
        [true, 1],
        [true, 0],
      ]);
      clock.now = CONTRACT_T0 + 5000;
      expect(await admit(3)).toEqual({
        allowed: false,
        rateLimit: { limit: 3, remaining: 0, resetMs: 55_000 }, // the first leaves at T0+60 s
      });
      expect((await admit(3)).allowed).toBe(false); // refusals did not take slots
      clock.now = CONTRACT_T0 + 60_000; // the first request has left the window
      const again = await admit(3);
      expect([again.allowed, again.rateLimit.remaining]).toEqual([true, 0]);
    });

    it('a new team reads all-zero counters', async () => {
      const r = await setup().usage();
      expect(r.allowed && r.usage).toEqual({
        held: { microInr: 0n, tokens: 0 },
        daily: { spentMicroInr: 0n, spentTokens: 0 },
        monthly: { spentMicroInr: 0n, spentTokens: 0 },
      });
      expect(r.allowed && r.expired).toEqual([]);
    });

    it('reserves only what fits: an exact fit passes, one micro-rupee more does not', async () => {
      const { rid, reserve, usage } = setup();
      const budgets = monthlyBudget(RUPEE);
      expect(await reserve(rid(), 600_000n, budgets)).toBe(true);
      expect(await reserve(rid(), 400_001n, budgets)).toBe(false);
      expect(await reserve(rid(), 400_000n, budgets)).toBe(true);
      const r = await usage();
      expect(r.allowed && r.usage.held).toEqual({ microInr: RUPEE, tokens: 0 });
      expect(r.allowed && headroomOf(budgets, r.usage)).toEqual({ microInr: 0n, tokens: null });
    });

    it('with no limit, any amount is reserved', async () => {
      const { rid, reserve } = setup();
      expect(await reserve(rid(), 10n ** 15n, NO_BUDGETS, 10_000_000)).toBe(true);
    });

    it("re-reserving replaces the request's amount: shrinking always works, growing must fit", async () => {
      const { rid, reserve, usage } = setup();
      const budgets = monthlyBudget(RUPEE);
      const id = rid();
      const held = async () => {
        const r = await usage();
        return r.allowed && r.usage.held.microInr;
      };
      expect(await reserve(id, 600_000n, budgets)).toBe(true);
      expect(await reserve(id, 200_000n, budgets)).toBe(true);
      expect(await held()).toBe(200_000n);
      expect(await reserve(id, 1_000_000n, budgets)).toBe(true);
      expect(await reserve(id, 1_000_001n, budgets)).toBe(false);
      expect(await held()).toBe(1_000_000n); // the refused change left it as it was
    });

    it('token limits work the same way, per period', async () => {
      const { rid, reserve } = setup();
      const budgets: TeamBudgets = {
        daily: { limitMicroInr: null, limitTokens: 1000, warnPct: 80 },
        monthly: null,
      };
      expect(await reserve(rid(), 1n, budgets, 600)).toBe(true);
      expect(await reserve(rid(), 1n, budgets, 401)).toBe(false);
      expect(await reserve(rid(), 1n, budgets, 400)).toBe(true);
    });

    it('settle charges the actual cost to both periods and releases the reservation, exactly once', async () => {
      const { rid, reserve, settle, usage } = setup();
      const id = rid();
      expect(await reserve(id, 500_000n, monthlyBudget(RUPEE), 1000)).toBe(true);
      expect(await settle(id, 123_456n, 789)).toBe(true);
      expect(await settle(id, 123_456n, 789)).toBe(false); // a retry must not charge again
      const r = await usage();
      expect(r.allowed && r.usage).toEqual({
        held: { microInr: 0n, tokens: 0 },
        daily: { spentMicroInr: 123_456n, spentTokens: 789 },
        monthly: { spentMicroInr: 123_456n, spentTokens: 789 },
      });
    });

    it('a failed request releases its reservation by settling zero', async () => {
      const { rid, reserve, settle, usage } = setup();
      const id = rid();
      await reserve(id, 700_000n, monthlyBudget(RUPEE), 50);
      expect(await settle(id, 0n, 0)).toBe(true);
      const r = await usage();
      expect(r.allowed && r.usage.held).toEqual({ microInr: 0n, tokens: 0 });
      expect(r.allowed && r.usage.monthly).toEqual({ spentMicroInr: 0n, spentTokens: 0 });
    });

    it("a crashed request's reservation expires: the next admit releases it; a late settle still charges, once", async () => {
      const { clock, store, team, rid, settle, usage } = setup();
      const id = rid();
      await store.reserve({
        ...team,
        requestId: id,
        microInr: 300_000n,
        tokens: 100,
        expiresAtMs: CONTRACT_T0 + 1000,
        budgets: monthlyBudget(RUPEE),
        periods,
      });
      clock.now = CONTRACT_T0 + 2000;
      const r = await usage();
      expect(r.allowed && r.expired).toEqual([id]);
      expect(r.allowed && r.usage.held).toEqual({ microInr: 0n, tokens: 0 });

      expect(await settle(id, 1000n, 10)).toBe(true);
      const after = await usage();
      expect(after.allowed && after.usage.held).toEqual({ microInr: 0n, tokens: 0 }); // never negative
      expect(after.allowed && after.usage.monthly).toEqual({
        spentMicroInr: 1000n,
        spentTokens: 10,
      });
    });

    it('is exact at the largest budget we accept (₹1,000,000,000)', async () => {
      const { rid, reserve, settle, usage } = setup();
      const limit = 1_000_000_000n * RUPEE; // 10^15 micro-INR
      const id = rid();
      expect(await reserve(id, limit - 1n, monthlyBudget(limit))).toBe(true);
      expect(await reserve(rid(), 2n, monthlyBudget(limit))).toBe(false);
      expect(await reserve(rid(), 1n, monthlyBudget(limit))).toBe(true);
      await settle(id, limit - 1n, 0);
      const r = await usage();
      expect(r.allowed && r.usage.monthly.spentMicroInr).toBe(999_999_999_999_999n);
      expect(r.allowed && r.usage.held.microInr).toBe(1n);
    });

    describe('usage events: written with the change, and only then', () => {
      const charge: UsageCharge = {
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        pricingId: '0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a6d',
        usdInrRate: '92.3532',
        promptTokens: 81,
        cachedTokens: 0,
        completionTokens: 42,
        reasoningTokens: 27,
        costUsd: '0.000028890000',
        costInr: '0.0026680839480000',
        estimated: false,
      };

      it('reserve -> one event per change; a refused reserve writes none', async () => {
        const { clock, team, rid, reserve, events } = setup();
        const id = rid();
        expect(await reserve(id, 600_000n, monthlyBudget(RUPEE), 10)).toBe(true);
        clock.now = CONTRACT_T0 + 5;
        expect(await reserve(id, 200_000n, monthlyBudget(RUPEE), 4)).toBe(true); // a fallback
        expect(await reserve(rid(), 900_000n, monthlyBudget(RUPEE))).toBe(false);
        expect(await events()).toEqual([
          {
            v: 1,
            type: 'reserve',
            requestId: id,
            ...team,
            atMs: CONTRACT_T0,
            microInr: '600000',
            tokens: 10,
            expiresAtMs: CONTRACT_T0 + 300_000,
          },
          {
            v: 1,
            type: 'reserve',
            requestId: id,
            ...team,
            atMs: CONTRACT_T0 + 5,
            microInr: '200000',
            tokens: 4,
            expiresAtMs: CONTRACT_T0 + 300_005,
          },
        ]);
      });

      it('settle -> one event with the charge; a duplicate settle writes none', async () => {
        const { clock, team, rid, reserve, settle, events } = setup();
        const id = rid();
        await reserve(id, 600_000n, monthlyBudget(RUPEE), 4352);
        clock.now = CONTRACT_T0 + 900;
        expect(await settle(id, 2669n, 123, charge)).toBe(true);
        expect(await settle(id, 2669n, 123, charge)).toBe(false);
        const settles = (await events()).filter((e) => e.type === 'settle');
        expect(settles).toEqual([
          {
            v: 1,
            type: 'settle',
            requestId: id,
            ...team,
            atMs: CONTRACT_T0 + 900,
            requestAtMs: CONTRACT_T0,
            reserved: true,
            microInr: '2669',
            tokens: 123,
            charge,
          },
        ]);
      });

      it('a release (nothing served) is a settle event without a charge', async () => {
        const { rid, reserve, settle, events } = setup();
        const id = rid();
        await reserve(id, 600_000n, monthlyBudget(RUPEE));
        await settle(id, 0n, 0);
        const last = (await events()).at(-1);
        expect(last).toMatchObject({ type: 'settle', requestId: id, microInr: '0', tokens: 0 });
        expect(last).not.toHaveProperty('charge');
      });

      it('an expired reservation -> an expire event, written by the admit that releases it', async () => {
        const { clock, team, store, rid, usage, events } = setup();
        const id = rid();
        await store.reserve({
          ...team,
          requestId: id,
          microInr: 1n,
          tokens: 1,
          expiresAtMs: CONTRACT_T0 + 1000,
          budgets: monthlyBudget(RUPEE),
          periods,
        });
        clock.now = CONTRACT_T0 + 2000;
        await usage();
        await usage(); // released once: no second event
        expect((await events()).filter((e) => e.type === 'expire')).toEqual([
          { v: 1, type: 'expire', requestId: id, teamId: team.teamId, atMs: CONTRACT_T0 + 2000 },
        ]);
      });

      it('admits and rate-limit refusals write nothing', async () => {
        const { admit, events } = setup();
        await admit(1);
        await admit(1);
        expect(await events()).toEqual([]);
      });
    });
  });
}
