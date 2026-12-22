import type { Redis } from '@tomato/db';
import { LuaScript } from '../shared/redis/lua-script';
import type { BudgetUsage, TeamBudgets } from './budget-limits';
import type { BudgetPeriods } from './periods';

/**
 * Rate limits and budget counters in Redis (§7.1, §7.2, §13.7).
 *
 * Every decision is one Lua script, so it is atomic across all gateway
 * replicas: 20 parallel requests cannot all pass a check that only one of
 * them should pass.
 *
 * Money is in integer micro-rupees (see MICRO_INR_SCALE). Lua numbers are
 * doubles, exact for integers below 2^53 (~₹9 billion here); amounts are
 * passed in as decimal strings and written with HINCRBY, so Redis itself
 * stores exact 64-bit integers.
 *
 * Keys (all per team, so every key a script touches is passed in KEYS):
 * - rl:{keyId}                       sorted set: the key's requests in the last 60 s
 * - budget:{team}:d:{YYYY-MM-DD}     hash micro_inr, tokens: spent today (IST)
 * - budget:{team}:m:{YYYY-MM}        hash micro_inr, tokens: spent this month (IST)
 * - budget:{team}:held               hash micro_inr, tokens: reservations in flight
 * - budget:{team}:resv               hash requestId -> "microInr:tokens", one per request
 * - budget:{team}:resv:exp           sorted set requestId -> expiry (ms): crashed requests
 * - settle:{requestId}               marker: this request has been settled
 *
 * Reservations are per team, not per period: money in flight counts against
 * every period, and a request that crosses midnight settles into the
 * period it started in (the one it was admitted against).
 */

export const RATE_WINDOW_MS = 60_000;
/** Expired reservations released per admit call (bounds the script's work). */
const SWEEP_LIMIT = 100;
/** held / resv keys: refreshed on every write, gone after a week without traffic. */
const TEAM_KEY_TTL_MS = 7 * 86_400_000;
/** Period counters outlive their period by a day, for late settles and reconciliation. */
const PERIOD_GRACE_MS = 86_400_000;
const SETTLE_MARKER_TTL_MS = 86_400_000;

const LUA_HELPERS = `
local function int(n) return string.format('%d', n) end
local function amounts(v)
  if not v then return 0, 0 end
  local sep = string.find(v, ':', 1, true)
  return tonumber(string.sub(v, 1, sep - 1)), tonumber(string.sub(v, sep + 1))
end
local function num(key, field) return tonumber(redis.call('HGET', key, field) or '0') end
local function str(key, field) return redis.call('HGET', key, field) or '0' end
`;

/**
 * KEYS: rl, held, resv, resv:exp, daily, monthly
 * ARGV: now, rpm, window, requestId, sweepLimit
 * Rate limited: {0, used, retryAfterMs}
 * Admitted:     {1, used, resetMs, expiredIds, held inr, held tokens,
 *                daily inr, daily tokens, monthly inr, monthly tokens}
 */
const ADMIT_LUA = `${LUA_HELPERS}
local now, rpm, window = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local used = redis.call('ZCARD', KEYS[1])
if used >= rpm then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {0, used, tonumber(oldest[2]) + window - now}
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], window)
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')

local expired = redis.call('ZRANGEBYSCORE', KEYS[4], '-inf', now, 'LIMIT', 0, tonumber(ARGV[5]))
for _, id in ipairs(expired) do
  local inr, tok = amounts(redis.call('HGET', KEYS[3], id))
  if inr ~= 0 then redis.call('HINCRBY', KEYS[2], 'micro_inr', int(-inr)) end
  if tok ~= 0 then redis.call('HINCRBY', KEYS[2], 'tokens', int(-tok)) end
  redis.call('HDEL', KEYS[3], id)
  redis.call('ZREM', KEYS[4], id)
end

return {1, used + 1, tonumber(oldest[2]) + window - now, expired,
  str(KEYS[2], 'micro_inr'), str(KEYS[2], 'tokens'),
  str(KEYS[5], 'micro_inr'), str(KEYS[5], 'tokens'),
  str(KEYS[6], 'micro_inr'), str(KEYS[6], 'tokens')}
`;

