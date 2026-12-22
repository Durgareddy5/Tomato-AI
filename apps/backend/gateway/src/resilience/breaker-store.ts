import { createHash } from 'node:crypto';
import type { Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import {
  BREAKER,
  effectiveState,
  forceOpen,
  newBreaker,
  recordOutcome,
  type BreakerRecord,
  type BreakerState,
  type Transition,
} from './breaker-state';

/** Identifies one model's breaker: `${provider}:${model}`. */
export type ModelKey = string;
export const modelKey = (provider: string, model: string): ModelKey => `${provider}:${model}`;

export interface ModelStatus {
  state: BreakerState;
  /** A 429 told us to back off and the time has not passed yet. */
  coolingDown: boolean;
  /** Time left in that cooldown; set only while cooling down. */
  cooldownRemainingMs?: number;
}

/**
 * Shared health state for models: circuit breakers (§6.8) and 429
 * cooldowns. Read once per request (one round trip for all candidates);
 * writes happen after an attempt and are never awaited by the client.
 */
export interface HealthStore {
  snapshot(keys: readonly ModelKey[]): Promise<Map<ModelKey, ModelStatus>>;
  record(key: ModelKey, ok: boolean): Promise<Transition | undefined>;
  forceOpen(keys: readonly ModelKey[]): Promise<void>;
  /** HALF-OPEN allows exactly one probe at a time; true if this caller got it. */
  tryAcquireProbe(key: ModelKey, ttlMs: number): Promise<boolean>;
  /** Skip this model until `ms` from now (honours a provider's Retry-After). */
  setCooldown(key: ModelKey, ms: number): Promise<void>;
}

// ------------------------------------------------------------- in-memory ---

/** Per-process store: used in tests, and as the fallback when Redis is down (§14). */
export class InMemoryHealthStore implements HealthStore {
  private readonly breakers = new Map<ModelKey, BreakerRecord>();
  private readonly cooldowns = new Map<ModelKey, number>();
  private readonly probes = new Map<ModelKey, number>();

  constructor(private readonly now: () => number = Date.now) {}

  private get(key: ModelKey): BreakerRecord {
    let b = this.breakers.get(key);
    if (!b) {
      b = newBreaker();
      this.breakers.set(key, b);
    }
    return b;
  }

  async snapshot(keys: readonly ModelKey[]) {
    const t = this.now();
    const out = new Map<ModelKey, ModelStatus>();
    for (const key of keys) {
      const b = this.breakers.get(key);
      const remaining = (this.cooldowns.get(key) ?? 0) - t;
      out.set(key, {
        state: b ? effectiveState(b, t) : 'closed',
        coolingDown: remaining > 0,
        ...(remaining > 0 && { cooldownRemainingMs: remaining }),
      });
    }
    return out;
  }

  async record(key: ModelKey, ok: boolean) {
    const transition = recordOutcome(this.get(key), ok, this.now());
    if (transition?.from === 'half_open') this.probes.delete(key);
    return transition;
  }

  async forceOpen(keys: readonly ModelKey[]) {
    for (const key of keys) forceOpen(this.get(key), this.now());
  }

  async tryAcquireProbe(key: ModelKey, ttlMs: number) {
    const t = this.now();
    if ((this.probes.get(key) ?? 0) > t) return false;
    this.probes.set(key, t + ttlMs);
    return true;
  }

  async setCooldown(key: ModelKey, ms: number) {
    this.cooldowns.set(key, this.now() + ms);
  }
}

// ----------------------------------------------------------------- Redis ---

/**
 * Lua runs atomically inside Redis: two gateways recording at the same
 * moment cannot both read "4 failures" and both miss the 5th. The rules are
 * those of breaker-state.ts, line for line.
 *
 * Keys per model: cb:{key} (hash: state, opened_at, cooldown_ms, seq),
 * cb:{key}:all and cb:{key}:fail (sorted sets of event ids scored by time),
 * cb:{key}:probe (probe lock), cool:{key} (429 cooldown, expires by itself).
 *
 * Time comes from the gateway (ARGV) rather than Redis TIME so tests can
 * control it; replicas' clocks (NTP) differ by milliseconds, which is far
 * below the 30 s windows involved.
 */
const RECORD_LUA = `
local now = tonumber(ARGV[1])
local ok = ARGV[2] == '1'
local window, consecutive, minRequests = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local errorRate, base, max = tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
local state = redis.call('HGET', KEYS[1], 'state') or 'closed'
local openedAt = tonumber(redis.call('HGET', KEYS[1], 'opened_at') or '0')
local cooldown = tonumber(redis.call('HGET', KEYS[1], 'cooldown_ms') or base)
redis.call('PEXPIRE', KEYS[1], 86400000)

if state == 'open' then
  if now < openedAt + cooldown then return {'open', 'open'} end
  redis.call('DEL', KEYS[4])
  if ok then
    redis.call('HSET', KEYS[1], 'state', 'closed', 'opened_at', 0, 'cooldown_ms', base, 'streak', 0)
    redis.call('DEL', KEYS[2], KEYS[3])
    return {'half_open', 'closed'}
  end
  redis.call('HSET', KEYS[1], 'opened_at', now, 'cooldown_ms', math.min(cooldown * 2, max))
  return {'half_open', 'open'}
end

local seq = redis.call('HINCRBY', KEYS[1], 'seq', 1)
redis.call('PEXPIRE', KEYS[1], 86400000)
local streak = 0
if ok then
  redis.call('HSET', KEYS[1], 'streak', 0)
else
  streak = redis.call('HINCRBY', KEYS[1], 'streak', 1)
end
redis.call('ZADD', KEYS[2], now, seq)
if not ok then redis.call('ZADD', KEYS[3], now, seq) end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - window)
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now - window)
redis.call('PEXPIRE', KEYS[2], window)
redis.call('PEXPIRE', KEYS[3], window)
local total = redis.call('ZCARD', KEYS[2])
local failures = redis.call('ZCARD', KEYS[3])
if streak >= consecutive or (total >= minRequests and failures / total >= errorRate) then
  redis.call('HSET', KEYS[1], 'state', 'open', 'opened_at', now, 'cooldown_ms', base, 'streak', 0)
  redis.call('DEL', KEYS[2], KEYS[3])
  return {'closed', 'open'}
end
return {'closed', 'closed'}
`;

/**
 * KEYS: pairs of (cb hash, cool key). Returns, per pair, the state and the
 * cooldown's PTTL (-2 = no cooldown; the key always has an expiry).
 */
const SNAPSHOT_LUA = `
local now = tonumber(ARGV[1])
local out = {}
for i = 1, #KEYS, 2 do
  local state = redis.call('HGET', KEYS[i], 'state') or 'closed'
  if state == 'open' then
    local openedAt = tonumber(redis.call('HGET', KEYS[i], 'opened_at') or '0')
    local cooldown = tonumber(redis.call('HGET', KEYS[i], 'cooldown_ms') or '0')
    if now >= openedAt + cooldown then state = 'half_open' end
  end
  out[#out + 1] = state
  out[#out + 1] = redis.call('PTTL', KEYS[i + 1])
end
return out
`;

/** KEYS: triples of (cb hash, :all, :fail). Opens each unless already OPEN. */
const FORCE_OPEN_LUA = `
local now, base = tonumber(ARGV[1]), tonumber(ARGV[2])
for i = 1, #KEYS, 3 do
  local state = redis.call('HGET', KEYS[i], 'state') or 'closed'
  local openedAt = tonumber(redis.call('HGET', KEYS[i], 'opened_at') or '0')
  local cooldown = tonumber(redis.call('HGET', KEYS[i], 'cooldown_ms') or base)
  if not (state == 'open' and now < openedAt + cooldown) then
    redis.call('HSET', KEYS[i], 'state', 'open', 'opened_at', now, 'cooldown_ms', math.max(cooldown, base), 'streak', 0)
    redis.call('DEL', KEYS[i + 1], KEYS[i + 2])
    redis.call('PEXPIRE', KEYS[i], 86400000)
  end
end
return 1
`;

/** Runs a script by SHA (cheap), loading it once if Redis does not know it yet. */
class LuaScript {
  private readonly sha: string;
  constructor(private readonly source: string) {
    this.sha = createHash('sha1').update(source).digest('hex');
  }
  async run(redis: Redis, keys: string[], args: Array<string | number>): Promise<unknown> {
    try {
      return await redis.evalsha(this.sha, keys.length, ...keys, ...args);
    } catch (error) {
      if (!String((error as Error).message).includes('NOSCRIPT')) throw error;
      return redis.eval(this.source, keys.length, ...keys, ...args);
    }
  }
}

const recordScript = new LuaScript(RECORD_LUA);
const snapshotScript = new LuaScript(SNAPSHOT_LUA);
const forceOpenScript = new LuaScript(FORCE_OPEN_LUA);

const cb = (key: ModelKey) => `cb:${key}`;

export class RedisHealthStore implements HealthStore {
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  async snapshot(keys: readonly ModelKey[]) {
    const out = new Map<ModelKey, ModelStatus>();
    if (keys.length === 0) return out;
    const redisKeys = keys.flatMap((k) => [cb(k), `cool:${k}`]);
    const raw = (await snapshotScript.run(this.redis, redisKeys, [this.now()])) as Array<
      string | number
    >;
    keys.forEach((key, i) => {
      const pttl = Number(raw[i * 2 + 1]);
      out.set(key, {
        state: raw[i * 2] as BreakerState,
        coolingDown: pttl > 0,
        ...(pttl > 0 && { cooldownRemainingMs: pttl }),
      });
    });
    return out;
  }

  async record(key: ModelKey, ok: boolean) {
    const [from, to] = (await recordScript.run(
      this.redis,
      [cb(key), `${cb(key)}:all`, `${cb(key)}:fail`, `${cb(key)}:probe`],
      [
        this.now(),
        ok ? '1' : '0',
        BREAKER.windowMs,
        BREAKER.consecutiveFailures,
        BREAKER.minRequests,
        BREAKER.errorRate,
        BREAKER.baseCooldownMs,
        BREAKER.maxCooldownMs,
      ],
    )) as [BreakerState, BreakerState];
    return from === to && from !== 'half_open' ? undefined : { from, to };
  }

  async forceOpen(keys: readonly ModelKey[]) {
    if (keys.length === 0) return;
    await forceOpenScript.run(
      this.redis,
      keys.flatMap((k) => [cb(k), `${cb(k)}:all`, `${cb(k)}:fail`]),
      [this.now(), BREAKER.baseCooldownMs],
    );
  }

  async tryAcquireProbe(key: ModelKey, ttlMs: number) {
    const result = await this.redis.set(`${cb(key)}:probe`, '1', 'PX', ttlMs, 'NX');
    return result === 'OK';
  }

  async setCooldown(key: ModelKey, ms: number) {
    await this.redis.set(`cool:${key}`, '1', 'PX', Math.max(1, Math.round(ms)));
  }
}

// ------------------------------------------------------------- resilient ---

/**
 * Redis first; if Redis fails, the per-process store takes over (§14: "breaker
 * state kept per process"). The gateway keeps routing either way: losing
 * Redis must not take traffic down.
 */
export class ResilientHealthStore implements HealthStore {
  private lastWarn = 0;

  constructor(
    private readonly primary: HealthStore,
    private readonly fallback: HealthStore,
    private readonly logger?: Logger,
  ) {}

  private async use<T>(op: (s: HealthStore) => Promise<T>): Promise<T> {
    try {
      return await op(this.primary);
    } catch (error) {
      const t = Date.now();
      if (t - this.lastWarn > 10_000) {
        this.lastWarn = t;
        this.logger?.warn(
          { err: error },
          'health store: Redis unavailable, using per-process state',
        );
      }
      return op(this.fallback);
    }
  }

  snapshot(keys: readonly ModelKey[]) {
    return this.use((s) => s.snapshot(keys));
  }
  record(key: ModelKey, ok: boolean) {
    return this.use((s) => s.record(key, ok));
  }
  forceOpen(keys: readonly ModelKey[]) {
    return this.use((s) => s.forceOpen(keys));
  }
  tryAcquireProbe(key: ModelKey, ttlMs: number) {
    return this.use((s) => s.tryAcquireProbe(key, ttlMs));
  }
  setCooldown(key: ModelKey, ms: number) {
    return this.use((s) => s.setCooldown(key, ms));
  }
}
