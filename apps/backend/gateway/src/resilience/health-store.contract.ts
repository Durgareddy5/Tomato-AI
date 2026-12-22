import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BREAKER } from './breaker-state';
import { modelKey, type HealthStore } from './breaker-store';

/**
 * One behaviour suite for every HealthStore implementation (in-memory and
 * Redis). Both must pass it, which is what keeps the Lua script and the
 * TypeScript rules identical.
 */
export function healthStoreContract(
  name: string,
  makeStore: (clock: { now: number }) => HealthStore,
) {
  describe(`HealthStore contract: ${name}`, () => {
    const setup = () => {
      const clock = { now: 1_000_000 };
      const store = makeStore(clock);
      const key = modelKey('test', `model-${randomUUID()}`); // isolated per test
      const state = async () => (await store.snapshot([key])).get(key);
      return { clock, store, key, state };
    };

    it('a fresh model is closed and not cooling down', async () => {
      const { state } = setup();
      expect(await state()).toEqual({ state: 'closed', coolingDown: false });
    });

    it('opens after 5 failures in a row; 4 are not enough', async () => {
      const { store, key, state, clock } = setup();
      for (let i = 0; i < 4; i++) {
        expect(await store.record(key, false)).toBeUndefined();
        clock.now += 10;
      }
      expect((await state())?.state).toBe('closed');
      expect(await store.record(key, false)).toEqual({ from: 'closed', to: 'open' });
      expect((await state())?.state).toBe('open');
    });

    it('a success resets the streak', async () => {
      const { store, key, state } = setup();
      for (let i = 0; i < 4; i++) await store.record(key, false);
      await store.record(key, true);
      for (let i = 0; i < 4; i++) await store.record(key, false);
      expect((await state())?.state).toBe('closed');
    });

    it('opens at >= 50% errors over >= 10 requests, even without a streak', async () => {
      const { store, key, state } = setup();
      // fail, ok, fail, ok, ..., fail: 5 failures in 9 requests, streak never above 1
      for (let i = 0; i < 9; i++) await store.record(key, i % 2 === 1);
      expect((await state())?.state).toBe('closed'); // 9 requests: below the volume minimum
      // 10th request succeeds: 5 failed of 10 = 50% -> opens
      expect(await store.record(key, true)).toEqual({ from: 'closed', to: 'open' });
    });

    it('stays closed at 40% errors over 10 requests', async () => {
      const { store, key, state } = setup();
      for (let i = 0; i < 10; i++) await store.record(key, !(i % 2 === 0 && i < 8)); // 4 failures
      expect((await state())?.state).toBe('closed');
    });

    it('does NOT open on a low error rate under heavy traffic', async () => {
      const { store, key, state, clock } = setup();
      for (let i = 0; i < 200; i++) {
        await store.record(key, i % 50 !== 0); // 2% failures, never 2 in a row
        clock.now += 50;
      }
      expect((await state())?.state).toBe('closed');
    });

    it('events older than 30 s leave the window', async () => {
      const { store, key, state, clock } = setup();
      // 9 requests, 4 failed (interleaved, so no streak). If they stayed in the
      // window, one more failure would make 5 of 10 = 50% and open the breaker.
      for (let i = 0; i < 4; i++) {
        await store.record(key, false);
        await store.record(key, true);
      }
      await store.record(key, true);
      clock.now += BREAKER.windowMs; // all 9 are now exactly 30 s old: dropped
      await store.record(key, false);
      expect((await state())?.state).toBe('closed');
    });

    it('OPEN -> HALF-OPEN after the cooldown; probe success -> CLOSED', async () => {
      const { store, key, state, clock } = setup();
      for (let i = 0; i < 5; i++) await store.record(key, false);
      clock.now += BREAKER.baseCooldownMs - 1;
      expect((await state())?.state).toBe('open');
      clock.now += 1;
      expect((await state())?.state).toBe('half_open');
      expect(await store.record(key, true)).toEqual({ from: 'half_open', to: 'closed' });
      expect((await state())?.state).toBe('closed');
    });

    it('probe failure re-opens with the cooldown doubled, capped at 5 min', async () => {
      const { store, key, state, clock } = setup();
      for (let i = 0; i < 5; i++) await store.record(key, false);
      let openedAt = clock.now;
      let cooldown: number = BREAKER.baseCooldownMs;
      for (const next of [60_000, 120_000, 240_000, 300_000, 300_000]) {
        clock.now = openedAt + cooldown; // cooldown elapsed: HALF-OPEN
        expect(await store.record(key, false)).toEqual({ from: 'half_open', to: 'open' });
        openedAt = clock.now;
        clock.now = openedAt + next - 1;
        expect((await state())?.state).toBe('open');
        clock.now = openedAt + next;
        expect((await state())?.state).toBe('half_open');
        cooldown = next;
      }
    });

    it('results arriving while OPEN are ignored', async () => {
      const { store, key, state } = setup();
      for (let i = 0; i < 5; i++) await store.record(key, false);
      expect(await store.record(key, true)).toBeUndefined();
      expect((await state())?.state).toBe('open');
    });

    it('a successful close resets the cooldown to the base value', async () => {
      const { store, key, state, clock } = setup();
      for (let i = 0; i < 5; i++) await store.record(key, false);
      clock.now += BREAKER.baseCooldownMs;
      await store.record(key, false); // probe fails -> 60 s
      clock.now += 60_000;
      await store.record(key, true); // probe succeeds -> closed
      for (let i = 0; i < 5; i++) await store.record(key, false); // opens again
      clock.now += BREAKER.baseCooldownMs;
      expect((await state())?.state).toBe('half_open'); // 30 s again, not 60 s
    });

    it('only one probe at a time in HALF-OPEN', async () => {
      const { store, key } = setup();
      expect(await store.tryAcquireProbe(key, 5_000)).toBe(true);
      expect(await store.tryAcquireProbe(key, 5_000)).toBe(false);
    });

    it('forceOpen opens several models at once (provider key rejected)', async () => {
      const { store, clock } = setup();
      const a = modelKey('test', `a-${randomUUID()}`);
      const b = modelKey('test', `b-${randomUUID()}`);
      await store.forceOpen([a, b]);
      const snap = await store.snapshot([a, b]);
      expect(snap.get(a)?.state).toBe('open');
      expect(snap.get(b)?.state).toBe('open');
      clock.now += BREAKER.baseCooldownMs;
      expect((await store.snapshot([a])).get(a)?.state).toBe('half_open');
    });

    it('429 cooldown marks a model as cooling down without touching its breaker', async () => {
      const { store, key, state } = setup();
      await store.setCooldown(key, 60_000);
      const status = await state();
      expect(status).toMatchObject({ state: 'closed', coolingDown: true });
      // Redis counts down in real time, so allow a little elapsed time.
      expect(status?.cooldownRemainingMs).toBeGreaterThan(59_000);
      expect(status?.cooldownRemainingMs).toBeLessThanOrEqual(60_000);
    });

    it('snapshot reads several models in one call', async () => {
      const { store } = setup();
      const keys = [1, 2, 3].map((i) => modelKey('test', `m${i}-${randomUUID()}`));
      await store.forceOpen([keys[1]!]);
      const snap = await store.snapshot(keys);
      expect([...snap.values()].map((s) => s.state)).toEqual(['closed', 'open', 'closed']);
    });
  });
}