/**
 * Sets this request's reservation to the given amount (first attempt, or a
 * fallback to a cheaper or dearer model), if it still fits.
 * KEYS: held, resv, resv:exp, daily, monthly
 * ARGV: requestId, microInr, tokens, expiresAt, daily inr limit, daily token
 *       limit, monthly inr limit, monthly token limit ('' = no limit), keyTtl
 * Returns 1 if reserved, 0 if it does not fit (nothing changed).
 */
const RESERVE_LUA = `${LUA_HELPERS}
local newInr, newTok = tonumber(ARGV[2]), tonumber(ARGV[3])
local oldInr, oldTok = amounts(redis.call('HGET', KEYS[2], ARGV[1]))
local heldInr, heldTok = num(KEYS[1], 'micro_inr'), num(KEYS[1], 'tokens')
-- Only a growing amount can break a limit; shrinking always succeeds.
local function over(limit, spent, held, old, new)
  if limit == '' or new <= old then return false end
  return spent + held - old + new > tonumber(limit)
end
if over(ARGV[5], num(KEYS[4], 'micro_inr'), heldInr, oldInr, newInr)
  or over(ARGV[6], num(KEYS[4], 'tokens'), heldTok, oldTok, newTok)
  or over(ARGV[7], num(KEYS[5], 'micro_inr'), heldInr, oldInr, newInr)
  or over(ARGV[8], num(KEYS[5], 'tokens'), heldTok, oldTok, newTok) then
  return 0
end
if newInr ~= oldInr then redis.call('HINCRBY', KEYS[1], 'micro_inr', int(newInr - oldInr)) end
if newTok ~= oldTok then redis.call('HINCRBY', KEYS[1], 'tokens', int(newTok - oldTok)) end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2] .. ':' .. ARGV[3])
redis.call('ZADD', KEYS[3], ARGV[4], ARGV[1])
for i = 1, 3 do redis.call('PEXPIRE', KEYS[i], ARGV[9]) end
return 1
`;

/**
 * Charges the actual cost and releases the reservation, once per request.
 * Also the release path: a failed request settles what it consumed (often 0).
 * KEYS: settle marker, held, resv, resv:exp, daily, monthly
 * ARGV: requestId, microInr, tokens, markerTtl, daily expireAt, monthly expireAt, keyTtl
 * Returns 1 if settled now, 0 if it had been settled already.
 */
const SETTLE_LUA = `${LUA_HELPERS}
if not redis.call('SET', KEYS[1], '1', 'NX', 'PX', ARGV[4]) then return 0 end
local inr, tok = amounts(redis.call('HGET', KEYS[3], ARGV[1]))
if inr ~= 0 then redis.call('HINCRBY', KEYS[2], 'micro_inr', int(-inr)) end
if tok ~= 0 then redis.call('HINCRBY', KEYS[2], 'tokens', int(-tok)) end
redis.call('HDEL', KEYS[3], ARGV[1])
redis.call('ZREM', KEYS[4], ARGV[1])
for i = 2, 4 do redis.call('PEXPIRE', KEYS[i], ARGV[7]) end
-- KEYS[5], KEYS[6] = daily, monthly; ARGV[5], ARGV[6] = their expireAt.
for i = 5, 6 do
  if ARGV[2] ~= '0' then redis.call('HINCRBY', KEYS[i], 'micro_inr', ARGV[2]) end
  if ARGV[3] ~= '0' then redis.call('HINCRBY', KEYS[i], 'tokens', ARGV[3]) end
  redis.call('PEXPIREAT', KEYS[i], ARGV[i])
end
return 1
`;

const admitScript = new LuaScript(ADMIT_LUA);
const reserveScript = new LuaScript(RESERVE_LUA);
const settleScript = new LuaScript(SETTLE_LUA);

export const budgetKeys = (teamId: string, periods: BudgetPeriods) => ({
  held: `budget:${teamId}:held`,
  resv: `budget:${teamId}:resv`,
  resvExp: `budget:${teamId}:resv:exp`,
  daily: `budget:${teamId}:d:${periods.daily.id}`,
  monthly: `budget:${teamId}:m:${periods.monthly.id}`,
});

export interface AdmitInput {
  keyId: string;
  rpm: number;
  teamId: string;
  requestId: string;
  periods: BudgetPeriods;
}

