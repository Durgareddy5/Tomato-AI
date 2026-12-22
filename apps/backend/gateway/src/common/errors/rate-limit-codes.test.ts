import { Errors } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProvidersRateLimitedError } from '../../resilience/failover';
import { errorHandler } from '../middlewares/error-handler';
import { requestContext } from '../middlewares/request-context';

/**
 * Three different 429s must stay distinguishable to clients (§6.3, §7):
 * - rate_limit_exceeded: the team's own requests-per-minute limit,
 * - budget_exceeded: the team's own spending limit,
 * - providers_rate_limited: our upstream providers are at capacity.
 *
 * Runs through the real error handler over real HTTP. The team limiter
 * and budget check themselves arrive in Phase 4, which adds the end-to-end
 * version of this test.
 */
const silent = createLogger({
  service: 'test',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

let baseUrl: string;
let close: () => void;

beforeAll(async () => {
  const app = express();
  app.use(requestContext(silent));
  app.get('/own-rpm', () => {
    throw Errors.rateLimited('Rate limit exceeded for this API key.', 30);
  });
  app.get('/own-budget', () => {
    throw Errors.budgetExceeded();
  });
  app.get('/providers', () => {
    throw new ProvidersRateLimitedError([], [], 2_000, 'provider');
  });
  app.use(errorHandler(silent));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

async function get(path: string) {
  const res = await fetch(`${baseUrl}${path}`);
  const { error } = (await res.json()) as { error: { code: string; message: string } };
  return { status: res.status, retryAfter: res.headers.get('retry-after'), error };
}

describe('429 codes stay separate', () => {
  it('team over its own RPM -> rate_limit_exceeded with its own Retry-After', async () => {
    const r = await get('/own-rpm');
    expect(r).toMatchObject({ status: 429, retryAfter: '30' });
    expect(r.error.code).toBe('rate_limit_exceeded');
    expect(r.error.message).not.toMatch(/provider/i);
  });

  it('team over its own budget -> budget_exceeded', async () => {
    const r = await get('/own-budget');
    expect(r.status).toBe(429);
    expect(r.error.code).toBe('budget_exceeded');
  });

  it('providers at capacity -> providers_rate_limited, saying it is not the team limit', async () => {
    const r = await get('/providers');
    expect(r).toMatchObject({ status: 429, retryAfter: '2' });
    expect(r.error.code).toBe('providers_rate_limited');
    expect(r.error.message).toMatch(/not your team's rate limit or budget/);
  });
});
