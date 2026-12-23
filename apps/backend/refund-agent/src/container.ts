import { newId } from '@tomato/core';
import { createPgPool, createRedis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import { cookieSecure, type RefundAgentEnv } from './config/env';
import { Agent } from './modules/agent/agent';
import { GatewayLlm } from './modules/agent/llm-client';
import { RedisSpanPublisher } from './modules/agent/span-publisher';
import { SessionService } from './modules/auth/session.service';
import { ChatService } from './modules/chat/chat.service';
import { EligibilityTokens } from './modules/policy/eligibility-token';

/** The route the agent's gateway calls carry (X-Tomato-Route, §12.1). */
export const AGENT_ROUTE = 'refund-agent';

/** Wires real dependencies from env. */
export function createContainer(env: RefundAgentEnv, logger: Logger) {
  const pg = createPgPool({
    connectionString: env.DATABASE_URL,
    applicationName: 'refund-agent',
    logger,
  });
  // Fail fast: spans are best effort and must never queue up behind a dead Redis.
  const redis = createRedis({ url: env.REDIS_URL, name: 'refund-agent', failFast: true, logger });

  const llm = new GatewayLlm({
    gatewayUrl: env.GATEWAY_URL,
    apiKey: env.REFUND_AGENT_API_KEY,
    model: env.REFUND_AGENT_MODEL,
    prompt: { name: env.REFUND_AGENT_PROMPT, label: env.REFUND_AGENT_PROMPT_LABEL },
    route: AGENT_ROUTE,
    timeoutMs: env.REFUND_AGENT_CALL_TIMEOUT_MS,
  });
  const agent = new Agent({
    llm,
    db: pg,
    tokens: new EligibilityTokens(env.REFUND_AGENT_SECRET),
    spans: new RedisSpanPublisher(redis, logger),
    logger,
    newId,
  });
  const ttlMs = env.REFUND_SESSION_TTL_HOURS * 3_600_000;
  const sessions = new SessionService(pg, ttlMs);
  const chat = new ChatService({
    db: pg,
    agent,
    logger,
    turnTimeoutMs: env.REFUND_AGENT_TURN_TIMEOUT_MS,
    newId,
  });

  return {
    pg,
    redis,
    sessions,
    chat,
    cookie: { secure: cookieSecure(env), ttlMs },
    // Redis is not a readiness check: without it only spans are lost.
    readinessChecks: { postgres: () => pg.query('SELECT 1') },
    async close() {
      await Promise.allSettled([pg.end(), redis.quit()]);
    },
  };
}
