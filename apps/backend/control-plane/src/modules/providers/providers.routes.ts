import type { Queryable, Redis } from '@tomato/db';
import { MODEL_CATALOG, type ProviderName } from '@tomato/providers';
import { Router, type Request, type Response } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import { withTimeout } from '../analytics/pipeline-health';
import { pricingRepository } from '../pricing/pricing.repository';

/** Real models only: mock models are for the load test (§17). */
const MODELS = MODEL_CATALOG.filter((m) => m.provider !== 'mock');

export type BreakerView = 'closed' | 'open' | 'half_open';

/**
 * A model's breaker as the gateway sees it (gateway resilience/breaker-store.ts,
 * SNAPSHOT_LUA): the stored state is `open` or `closed`, and an open breaker
 * whose cooldown has passed is HALF-OPEN (the next request is its probe).
 * The same rule as breaker-state.ts effectiveState; an integration test
 * checks both read the same state from the same Redis keys.
 */
export function breakerView(
  stored: string | null,
  openedAt: number,
  cooldownMs: number,
  now: number,
): BreakerView {
  if (stored !== 'open') return 'closed';
  return now >= openedAt + cooldownMs ? 'half_open' : 'open';
}

export interface ProvidersOptions {
  db: Queryable;
  redis: Redis;
  /** Providers with an API key configured (others are listed, marked not configured). */
  configured: readonly ProviderName[];
  timeoutMs?: number;
  now?: () => number;
}

/**
 * GET /api/models          the catalog the gateway routes to, with today's prices (§6.1, §7.3)
 * GET /api/providers/live  each model's circuit breaker and 429 cooldown, now (§6.8)
 * Any signed-in user: nothing here belongs to a team.
 */
export function providersRoutes(o: ProvidersOptions, access: AccessGuards): Router {
  const router = Router();
  const now = o.now ?? Date.now;
  const configured = new Set<string>(o.configured);

  router.get('/models', access.signedIn, async (_req: Request, res: Response) => {
    const prices = await pricingRepository.listAll(o.db);
    const at = new Date(now()).toISOString();
    const current = (provider: string, model: string) =>
      prices.find(
        (p) =>
          p.provider === provider &&
          p.model === model &&
          (p.effectiveFrom === '-infinity' || p.effectiveFrom <= at) &&
          (p.effectiveTo === null || p.effectiveTo > at),
      );
    res.json({
      data: MODELS.map((m) => {
        const price = current(m.provider, m.id);
        return {
          id: m.id,
          provider: m.provider,
          configured: configured.has(m.provider),
          tier: m.tier,
          preview: m.preview ?? false,
          context_window: m.contextWindow,
          max_output_tokens: m.maxOutputTokens,
          capabilities: {
            streaming: m.capabilities.streaming,
            tools: m.capabilities.tools,
            json_mode: m.capabilities.jsonMode,
            json_schema: m.capabilities.jsonSchema,
            reasoning: m.capabilities.reasoning,
          },
          timeouts: { first_token_ms: m.timeouts.firstTokenMs, total_ms: m.timeouts.totalMs },
          price: price
            ? {
                currency: 'USD',
                input_per_1m: price.inputPer1M,
                cached_input_per_1m: price.cachedInputPer1M,
                output_per_1m: price.outputPer1M,
                usd_inr_rate: price.usdInrRate,
                source: price.priceSource,
                checked_on: price.priceCheckedOn,
              }
            : null,
        };
      }),
    });
  });

  router.get('/providers/live', access.signedIn, async (_req: Request, res: Response) => {
    const t = now();
    const pipeline = o.redis.pipeline();
    for (const m of MODELS) {
      const key = `${m.provider}:${m.id}`;
      pipeline.hmget(`cb:${key}`, 'state', 'opened_at', 'cooldown_ms', 'streak');
      pipeline.zcard(`cb:${key}:all`);
      pipeline.zcard(`cb:${key}:fail`);
      pipeline.pttl(`cool:${key}`);
    }
    let results: Array<[Error | null, unknown]> | null;
    try {
      results = await withTimeout(pipeline.exec(), o.timeoutMs ?? 1_000);
    } catch {
      res.json({ at: new Date(t).toISOString(), redis: 'unreachable', data: [] });
      return;
    }
    const value = (i: number) => results?.[i]?.[1];
    res.json({
      at: new Date(t).toISOString(),
      redis: 'ok',
      data: MODELS.map((m, i) => {
        const [stored, openedAtRaw, cooldownRaw, streakRaw] = (value(i * 4) ?? []) as Array<
          string | null
        >;
        const openedAt = Number(openedAtRaw ?? 0);
        const cooldownMs = Number(cooldownRaw ?? 0);
        const state = breakerView(stored ?? null, openedAt, cooldownMs, t);
        const rateLimitedMs = Number(value(i * 4 + 3) ?? -2);
        return {
          provider: m.provider,
          model: m.id,
          configured: configured.has(m.provider),
          state,
          opened_at: state === 'closed' ? null : new Date(openedAt).toISOString(),
          /** Open: time until the breaker lets one probe through. */
          probe_in_ms: state === 'open' ? Math.max(0, openedAt + cooldownMs - t) : null,
          consecutive_failures: Number(streakRaw ?? 0),
          /** Outcomes in the breaker's sliding window (30 s, while closed). */
          window: {
            requests: Number(value(i * 4 + 1) ?? 0),
            failures: Number(value(i * 4 + 2) ?? 0),
          },
          /** A provider 429 asked us to wait: skipped until then. */
          rate_limited_for_ms: rateLimitedMs > 0 ? rateLimitedMs : null,
        };
      }),
    });
  });

  return router;
}
