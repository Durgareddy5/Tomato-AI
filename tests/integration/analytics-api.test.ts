import { newId, type TraceEvent } from '@tomato/core';
import { createPgPool, createRedis, type PgClient, type Queryable } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/backend/control-plane/src/app';
import { ConfigPublisher } from '../../apps/backend/control-plane/src/common/events/config-publisher';
import { AnalyticsRepository } from '../../apps/backend/control-plane/src/modules/analytics/analytics.repository';
import {
  PipelineHealth,
  type PipelineHealthOptions,
} from '../../apps/backend/control-plane/src/modules/analytics/pipeline-health';
import { ApiKeysService } from '../../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { TeamsService } from '../../apps/backend/control-plane/src/modules/teams/teams.service';
import { TracesRepository } from '../../apps/backend/control-plane/src/modules/traces/traces.repository';
import { writeTraceBatch } from '../../apps/backend/trace-worker/src/modules/traces/trace-store';
import { testRequestId, testUuid } from '../../apps/backend/gateway/src/test-support/test-ids';
import { hasInfra, integrationEnv } from './infra';

const ADMIN = 'integration-admin-token-0123456789abcdef';
const silent = createLogger({
  service: 'it',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

/**
 * The analytics and traces API (§10.6) over real HTTP, Postgres and Redis.
 *
 * Fixtures are written with the trace worker's own writeTraceBatch, so the
 * API reads exactly what production writes. Each test runs in ONE short
 * transaction that is rolled back (the ledger is append-only: it can only
 * be cleaned this way), and every query is scoped to this test's own team
 * or streams, so other suites' rows cannot change an answer.
 */
describe.skipIf(!hasInfra)('analytics API (real Postgres + Redis)', () => {
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-analytics',
  });
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-analytics' });
  const redisKeys: string[] = [];

  afterAll(async () => {
    await pool.end();
    if (redisKeys.length > 0) await redis.del(...redisKeys);
    await redis.quit();
  });

  /** A control plane whose repositories use `client`, inside a transaction rolled back at the end. */
  async function withApi(
    fn: (api: {
      client: PgClient;
      get: (path: string, token?: string) => Promise<Response>;
    }) => Promise<void>,
    pipeline: Partial<PipelineHealthOptions> = {},
  ) {
    const client = await pool.connect();
    let server: Server | undefined;
    try {
      await client.query('BEGIN');
      const db = client as Queryable;
      const publisher = new ConfigPublisher(redis, silent);
      const apiKeys = new ApiKeysService(
        db as never,
        'integration-test-pepper-0123456789abcdef',
        publisher,
      );
      const app = createApp({
        logger: silent,
        teams: new TeamsService(db as never, apiKeys, publisher),
        apiKeys,
        analytics: new AnalyticsRepository(db),
        traces: new TracesRepository(db),
        pipeline: new PipelineHealth({ redis, db, ...pipeline }),
        adminToken: ADMIN,
        evalHooks: { enabled: false, perMinute: 1, providers: [] },
        readinessChecks: {},
      });
      server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const get = (path: string, token = ADMIN) =>
        fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
      await fn({ client, get });
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await client.query('ROLLBACK');
      client.release();
    }
  }

  const json = async (res: Response) => {
    const body = (await res.json()) as Record<string, unknown>;
    if (res.status !== 200) throw new Error(`${res.status}: ${JSON.stringify(body)}`);
    return body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  // Two minutes ago, on a whole minute: inside every window, in an existing partition.
  const MINUTE = Math.floor(Date.now() / 60_000) * 60_000 - 2 * 60_000;
  const hex = (bytes: number) => randomBytes(bytes).toString('hex');

  const event = (team: string, n: number, over: Partial<TraceEvent> = {}): TraceEvent => ({
    v: 1,
    requestId: testRequestId(),
    traceId: hex(16),
    spanId: hex(8),
    atMs: MINUTE + n * 1_000,
    teamId: team,
    keyId: testUuid(),
    route: 'refund-agent',
    status: 'success',
    httpStatus: 200,
    stream: false,
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    fallback: false,
    attempts: [],
    skipped: [],
    usage: {
      promptTokens: 10,
      cachedTokens: 0,
      completionTokens: 20,
      reasoningTokens: 0,
      estimated: false,
    },
    latencyMs: 100,
    timings: {},
    ...over,
  });

  const ok = (ms: number) => ({
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    outcome: 'ok',
    ms,
    retry: false,
  });
  const gemini = (outcome: string, ms = 0) => ({
    provider: 'gemini',
    model: 'gemini-x',
    outcome,
    ms,
    retry: false,
  });

  /**
   * One team's traffic in one minute:
   * e1..e4 successes (100..400 ms), e3 rescued by a fallback after a gemini
   * timeout, e4 after a chaos-failed gemini; e5 a 429; e6 a 502 after a groq
   * server error and a budget-refused gemini. e1 and e2 share a trace (one
   * agent conversation).
   */
  async function seed(client: PgClient) {
    const team = testUuid();
    await client.query(`INSERT INTO platform.teams (id, name) VALUES ($1, $2)`, [
      team,
      `test-analytics-${randomUUID()}`,
    ]);
    const agentTrace = hex(16);
    const e = [
      event(team, 1, {
        traceId: agentTrace,
        latencyMs: 100,
        stream: true,
        ttftMs: 40,
        overheadMs: 10,
        attempts: [ok(90)],
      }),
      event(team, 2, { traceId: agentTrace, latencyMs: 200, overheadMs: 20, attempts: [ok(180)] }),
      event(team, 3, {
        latencyMs: 300,
        overheadMs: 30,
        fallback: true,
        attempts: [gemini('timeout', 50), ok(250)],
      }),
      event(team, 4, {
        latencyMs: 400,
        overheadMs: 40,
        fallback: true,
        chaos: ['gemini'],
        attempts: [gemini('chaos'), ok(350)],
      }),
      event(team, 5, {
        status: 'rate_limited',
        httpStatus: 429,
        latencyMs: 2,
        provider: undefined,
        model: undefined,
        usage: undefined,
      }),
      event(team, 6, {
        status: 'provider_failed',
        httpStatus: 502,
        errorCode: 'all_providers_failed',
        latencyMs: 5_000,
        provider: undefined,
        model: undefined,
        usage: undefined,
        attempts: [
          {
            provider: 'groq',
            model: 'openai/gpt-oss-20b',
            outcome: 'server',
            status: 503,
            ms: 4_900,
            retry: false,
          },
          gemini('budget'),
        ],
      }),
    ];
    await writeTraceBatch(client, e);
    return { team, e, agentTrace };
  }

  // ---------------------------------------------------------------- access ---

  it('every analytics route needs the admin token; unknown ones are 404', async () => {
    await withApi(async ({ get }) => {
      for (const path of [
        '/api/analytics/metrics',
        '/api/analytics/timeseries',
        '/api/analytics/spend',
        '/api/analytics/providers',
        '/api/analytics/pipeline',
        '/api/traces',
        '/api/traces/req_x',
      ]) {
        expect((await get(path, 'wrong-token')).status, path).toBe(401);
      }
      expect((await get('/api/analytics/nope')).status).toBe(404);
    });
  });

  it('bad parameters are 400s with the parameter named, never a database error', async () => {
    await withApi(async ({ get }) => {
      const cases: Array<[string, string]> = [
        ['/api/analytics/metrics?window=2h', 'window'],
        ['/api/analytics/metrics?group_by=key', 'group_by'],
        ['/api/analytics/metrics?team_id=not-a-uuid', 'team_id'],
        ['/api/analytics/metrics?window=1h&window=24h', 'window'], // repeated
        ['/api/analytics/spend?group_by=route', 'group_by'],
        ['/api/traces?window=1h&from=2026-12-22T00:00:00Z', 'window'],
        ['/api/traces?from=2026-10-01T00:00:00Z&to=2026-12-22T00:00:00Z', 'from'],
        ['/api/traces?from=2026-12-22T10:00:00Z&to=2026-12-22T09:00:00Z', 'from'],
        ['/api/traces?status=weird', 'status'],
        ['/api/traces?trace_id=ABC', 'trace_id'],
        ['/api/traces?limit=500', 'limit'],
        ['/api/traces?cursor=garbage', 'cursor'],
      ];
      for (const [path, param] of cases) {
        const res = await get(path);
        expect(res.status, path).toBe(400);
        const body = (await res.json()) as { error: { param?: string } };
        expect(body.error.param, path).toBe(param);
      }
    });
  });

  // --------------------------------------------------------------- metrics ---

  it('metrics: counters, rates and percentiles of one team, from the rollups', async () => {
    await withApi(async ({ client, get }) => {
      const { team } = await seed(client);
      const body = await json(await get(`/api/analytics/metrics?window=15m&team_id=${team}`));
      expect(body.group_by).toBeNull();
      expect(body.data).toHaveLength(1);
      const m = body.data[0];
      expect(m).toMatchObject({
        requests: 6,
        successes: 4,
        errors: { client_4xx: 0, rate_limited_429: 1, server_5xx: 1, client_aborted: 0 },
        error_rate: 0.3333,
        server_error_rate: 0.1667,
        fallbacks: 2,
        fallback_rate: 0.3333,
        streams: 1,
        tokens: { prompt: 40, completion: 80 },
        cache: { hits: 0, misses: 0, hit_rate: null }, // no cacheable traffic in the seed
        latency_ms: { avg: 250 }, // successes only: (100+200+300+400)/4
      });
      // Nearest rank on the merged buckets: p50 is the 2nd of 4 (200), p95 the 4th (400).
      expect(Math.abs(m.latency_ms.p50 - 200) / 200).toBeLessThan(0.0905);
      expect(Math.abs(m.latency_ms.p95 - 400) / 400).toBeLessThan(0.0905);
      expect(Math.abs(m.overhead_ms.p50 - 20) / 20).toBeLessThan(0.0905);
      expect(Math.abs(m.ttft_ms.p50 - 40) / 40).toBeLessThan(0.0905);
      // The 5 s failure is counted, not timed: p99 stays among the successes.
      expect(m.latency_ms.p99).toBeLessThan(450);
      expect(body.window.name).toBe('15m');
    });
  });

  it('metrics per group: team with its name, provider ("" shown as null), model', async () => {
    await withApi(async ({ client, get }) => {
      const { team } = await seed(client);
      const byTeam = await json(
        await get(`/api/analytics/metrics?window=1h&group_by=team&team_id=${team}`),
      );
      expect(byTeam.data).toHaveLength(1);
      expect(byTeam.data[0]).toMatchObject({ team_id: team, requests: 6 });
      expect(byTeam.data[0].team_name).toMatch(/^test-analytics-/);

      const byProvider = await json(
        await get(`/api/analytics/metrics?window=1h&group_by=provider&team_id=${team}`),
      );
      expect(
        byProvider.data.map((g: { provider: string | null; requests: number }) => [
          g.provider,
          g.requests,
        ]),
      ).toEqual([
        ['groq', 4],
        [null, 2], // the two failures: no provider served them
      ]);

      const byModel = await json(
        await get(`/api/analytics/metrics?window=1h&group_by=model&team_id=${team}&provider=groq`),
      );
      expect(byModel.data).toEqual([
        expect.objectContaining({ provider: 'groq', model: 'openai/gpt-oss-20b', requests: 4 }),
      ]);
    });
  });

  it('timeseries: one point per minute, no gaps, all traffic in its own minute', async () => {
    await withApi(async ({ client, get }) => {
      const { team } = await seed(client);
      const body = await json(await get(`/api/analytics/timeseries?window=15m&team_id=${team}`));
      const points = body.data as Array<{ t: string; requests: number }>;
      expect(points.length).toBeGreaterThanOrEqual(15);
      expect(points.length).toBeLessThanOrEqual(16);
      for (let i = 1; i < points.length; i++) {
        expect(Date.parse(points[i]!.t) - Date.parse(points[i - 1]!.t)).toBe(60_000);
      }
      const busy = points.filter((p) => p.requests > 0);
      expect(busy).toEqual([
        expect.objectContaining({ t: new Date(MINUTE).toISOString(), requests: 6 }),
      ]);
      expect(body.window.bucket_ms).toBe(60_000);
    });
  });

  // ----------------------------------------------------------------- spend ---

  it('spend comes from the ledger, exact to 16 decimals, adjustments included', async () => {
    await withApi(async ({ client, get }) => {
      const { team } = await seed(client);
      const pricing = newId();
      await client.query(
        `INSERT INTO platform.provider_pricing
           (id, provider, model, input_per_1m, output_per_1m, usd_inr_rate, usd_inr_rate_date,
            usd_inr_rate_source, price_source, price_checked_on, effective_from, effective_to)
         VALUES ($1, 'test', $2, 0.17, 0.36, 92.3532, '2026-12-21', 'RBI', 'test',
                 '2026-12-22', '2026-01-01', NULL)`,
        [pricing, `analytics-test-${newId()}`],
      );
      const ledger = (
        kind: string,
        cost: string,
        provider: string | null,
        tokens: [number, number],
      ) =>
        client.query(
          `INSERT INTO platform.usage_ledger
             (id, request_id, team_id, kind, provider, model, pricing_id, usd_inr_rate,
              prompt_tokens, completion_tokens, cost_usd, cost_inr, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, $12)`,
          [
            newId(),
            testRequestId(),
            team,
            kind,
            provider,
            provider && `${provider}-model`,
            kind === 'adjustment' ? null : pricing,
            kind === 'adjustment' ? null : '92.3532',
            tokens[0],
            tokens[1],
            cost,
            new Date(MINUTE + 10_000),
          ],
        );
      await ledger('charge', '0.0026911722480000', 'groq', [10, 20]);
      await ledger('charge', '1.0000000000000001', 'gemini', [5, 5]);
      await ledger('adjustment', '-0.0000000000000001', null, [0, 0]);

      const body = await json(await get(`/api/analytics/spend?window=1h&team_id=${team}`));
      expect(body.total).toEqual({
        cost_inr: '1.0026911722480000', // floating point would not get this exactly
        requests: 2, // adjustments are not requests
        ledger_rows: 3,
        tokens: { prompt: 15, completion: 25 },
      });
      expect(body.data).toEqual([
        expect.objectContaining({ team_id: team, cost_inr: '1.0026911722480000' }),
      ]);
      expect(body.data[0].team_name).toMatch(/^test-analytics-/);
      const busy = (body.series as Array<{ cost_inr: string }>).filter(
        (s) => s.cost_inr !== '0.0000000000000000',
      );
      expect(busy).toEqual([
        expect.objectContaining({ cost_inr: '1.0026911722480000', ledger_rows: 3 }),
      ]);

      const byKind = await json(
        await get(`/api/analytics/spend?window=1h&team_id=${team}&group_by=kind`),
      );
      expect(
        byKind.data.map((g: { kind: string; cost_inr: string }) => [g.kind, g.cost_inr]),
      ).toEqual([
        ['charge', '1.0026911722480001'],
        ['adjustment', '-0.0000000000000001'],
      ]);
    });
  });

  // ------------------------------------------------------------- providers ---

  it("providers: real error rate over calls made; chaos and budget are not the provider's fault", async () => {
    await withApi(async ({ client, get }) => {
      const { team } = await seed(client);
      const body = await json(await get(`/api/analytics/providers?window=1h&team_id=${team}`));
      expect(body.data).toEqual([
        {
          provider: 'gemini',
          model: 'gemini-x',
          attempts: 3,
          calls: 1, // only the timeout reached gemini
          ok: 0,
          failed: 1,
          error_rate: 1,
          rescued: 1, // its request (e3) still succeeded
          not_called: { chaos: 1, budget: 1, probe_busy: 0 },
          outcomes: { budget: 1, chaos: 1, timeout: 1 },
          ok_latency_ms: { p50: null, p95: null },
        },
        {
          provider: 'groq',
          model: 'openai/gpt-oss-20b',
          attempts: 5,
          calls: 5,
          ok: 4,
          failed: 1,
          error_rate: 0.2,
          rescued: 0, // e6 failed for the client too
          not_called: { chaos: 0, budget: 0, probe_busy: 0 },
          outcomes: { ok: 4, server: 1 },
          // Exact, from raw rows: 90, 180, 250, 350.
          ok_latency_ms: { p50: 215, p95: 335 },
        },
      ]);
    });
  });

  // ---------------------------------------------------------------- traces ---

  it('trace list: newest first, keyset pages with no repeat or gap, filters', async () => {
    await withApi(async ({ client, get }) => {
      const { team, e } = await seed(client);
      const ids = (body: Record<string, unknown>) =>
        (body.data as Array<{ request_id: string }>).map((r) => r.request_id);

      const page1 = await json(await get(`/api/traces?window=1h&team_id=${team}&limit=4`));
      expect(ids(page1)).toEqual([e[5], e[4], e[3], e[2]].map((x) => x!.requestId));
      expect(page1.next_cursor).toEqual(expect.any(String));
      const page2 = await json(
        await get(`/api/traces?window=1h&team_id=${team}&limit=4&cursor=${page1.next_cursor}`),
      );
      expect(ids(page2)).toEqual([e[1], e[0]].map((x) => x!.requestId));
      expect(page2.next_cursor).toBeNull();

      const successes = await json(await get(`/api/traces?team_id=${team}&status=success`));
      expect(successes.data).toHaveLength(4);
      const slow = await json(await get(`/api/traces?team_id=${team}&min_latency_ms=300`));
      expect(ids(slow)).toEqual([e[5], e[3], e[2]].map((x) => x!.requestId));
      expect(slow.data[0]).toMatchObject({
        status: 'provider_failed',
        http_status: 502,
        error_code: 'all_providers_failed',
        attempt_count: 2,
      });
    });
  });

  it('trace detail: attempts in order, the whole agent trace, its spans; unknown ids 404', async () => {
    await withApi(async ({ client, get }) => {
      const { e, agentTrace } = await seed(client);
      await client.query(
        `INSERT INTO obs.trace_spans (trace_id, span_id, created_at, name, kind, status, duration_ms)
         VALUES ($1, $2, $3, 'refund-agent turn', 'agent', 'ok', 450)`,
        [agentTrace, hex(8), new Date(MINUTE)],
      );

      const three = await json(await get(`/api/traces/${e[2]!.requestId}`));
      expect(three.trace).toMatchObject({ request_id: e[2]!.requestId, fallback_used: true });
      expect(three.attempts).toEqual([
        expect.objectContaining({ attempt_no: 1, provider: 'gemini', outcome: 'timeout' }),
        expect.objectContaining({
          attempt_no: 2,
          provider: 'groq',
          outcome: 'ok',
          duration_ms: 250,
        }),
      ]);

      const one = await json(await get(`/api/traces/${e[0]!.requestId}`));
      expect(one.trace_requests.map((r: { request_id: string }) => r.request_id)).toEqual([
        e[0]!.requestId,
        e[1]!.requestId,
      ]);
      expect(one.spans).toEqual([
        expect.objectContaining({ name: 'refund-agent turn', kind: 'agent' }),
      ]);

      // Looking up a trace id searches the whole retention by default.
      const byTrace = await json(await get(`/api/traces?trace_id=${agentTrace}`));
      expect(byTrace.data).toHaveLength(2);

      for (const id of ['req_does_not_exist', 'bad%20id', "x'or'1"]) {
        const res = await get(`/api/traces/${id}`);
        expect(res.status, id).toBe(404);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
          'trace_not_found',
        );
      }
    });
  });

  // -------------------------------------------------------------- pipeline ---

  it('pipeline: delay is the age of the oldest entry not yet in Postgres; losses are shown', async () => {
    const traceStream = `traces:test-${randomUUID()}`;
    const usageStream = `usage:test-${randomUUID()}`;
    const statsKey = `${traceStream}:stats`;
    redisKeys.push(traceStream, `${traceStream}:dead`, usageStream, statsKey);
    const now = Date.now();
    await redis.xadd(traceStream, `${now - 60_000}-0`, 'e', '{}');
    await redis.xadd(traceStream, `${now - 1_000}-0`, 'e', '{}');
    await redis.xgroup('CREATE', traceStream, 'trace-workers', '0');
    await redis.xreadgroup('GROUP', 'trace-workers', 'w1', 'COUNT', 1, 'STREAMS', traceStream, '>');
    await redis.xadd(`${traceStream}:dead`, '*', 'e', '{}', 'reason', 'test');
    await redis.hset(statsKey, 'gateway_dropped', 3);

    await withApi(
      async ({ get }) => {
        const body = await json(await get('/api/analytics/pipeline'));
        expect(body.status).toBe('delayed');
        expect(body.data_delayed_ms).toBeGreaterThanOrEqual(60_000);
        expect(body.data_delayed_ms).toBeLessThan(70_000);
        expect(body.streams.traces).toMatchObject({
          length: 2,
          dead_letters: 1,
          groups: [{ name: 'trace-workers', consumers: 1, pending: 1 }],
        });
        expect(body.streams.usage).toEqual({
          stream: usageStream,
          length: 0,
          oldest_age_ms: null,
          groups: [],
          dead_letters: 0,
        });
        expect(body.losses).toEqual({
          gateway_dropped: 3,
          worker_dropped: 0,
          worker_dead_lettered: 0,
        });
        expect(body.postgres).toEqual({
          last_trace_at: expect.toSatisfy((v: unknown) => v === null || typeof v === 'string'),
          traces_per_second: expect.any(Number),
        });

        // Caught up: the old entry written and deleted, the recent one is fine.
        await redis.xdel(traceStream, `${now - 60_000}-0`);
        expect((await json(await get('/api/analytics/pipeline'))).status).toBe('ok');
      },
      { traceStream, usageStream, statsKey },
    );
  });

  it('pipeline: an unreachable Redis is reported within the deadline, not waited for', async () => {
    const dead = createRedis({ url: 'redis://127.0.0.1:1', name: 'it-dead' });
    try {
      const health = new PipelineHealth({ redis: dead, db: pool, timeoutMs: 200 });
      const started = Date.now();
      const result = await health.check();
      expect(result.status).toBe('redis_unreachable');
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      dead.disconnect();
    }
  });
});
