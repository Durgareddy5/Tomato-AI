/**
 * Phase 8 against real Postgres (pgvector) and Redis (§9, §13.3):
 * the cache store, the cache admin API, what the gateway reads back from
 * it, and the trace columns.
 *
 * Teams are created with random names and left in place, like the other
 * suites' teams; every cache row they own is deleted at the end.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { hashApiKey, newId, type TraceEvent } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import { createPgPool, createRedis, type PgClient } from '@tomato/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp as createControlPlane } from '../../apps/backend/control-plane/src/app';
import { ConfigPublisher } from '../../apps/backend/control-plane/src/common/events/config-publisher';
import { AnalyticsRepository } from '../../apps/backend/control-plane/src/modules/analytics/analytics.repository';
import { PipelineHealth } from '../../apps/backend/control-plane/src/modules/analytics/pipeline-health';
import { ApiKeysService } from '../../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { TeamsService } from '../../apps/backend/control-plane/src/modules/teams/teams.service';
import { TracesRepository } from '../../apps/backend/control-plane/src/modules/traces/traces.repository';
import {
  exactRedisKey,
  RedisPgCacheStore,
  type NewEntry,
} from '../../apps/backend/gateway/src/cache/cache-store';
import { PgApiKeyRepository } from '../../apps/backend/gateway/src/modules/auth/api-key.repository';
import { axis, near } from '../../apps/backend/gateway/src/test-support/fake-embedder';
import { testRequestId, testUuid } from '../../apps/backend/gateway/src/test-support/test-ids';
import { TraceMaintenance } from '../../apps/backend/trace-worker/src/modules/traces/trace-maintenance';
import { TracePartitions } from '../../apps/backend/trace-worker/src/modules/traces/trace-partitions';
import { writeTraceBatch } from '../../apps/backend/trace-worker/src/modules/traces/trace-store';
import { hasInfra, integrationEnv } from './infra';

const PEPPER = 'integration-test-pepper-0123456789abcdef';
const ADMIN = 'integration-admin-token-0123456789abcdef';
const silent = createLogger({
  service: 'it',
  level: 'warn',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

describe.skipIf(!hasInfra)('Phase 8: semantic cache (real Postgres + Redis)', () => {
  const pg = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-cache',
  });
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-cache' });
  const store = new RedisPgCacheStore(redis, pg);
  const publisher = new ConfigPublisher(redis, silent);
  const apiKeys = new ApiKeysService(pg, PEPPER, publisher);
  const teams = new TeamsService(pg, apiKeys, publisher);
  const keyRepo = new PgApiKeyRepository(pg);
  const teamIds: string[] = [];
  const redisKeys: string[] = [];
  let cp: { server: Server; url: string };

  beforeAll(async () => {
    const app = createControlPlane({
      logger: silent,
      teams,
      apiKeys,
      analytics: new AnalyticsRepository(pg),
      traces: new TracesRepository(pg),
      pipeline: new PipelineHealth({ redis, db: pg }),
      adminToken: ADMIN,
      readinessChecks: {},
      evalHooks: { enabled: false, perMinute: 1000, providers: [] },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cp = { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  });

  afterAll(async () => {
    cp.server.closeAllConnections();
    cp.server.close();
    if (teamIds.length) {
      await pg.query('DELETE FROM platform.semantic_cache WHERE team_id = ANY($1)', [teamIds]);
    }
    if (redisKeys.length) await redis.del(...redisKeys);
    await redis.quit();
    await pg.end();
  });

  async function newTeam() {
    const { team, issued } = await teams.createTeam({ name: `it-cache-${randomUUID()}` }, 'it');
    teamIds.push(team.id);
    return { teamId: team.id, rawKey: issued.rawKey };
  }

  const bytes = () =>
    Buffer.from(randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''), 'hex');
  const entry = (teamId: string, over: Partial<NewEntry> = {}): NewEntry => {
    const e: NewEntry = {
      id: newId(),
      teamId,
      scope: 'team',
      userHash: undefined,
      fingerprint: bytes(),
      exactKey: bytes(),
      queryText: 'What are your delivery hours on weekdays?',
      embedding: axis(0),
      content: 'We deliver every day from 8am to 10pm.',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      completionTokens: 11,
      createdAtMs: Date.now(),
      ttlSeconds: 3600,
      ...over,
    };
    redisKeys.push(exactRedisKey(e.exactKey));
    return e;
  };

  describe('RedisPgCacheStore', () => {
    it('stores once per exact key, in Postgres and Redis (with the TTL)', async () => {
      const { teamId } = await newTeam();
      const e = entry(teamId);
      expect(await store.put(e)).toBe(true);
      expect(await store.put({ ...e, id: newId(), content: 'other' })).toBe(false);

      expect(await store.exact(e.exactKey)).toEqual({
        id: e.id,
        content: e.content,
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        completionTokens: 11,
      });
      const ttl = await redis.ttl(exactRedisKey(e.exactKey));
      expect(ttl).toBeGreaterThan(3590);
      expect(ttl).toBeLessThanOrEqual(3600);

      const { rows } = await pg.query(
        `SELECT scope, octet_length(fingerprint) AS fp, vector_dims(embedding) AS dims,
                expires_at - created_at AS ttl, hits
           FROM platform.semantic_cache WHERE id = $1`,
        [e.id],
      );
      expect(rows[0]).toMatchObject({ scope: 'team', fp: 32, dims: 768, hits: 0 });
    });

    it('searches by exact cosine within the team and fingerprint, exact key first', async () => {
      const { teamId } = await newTeam();
      const fingerprint = bytes();
      const close = entry(teamId, {
        fingerprint,
        embedding: near(0, 0.97),
        queryText: 'close one here',
      });
      const far = entry(teamId, {
        fingerprint,
        embedding: near(0, 0.5),
        queryText: 'far one here',
      });
      const same = entry(teamId, { fingerprint, embedding: undefined, queryText: 'the exact one' });
      for (const e of [close, far, same]) await store.put(e);

      const found = await store.search({
        teamId,
        fingerprint,
        exactKey: same.exactKey,
        vector: axis(0),
        limit: 5,
      });
      expect(found.map((c) => [c.queryText, c.exact])).toEqual([
        ['the exact one', true],
        ['close one here', false],
        ['far one here', false],
      ]);
      expect(found[0]!.similarity).toBeUndefined(); // no vector stored
      expect(found[1]!.similarity).toBeCloseTo(0.97, 5);
      expect(found[2]!.similarity).toBeCloseTo(0.5, 5);
      expect(found[1]).toMatchObject({ provider: 'groq', completionTokens: 11 });

      // no query vector: only the exact entry can be found
      const exactOnly = await store.search({
        teamId,
        fingerprint,
        exactKey: same.exactKey,
        vector: undefined,
        limit: 5,
      });
      expect(exactOnly.map((c) => c.queryText)).toEqual(['the exact one']);
    });

    it('never returns another team’s, another fingerprint’s, or an expired entry', async () => {
      const a = await newTeam();
      const b = await newTeam();
      const fingerprint = bytes();
      await store.put(entry(b.teamId, { fingerprint }));
      await store.put(entry(a.teamId, { fingerprint: bytes() }));
      await store.put(
        entry(a.teamId, { fingerprint, createdAtMs: Date.now() - 120_000, ttlSeconds: 60 }),
      );
      const found = await store.search({
        teamId: a.teamId,
        fingerprint,
        exactKey: bytes(),
        vector: axis(0),
        limit: 5,
      });
      expect(found).toEqual([]);
    });

    it('counts hits', async () => {
      const { teamId } = await newTeam();
      const e = entry(teamId);
      await store.put(e);
      await store.recordHit(e.id);
      await store.recordHit(e.id);
      const { rows } = await pg.query('SELECT hits FROM platform.semantic_cache WHERE id = $1', [
        e.id,
      ]);
      expect(rows[0].hits).toBe(2);
    });

    it('the table refuses a user-scope entry without a user hash, and a bad vector size', async () => {
      const { teamId } = await newTeam();
      await expect(store.put(entry(teamId, { scope: 'user' }))).rejects.toMatchObject({
        code: '23514',
      });
      await expect(
        store.put(entry(teamId, { embedding: new Float32Array(3).fill(0.5) })),
      ).rejects.toMatchObject({ code: '22000' });
    });

    it('maintenance deletes expired entries only', async () => {
      const { teamId } = await newTeam();
      const live = entry(teamId);
      const old = entry(teamId, { createdAtMs: Date.now() - 120_000, ttlSeconds: 60 });
      await store.put(live);
      await store.put(old);
      const maintenance = new TraceMaintenance({
        db: pg,
        partitions: new TracePartitions(pg),
        logger: silent,
        traceRetentionDays: 30,
        rollupRetentionDays: 400,
      });
      const result = await maintenance.runOnce();
      expect(result.cacheEntriesDeleted).toBeGreaterThanOrEqual(1);
      const { rows } = await pg.query('SELECT id FROM platform.semantic_cache WHERE id = ANY($1)', [
        [live.id, old.id],
      ]);
      expect(rows.map((r) => r.id)).toEqual([live.id]);
    });
  });

  describe('cache admin API', () => {
    const api = (method: string, path: string, body?: unknown, token = ADMIN) =>
      fetch(`${cp.url}/api${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token && { authorization: `Bearer ${token}` }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    /** The response shapes these tests read. */
    interface Body {
      rules: unknown[];
      error: { code: string; type: string };
    }
    const json = async (res: Response) => (await res.json()) as Body;
    const version = async (teamId: string) =>
      (
        await pg.query(
          `SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS v
             FROM platform.team_policies WHERE team_id = $1`,
          [teamId],
        )
      ).rows[0].v as string;

    it('GET: the defaults, and no route is cached', async () => {
      const { teamId } = await newTeam();
      const res = await api('GET', `/teams/${teamId}/cache`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ enabled: true, threshold: 0.95, ttl_s: 3600, rules: [] });
    });

    it('rules and defaults round-trip, each change is audited and moves the version', async () => {
      const { teamId, rawKey } = await newTeam();
      const v0 = await version(teamId);

      let res = await api('PUT', `/teams/${teamId}/cache/rules/*`, { scope: 'team' });
      expect(res.status).toBe(200);
      const v1 = await version(teamId);
      expect(v1).not.toBe(v0);

      res = await api('PUT', `/teams/${teamId}/cache/rules/refund-agent`, {
        scope: 'user',
        threshold: 0.97,
        ttl_s: 600,
      });
      expect(res.status).toBe(200);
      res = await api('PATCH', `/teams/${teamId}/cache`, { threshold: 0.93, ttl_s: 7200 });
      expect(await res.json()).toEqual({
        enabled: true,
        threshold: 0.93,
        ttl_s: 7200,
        rules: [
          { route: '*', scope: 'team', threshold: null, ttl_s: null },
          { route: 'refund-agent', scope: 'user', threshold: 0.97, ttl_s: 600 },
        ],
      });

      // a rule replaced as a whole: omitted fields go back to the team default
      res = await api('PUT', `/teams/${teamId}/cache/rules/refund-agent`, { scope: 'none' });
      expect((await json(res)).rules[1]).toEqual({
        route: 'refund-agent',
        scope: 'none',
        threshold: null,
        ttl_s: null,
      });

      // the gateway reads the same policy, with the new version
      const record = await keyRepo.findByHash(hashApiKey(rawKey, PEPPER));
      expect(record?.cache).toEqual({
        enabled: true,
        defaultThreshold: 0.93,
        defaultTtlSeconds: 7200,
        version: await version(teamId),
        rules: [
          { route: '*', scope: 'team', threshold: null, ttlSeconds: null },
          { route: 'refund-agent', scope: 'none', threshold: null, ttlSeconds: null },
        ],
      });

      res = await api('DELETE', `/teams/${teamId}/cache/rules/refund-agent`);
      expect((await json(res)).rules).toEqual([
        { route: '*', scope: 'team', threshold: null, ttl_s: null },
      ]);
      res = await api('DELETE', `/teams/${teamId}/cache/rules/refund-agent`);
      expect(res.status).toBe(404);
      expect((await json(res)).error.code).toBe('cache_rule_not_found');

      const audit = await pg.query(
        `SELECT action, before, after FROM platform.audit_logs
          WHERE team_id = $1 AND action LIKE 'cache.%' ORDER BY at`,
        [teamId],
      );
      expect(audit.rows.map((r) => r.action)).toEqual([
        'cache.rule.put',
        'cache.rule.put',
        'cache.update',
        'cache.rule.put',
        'cache.rule.delete',
      ]);
      expect(audit.rows[2].before).toMatchObject({ threshold: 0.95, ttl_s: 3600 });
      expect(audit.rows[2].after).toMatchObject({ threshold: 0.93, ttl_s: 7200 });
    });

    it('purge deletes the team’s entries (only) and moves the version', async () => {
      const a = await newTeam();
      const b = await newTeam();
      await store.put(entry(a.teamId));
      await store.put(entry(a.teamId));
      const kept = entry(b.teamId);
      await store.put(kept);
      const before = await version(a.teamId);

      const res = await api('POST', `/teams/${a.teamId}/cache/purge`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: 2 });
      expect(await version(a.teamId)).not.toBe(before);
      const left = await pg.query(
        'SELECT team_id FROM platform.semantic_cache WHERE team_id = ANY($1)',
        [[a.teamId, b.teamId]],
      );
      expect(left.rows.map((r) => r.team_id)).toEqual([b.teamId]);
      const audit = await pg.query(
        `SELECT after FROM platform.audit_logs WHERE team_id = $1 AND action = 'cache.purge'`,
        [a.teamId],
      );
      expect(audit.rows[0].after).toMatchObject({ purged_entries: 2 });
    });

    it.each([
      ['PATCH', 'cache', { threshold: 0.8 }],
      ['PATCH', 'cache', { threshold: 1.1 }],
      ['PATCH', 'cache', { ttl_s: 30 }],
      ['PATCH', 'cache', { ttl_s: 604_801 }],
      ['PATCH', 'cache', {}],
      ['PATCH', 'cache', { scope: 'team' }],
      ['PUT', 'cache/rules/*', { scope: 'everyone' }],
      ['PUT', 'cache/rules/*', {}],
      ['PUT', 'cache/rules/*', { scope: 'team', threshold: 0.5 }],
      ['PUT', 'cache/rules/*', { scope: 'team', extra: true }],
    ])('%s %s %j: 400', async (method, path, body) => {
      const { teamId } = await newTeam();
      const res = await api(method, `/teams/${teamId}/${path}`, body);
      expect(res.status).toBe(400);
      expect((await json(res)).error.type).toBe('invalid_request_error');
    });

    it('a route outside the pattern, an unknown team, or a bad id: 404', async () => {
      const { teamId } = await newTeam();
      expect(
        (
          await api('PUT', `/teams/${teamId}/cache/rules/${encodeURIComponent('bad route!')}`, {
            scope: 'team',
          })
        ).status,
      ).toBe(404);
      expect(
        (await api('PUT', `/teams/${teamId}/cache/rules/${'x'.repeat(65)}`, { scope: 'team' }))
          .status,
      ).toBe(404);
      expect((await api('GET', `/teams/${randomUUID()}/cache`)).status).toBe(404);
      expect((await api('PATCH', `/teams/${randomUUID()}/cache`, { enabled: false })).status).toBe(
        404,
      );
      expect((await api('GET', '/teams/not-a-uuid/cache')).status).toBe(404);
    });

    it('needs the admin token', async () => {
      const { teamId } = await newTeam();
      expect((await api('GET', `/teams/${teamId}/cache`, undefined, '')).status).toBe(401);
      expect((await api('POST', `/teams/${teamId}/cache/purge`, undefined, 'wrong')).status).toBe(
        401,
      );
    });
  });

  describe('trace columns (migration 010)', () => {
    async function inRollback(fn: (db: PgClient) => Promise<void>) {
      const db = await pg.connect();
      try {
        await db.query('BEGIN');
        await fn(db);
      } finally {
        await db.query('ROLLBACK');
        db.release();
      }
    }
    const event = (over: Partial<TraceEvent>): TraceEvent => ({
      v: 1,
      requestId: testRequestId(),
      traceId: randomUUID().replaceAll('-', ''),
      spanId: randomUUID().replaceAll('-', '').slice(0, 16),
      atMs: Date.now(),
      teamId: testUuid(),
      keyId: testUuid(),
      status: 'success',
      httpStatus: 200,
      stream: false,
      fallback: false,
      attempts: [],
      skipped: [],
      latencyMs: 3,
      timings: {},
      ...over,
    });

    it('stores what the cache, the topic check and the embedding did; rollups count hits', async () => {
      await inRollback(async (db) => {
        const teamId = testUuid();
        const hit = event({
          teamId,
          cache: { decision: 'hit', layer: 'semantic', similarity: 0.9712, semantic: 'searched' },
          guardrails: { topicCheck: 'semantic', topicSimilarity: 0.4321 },
          embedding: { tokens: 20, costInr: '0.0003694128000000' },
        });
        const miss = event({
          teamId,
          cache: {
            decision: 'miss',
            semantic: 'short_query',
            write: 'rejected',
            writeReason: 'entities',
          },
        });
        const bypass = event({ teamId, cache: { decision: 'bypass', reason: 'temperature' } });
        await writeTraceBatch(db, [hit, miss, bypass]);

        const { rows } = await db.query(
          `SELECT request_id, cache_decision, cache_reason, cache_layer, cache_similarity, cache_semantic,
                  cache_write, cache_write_reason, topic_check, topic_similarity,
                  embedding_tokens, embedding_cost_inr::text AS embedding_cost_inr
             FROM obs.traces WHERE request_id = ANY($1)`,
          [[hit.requestId, miss.requestId, bypass.requestId]],
        );
        const byId = new Map(rows.map((r) => [r.request_id, r]));
        expect(byId.get(hit.requestId)).toMatchObject({
          cache_decision: 'hit',
          cache_layer: 'semantic',
          cache_semantic: 'searched',
          topic_check: 'semantic',
          embedding_tokens: 20,
          embedding_cost_inr: '0.0003694128000000',
        });
        expect(byId.get(hit.requestId).cache_similarity).toBeCloseTo(0.9712, 4);
        expect(byId.get(hit.requestId).topic_similarity).toBeCloseTo(0.4321, 4);
        expect(byId.get(miss.requestId)).toMatchObject({
          cache_decision: 'miss',
          cache_semantic: 'short_query',
          cache_write: 'rejected',
          cache_write_reason: 'entities',
          embedding_tokens: null,
        });
        expect(byId.get(bypass.requestId)).toMatchObject({
          cache_decision: 'bypass',
          cache_reason: 'temperature',
        });

        const rollup = await db.query(
          `SELECT sum(cache_hits)::int AS hits, sum(cache_misses)::int AS misses,
                  sum(cost_inr)::text AS cost
             FROM obs.metrics_rollup_1m WHERE team_id = $1`,
          [teamId],
        );
        expect(rollup.rows[0]).toEqual({ hits: 1, misses: 1, cost: '0.0003694128000000' });
      });
    });
  });
});