export interface RateLimitState {
  limit: number;
  remaining: number;
  /** Until a slot frees up (the oldest request leaves the window). */
  resetMs: number;
}

export type AdmitResult =
  | { allowed: false; rateLimit: RateLimitState }
  | { allowed: true; rateLimit: RateLimitState; usage: BudgetUsage; expired: string[] };

export interface ReserveInput {
  teamId: string;
  requestId: string;
  microInr: bigint;
  tokens: number;
  /** When an unsettled reservation is presumed dead (gateway crash) and released. */
  expiresAtMs: number;
  budgets: TeamBudgets;
  periods: BudgetPeriods;
}

export interface SettleInput {
  teamId: string;
  requestId: string;
  microInr: bigint;
  tokens: number;
  /** The periods the request was admitted in. */
  periods: BudgetPeriods;
}

export interface BudgetStore {
  admit(input: AdmitInput): Promise<AdmitResult>;
  /** true = reserved; false = it does not fit what is left. */
  reserve(input: ReserveInput): Promise<boolean>;
  /** true = settled now; false = this request was already settled (nothing changed). */
  settle(input: SettleInput): Promise<boolean>;
}

const limitArg = (value: bigint | number | null | undefined) =>
  value === null || value === undefined ? '' : value.toString();

const checkAmount = (microInr: bigint, tokens: number) => {
  if (microInr < 0n || !Number.isSafeInteger(tokens) || tokens < 0) {
    throw new Error(`invalid amount: ${microInr} micro-INR, ${tokens} tokens`);
  }
};

export class RedisBudgetStore implements BudgetStore {
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  async admit(input: AdmitInput): Promise<AdmitResult> {
    const k = budgetKeys(input.teamId, input.periods);
    const now = this.now();
    const raw = (await admitScript.run(
      this.redis,
      [`rl:${input.keyId}`, k.held, k.resv, k.resvExp, k.daily, k.monthly],
      [now, input.rpm, RATE_WINDOW_MS, input.requestId, SWEEP_LIMIT],
    )) as [number, number, number, string[]?, ...string[]];
    const [allowed, used, waitMs] = raw;
    const rateLimit = {
      limit: input.rpm,
      remaining: Math.max(0, input.rpm - used),
      resetMs: Math.max(0, waitMs),
    };
    if (allowed === 0) return { allowed: false, rateLimit };
    const [heldInr, heldTok, dInr, dTok, mInr, mTok] = raw.slice(4) as string[];
    return {
      allowed: true,
      rateLimit,
      expired: raw[3] ?? [],
      usage: {
        held: { microInr: BigInt(heldInr!), tokens: Number(heldTok) },
        daily: { spentMicroInr: BigInt(dInr!), spentTokens: Number(dTok) },
        monthly: { spentMicroInr: BigInt(mInr!), spentTokens: Number(mTok) },
      },
    };
  }

  async reserve(input: ReserveInput): Promise<boolean> {
    checkAmount(input.microInr, input.tokens);
    const k = budgetKeys(input.teamId, input.periods);
    const { daily, monthly } = input.budgets;
    const ok = await reserveScript.run(
      this.redis,
      [k.held, k.resv, k.resvExp, k.daily, k.monthly],
      [
        input.requestId,
        input.microInr.toString(),
        input.tokens,
        input.expiresAtMs,
        limitArg(daily?.limitMicroInr),
        limitArg(daily?.limitTokens),
        limitArg(monthly?.limitMicroInr),
        limitArg(monthly?.limitTokens),
        TEAM_KEY_TTL_MS,
      ],
    );
    return ok === 1;
  }

  async settle(input: SettleInput): Promise<boolean> {
    checkAmount(input.microInr, input.tokens);
    const k = budgetKeys(input.teamId, input.periods);
    const done = await settleScript.run(
      this.redis,
      [`settle:${input.requestId}`, k.held, k.resv, k.resvExp, k.daily, k.monthly],
      [
        input.requestId,
        input.microInr.toString(),
        input.tokens,
        SETTLE_MARKER_TTL_MS,
        input.periods.daily.endsAtMs + PERIOD_GRACE_MS,
        input.periods.monthly.endsAtMs + PERIOD_GRACE_MS,
        TEAM_KEY_TTL_MS,
      ],
    );
    return done === 1;
  }
}
