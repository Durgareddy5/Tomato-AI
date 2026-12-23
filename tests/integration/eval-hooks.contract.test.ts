/**
 * Contract + integration tests for Phase 2 (§16, §5.2), against real
 * Postgres and Redis and real HTTP: control plane, gateway and mock LLM.
 *
 * The contract strings are written here as LITERALS on purpose. If someone
 * renames a path or field in code (even in CONTRACT), these tests fail.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hashApiKey, newId } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import { createPgPool, createRedis } from '@tomato/db';
import {
  InMemoryThoughtSignatureStore,
  ProviderRegistry,
  createMockLlmServer,
} from '@tomato/providers';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp as createControlPlane } from '../../apps/backend/control-plane/src/app';
import { ConfigPublisher } from '../../apps/backend/control-plane/src/common/events/config-publisher';
import { ApiKeysService } from '../../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { TeamsService } from '../../apps/backend/control-plane/src/modules/teams/teams.service';
import { AnalyticsRepository } from '../../apps/backend/control-plane/src/modules/analytics/analytics.repository';
import { PipelineHealth } from '../../apps/backend/control-plane/src/modules/analytics/pipeline-health';
import { TracesRepository } from '../../apps/backend/control-plane/src/modules/traces/traces.repository';
import { createApp as createGateway } from '../../apps/backend/gateway/src/app';
import { RedisBudgetStore } from '../../apps/backend/gateway/src/billing/budget-store';
import { ConfigSubscriber } from '../../apps/backend/gateway/src/config/config-subscriber';
import { PgApiKeyRepository } from '../../apps/backend/gateway/src/modules/auth/api-key.repository';
import { AuthService } from '../../apps/backend/gateway/src/modules/auth/auth.service';
import {
  createTestGuardrails,
  createTestRouting,
} from '../../apps/backend/gateway/src/test-support/test-gateway';
import { hasInfra, integrationEnv } from './infra';

const PEPPER = 'integration-test-pepper-0123456789abcdef';
const ADMIN = 'integration-admin-token-0123456789abcdef';
const silent = createLogger({
  service: 'it',
  level: 'warn',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

async function listen(app: { listen: (port: number, host: string) => Server }) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe.skipIf(!hasInfra)('Phase 2: eval hooks, admin API, instant revocation', () => {
  const pg = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it',
  });
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it' });
  const usageStream = `usage:test-${randomUUID()}`;
  const mock = createMockLlmServer({ firstTokenMs: 1, tokenDelayMs: 0, tokens: 5 });
  let registry: ProviderRegistry;
  let auth: AuthService;
  let subscriber: ConfigSubscriber;
  let cp: { server: Server; url: string };
  let cpDisabled: { server: Server; url: string };
  let gw: { server: Server; url: string };

  beforeAll(async () => {
    const publisher = new ConfigPublisher(redis, silent);
    const apiKeys = new ApiKeysService(pg, PEPPER, publisher);
    const teams = new TeamsService(pg, apiKeys, publisher);
    const base = {
      logger: silent,
      teams,
      apiKeys,
      analytics: new AnalyticsRepository(pg),
      traces: new TracesRepository(pg),
      pipeline: new PipelineHealth({ redis, db: pg }),
      adminToken: ADMIN,
      readinessChecks: {},
    };
    cp = await listen(
      createControlPlane({
        ...base,
        evalHooks: { enabled: true, perMinute: 1000, providers: ['gemini', 'groq'] },
      }),
    );
    cpDisabled = await listen(
      createControlPlane({
        ...base,
        evalHooks: { enabled: false, perMinute: 1000, providers: [] },
      }),
    );

    registry = new ProviderRegistry({
      mockBaseUrl: await mock.listen(),
      signatureStore: new InMemoryThoughtSignatureStore(),
    });
    auth = new AuthService(new PgApiKeyRepository(pg), { pepper: PEPPER });
    // Routing over mock models only: this suite is about keys, not routing.
    const routing = await createTestRouting(registry);
    subscriber = new ConfigSubscriber(
      integrationEnv.redisUrl ?? '',
      auth,
      routing.policies,
      silent,
    );
    await subscriber.start();
    gw = await listen(
      createGateway({
        logger: silent,
        ...createTestGuardrails(silent),
        authService: auth,
        chatService: routing.chatService,
        // Its own usage stream: test traffic must never reach the real ledger.
        budgetStore: new RedisBudgetStore(redis, Date.now, usageStream),
        routingHeaders: routing.routingHeaders,
        registry,
        readinessChecks: {},
      }),
    );
  });

  afterAll(async () => {
    for (const s of [cp, cpDisabled, gw]) {
      s.server.closeAllConnections();
      s.server.close();
    }
    await subscriber.close();
    await registry.close();
    await mock.close();
    await redis.del(usageStream);
    await redis.quit();
    await pg.end();
  });

  const createEvalTeam = (body?: unknown) =>
    fetch(`${cp.url}/api/eval/team`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });

  const chat = (key: string, model = 'auto') =>
    fetch(`${gw.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    });

  const admin = (path: string, init: RequestInit = {}) =>
    fetch(`${cp.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'application/json',
        ...init.headers,
      },
    });

  describe('POST /api/eval/team (exact contract)', () => {
    it('with no body: 201 and a body that is exactly {"api_key"}', async () => {
      const res = await createEvalTeam();
      expect(res.status).toBe(201);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(['api_key']);
      expect(body.api_key).toMatch(/^tk_live_[A-Za-z0-9_-]{43}$/);
    });

    it('the returned key works on the gateway at once, and "auto" routes', async () => {
      const { api_key } = (await (await createEvalTeam({})).json()) as { api_key: string };
      const res = await chat(api_key, 'auto');
      expect(res.status).toBe(200);
      expect(((await res.json()) as { object: string }).object).toBe('chat.completion');
      expect((await chat(api_key, 'some-model-we-do-not-know')).status).toBe(200);
    });

    it('stores rpm, budget_inr and blocked_topics exactly', async () => {
      const res = await createEvalTeam({
        rpm: 7,
        budget_inr: 12.5,
        blocked_topics: ['crypto trading', 'crypto trading', 'competitor pricing'],
      });
      expect(res.status).toBe(201);
      const teamId = res.headers.get('x-tomato-team-id');
      const detail = (await (await admin(`/api/teams/${teamId}`)).json()) as {
        keys: Array<{ rpm: number }>;
        budgets: Array<{ period: string; limit_inr: string }>;
        blocked_topics: string[];
      };
      expect(detail.keys[0]?.rpm).toBe(7);
      expect(detail.budgets).toEqual([
        { period: 'monthly', limit_inr: '12.5000', limit_tokens: null, warn_pct: 80 },
      ]);
      expect(detail.blocked_topics).toEqual(['competitor pricing', 'crypto trading']); // deduped

      const audit = await pg.query(
        // Both rows come from one transaction, so `at` (now() = transaction
        // start) ties; the UUID v7 id breaks the tie in insertion order.
        `SELECT action FROM platform.audit_logs WHERE team_id = $1 ORDER BY at, id`,
        [teamId],
      );
      expect(audit.rows.map((r) => r.action)).toEqual(['team.create', 'api_key.create']);
    });

    it('turns the semantic cache on for every route, team scope, team defaults (§9.1)', async () => {
      const res = await createEvalTeam({});
      const teamId = res.headers.get('x-tomato-team-id');
      const cache = (await (await admin(`/api/teams/${teamId}/cache`)).json()) as {
        enabled: boolean;
        rules: unknown[];
      };
      expect(cache.enabled).toBe(true);
      expect(cache.rules).toEqual([{ route: '*', scope: 'team', threshold: null, ttl_s: null }]);
      const audit = await pg.query(
        `SELECT after FROM platform.audit_logs WHERE team_id = $1 AND action = 'team.create'`,
        [teamId],
      );
      expect(audit.rows[0]?.after.cache_rule).toEqual({ route: '*', scope: 'team' });
    });

    it('the gateway reads the budget limits with the key, exactly (Phase 4)', async () => {
      const res = await createEvalTeam({ budget_inr: 0.1 });
      const { api_key } = (await res.json()) as { api_key: string };
      const teamId = res.headers.get('x-tomato-team-id')!;
      const repo = new PgApiKeyRepository(pg);
      const before = await repo.findByHash(hashApiKey(api_key, PEPPER));
      expect(before?.budgets).toEqual({
        daily: null,
        monthly: { limitMicroInr: 100_000n, limitTokens: null, warnPct: 80 },
      });

      await pg.query(
        `INSERT INTO platform.budgets (id, team_id, period, limit_inr, limit_tokens, warn_pct)
         VALUES ($1, $2, 'daily', NULL, 5000, 90)`,
        [newId(), teamId],
      );
      const after = await repo.findByHash(hashApiKey(api_key, PEPPER));
      expect(after?.budgets).toEqual({
        daily: { limitMicroInr: null, limitTokens: 5000, warnPct: 90 },
        monthly: { limitMicroInr: 100_000n, limitTokens: null, warnPct: 80 },
      });
    });

    it('the gateway reads the guardrail policy and blocked topics with the key (Phase 7)', async () => {
      const res = await createEvalTeam({
        blocked_topics: ['crypto trading', 'competitor pricing'],
      });
      const { api_key } = (await res.json()) as { api_key: string };
      const teamId = res.headers.get('x-tomato-team-id')!;
      const repo = new PgApiKeyRepository(pg);
      const find = () => repo.findByHash(hashApiKey(api_key, PEPPER));

      // A new team gets the table defaults; topics come back sorted.
      expect((await find())?.guardrails).toEqual({
        piiMode: 'restore',
        piiTtlSeconds: 86_400,
        storePrompts: true,
        blockedTopics: ['competitor pricing', 'crypto trading'],
      });

      await pg.query(
        `UPDATE platform.team_policies SET pii_mode = 'mask', pii_ttl_s = 600, store_prompts = false
          WHERE team_id = $1`,
        [teamId],
      );
      expect((await find())?.guardrails).toEqual({
        piiMode: 'mask',
        piiTtlSeconds: 600,
        storePrompts: false,
        blockedTopics: ['competitor pricing', 'crypto trading'],
      });

      // The database refuses what the API would refuse.
      for (const bad of [`pii_mode = 'off'`, 'pii_ttl_s = 59', 'pii_ttl_s = 604801']) {
        await expect(
          pg.query(`UPDATE platform.team_policies SET ${bad} WHERE team_id = $1`, [teamId]),
        ).rejects.toMatchObject({ code: '23514' }); // check_violation
      }

      // No policy row at all (its topics go with it): the defaults, not an error.
      await pg.query(`DELETE FROM platform.team_policies WHERE team_id = $1`, [teamId]);
      expect((await find())?.guardrails).toEqual({
        piiMode: 'restore',
        piiTtlSeconds: 86_400,
        storePrompts: true,
        blockedTopics: [],
      });
    });

    it('treats null as not set and ignores unknown fields', async () => {
      const res = await createEvalTeam({
        rpm: null,
        budget_inr: null,
        blocked_topics: null,
        extra: 1,
      });
      expect(res.status).toBe(201);
    });

    it.each([
      [{ rpm: 0 }, 'rpm'],
      [{ rpm: 1.5 }, 'rpm'],
      [{ budget_inr: -1 }, 'budget_inr'],
      [{ budget_inr: '10' }, 'budget_inr'],
      [{ blocked_topics: 'crypto' }, 'blocked_topics'],
      [{ blocked_topics: [''] }, 'blocked_topics[0]'],
    ])('rejects %j with 400 (param %s)', async (body, param) => {
      const res = await createEvalTeam(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { param: string } }).error.param).toBe(param);
    });

    it('is atomic: a failure leaves no half-created team', async () => {
      // Only the hook's own teams: other suites create teams in parallel.
      const count = `SELECT count(*)::int AS n FROM platform.teams WHERE name ~ '^eval-[0-9a-f]{12}$'`;
      const before = await pg.query(count);
      // 101 topics exceeds the limit -> rejected before any write
      await createEvalTeam({ blocked_topics: Array.from({ length: 101 }, (_, i) => `t${i}`) });
      const after = await pg.query(count);
      expect(after.rows[0].n).toBe(before.rows[0].n);
    });
  });

  describe('GET /api/eval/providers (exact contract)', () => {
    it('returns exactly {"providers": [...]} with real providers only', async () => {
      const res = await fetch(`${cp.url}/api/eval/providers`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(['providers']);
      expect(body.providers).toEqual(['gemini', 'groq']);
      expect(body.providers).not.toContain('mock');
    });
  });

  it('hooks are 404 (not 401) when ENABLE_EVAL_HOOKS is off', async () => {
    expect((await fetch(`${cpDisabled.url}/api/eval/team`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${cpDisabled.url}/api/eval/providers`)).status).toBe(404);
  });

  describe('admin API', () => {
    it('requires the admin token', async () => {
      expect((await fetch(`${cp.url}/api/teams`)).status).toBe(401);
      expect(
        (await fetch(`${cp.url}/api/teams`, { headers: { authorization: 'Bearer wrong' } })).status,
      ).toBe(401);
      expect((await admin('/api/teams')).status).toBe(200);
    });

    it('invalid ids are 404, not database errors', async () => {
      expect((await admin('/api/teams/not-a-uuid')).status).toBe(404);
      expect((await admin('/api/teams/01a29b75-0000-7000-8000-000000000000')).status).toBe(404);
    });

    it('duplicate team names are a 400 team_exists', async () => {
      const name = `dup-${Date.now()}`;
      await admin('/api/teams', { method: 'POST', body: JSON.stringify({ name }) });
      const res = await admin('/api/teams', { method: 'POST', body: JSON.stringify({ name }) });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('team_exists');
    });
  });

  describe('instant propagation to the gateway (config:changed)', () => {
    async function waitForStatus(key: string, status: number) {
      const started = performance.now();
      for (let i = 0; i < 100; i++) {
        if ((await chat(key, 'mock-fast')).status === status) return performance.now() - started;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`gateway never returned ${status}`);
    }

    it('a revoked key stops working at once, though it was cached', async () => {
      const res = await createEvalTeam();
      const teamId = res.headers.get('x-tomato-team-id');
      const { api_key } = (await res.json()) as { api_key: string };
      expect((await chat(api_key, 'mock-fast')).status).toBe(200); // now cached in the gateway

      const detail = (await (await admin(`/api/teams/${teamId}`)).json()) as {
        keys: Array<{ id: string }>;
      };
      const revoke = await admin(`/api/keys/${detail.keys[0]?.id}/revoke`, { method: 'POST' });
      expect(revoke.status).toBe(200);

      const ms = await waitForStatus(api_key, 401);
      expect(ms).toBeLessThan(1_000); // far below the 60 s cache TTL
    });

    it('suspending a team cuts off its keys at once (403), reactivating restores them', async () => {
      const res = await createEvalTeam();
      const teamId = res.headers.get('x-tomato-team-id');
      const { api_key } = (await res.json()) as { api_key: string };
      expect((await chat(api_key, 'mock-fast')).status).toBe(200);

      await admin(`/api/teams/${teamId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'suspended' }),
      });
      await waitForStatus(api_key, 403);
      await admin(`/api/teams/${teamId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'active' }),
      });
      await waitForStatus(api_key, 200);
    });

    it('guardrails API: a new blocked topic is enforced by the gateway at once (Phase 7)', async () => {
      const res = await createEvalTeam();
      const teamId = res.headers.get('x-tomato-team-id');
      const { api_key } = (await res.json()) as { api_key: string };
      const ask = () =>
        fetch(`${gw.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${api_key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'mock-fast',
            messages: [{ role: 'user', content: 'Any Crypto-Trading tips?' }],
          }),
        });
      expect((await ask()).status).toBe(200); // the key is now cached, without the topic

      const path = `/api/teams/${teamId}/guardrails`;
      expect(await (await admin(path)).json()).toEqual({
        pii_mode: 'restore',
        pii_ttl_s: 86_400,
        store_prompts: true,
        blocked_topics: [],
      });
      const patched = await admin(path, {
        method: 'PATCH',
        body: JSON.stringify({
          blocked_topics: ['crypto trading', 'crypto trading'],
          pii_ttl_s: 600,
        }),
      });
      expect(patched.status).toBe(200);
      expect(await patched.json()).toEqual({
        pii_mode: 'restore', // unchanged: not sent
        pii_ttl_s: 600,
        store_prompts: true,
        blocked_topics: ['crypto trading'],
      });

      const started = performance.now();
      let blocked: Response | undefined;
      for (let i = 0; i < 100 && blocked?.status !== 400; i++) {
        blocked = await ask();
        if (blocked.status !== 400) await new Promise((r) => setTimeout(r, 10));
      }
      expect(blocked?.status).toBe(400);
      expect(((await blocked!.json()) as { error: { code: string } }).error.code).toBe(
        'content_policy_violation',
      );
      expect(performance.now() - started).toBeLessThan(1_000); // far below the 60 s cache TTL

      // The change is audited, before and after.
      const audit = await pg.query(
        `SELECT before, after FROM platform.audit_logs
          WHERE team_id = $1 AND action = 'guardrails.update'`,
        [teamId],
      );
      expect(audit.rows).toEqual([
        {
          before: {
            pii_mode: 'restore',
            pii_ttl_s: 86400,
            store_prompts: true,
            blocked_topics: [],
          },
          after: {
            pii_mode: 'restore',
            pii_ttl_s: 600,
            store_prompts: true,
            blocked_topics: ['crypto trading'],
          },
        },
      ]);

      // Replacing the list with an empty one unblocks the topic.
      await admin(path, { method: 'PATCH', body: JSON.stringify({ blocked_topics: [] }) });
      await waitForStatusOf(ask, 200);
    });

    it('guardrails API: validation, admin only, unknown team', async () => {
      const res = await createEvalTeam();
      const path = `/api/teams/${res.headers.get('x-tomato-team-id')}/guardrails`;
      for (const bad of [
        {},
        { pii_mode: 'off' },
        { pii_ttl_s: 59 },
        { pii_ttl_s: 604_801 },
        { store_prompts: 'yes' },
        { blocked_topics: [''] },
        { unknown: 1 },
      ]) {
        const r = await admin(path, { method: 'PATCH', body: JSON.stringify(bad) });
        expect(r.status, JSON.stringify(bad)).toBe(400);
      }
      expect((await fetch(`${cp.url}${path}`)).status).toBe(401);
      const missing = await admin(`/api/teams/${newId()}/guardrails`);
      expect(missing.status).toBe(404);
    });

    async function waitForStatusOf(send: () => Promise<Response>, status: number) {
      for (let i = 0; i < 100; i++) {
        if ((await send()).status === status) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`gateway never returned ${status}`);
    }

    it('revoking twice is idempotent', async () => {
      const res = await createEvalTeam();
      const teamId = res.headers.get('x-tomato-team-id');
      const detail = (await (await admin(`/api/teams/${teamId}`)).json()) as {
        keys: Array<{ id: string }>;
      };
      const first = (await (
        await admin(`/api/keys/${detail.keys[0]?.id}/revoke`, { method: 'POST' })
      ).json()) as {
        key: { revoked_at: string };
      };
      const second = (await (
        await admin(`/api/keys/${detail.keys[0]?.id}/revoke`, { method: 'POST' })
      ).json()) as {
        key: { revoked_at: string };
      };
      expect(second.key.revoked_at).toBe(first.key.revoked_at);
    });

    it('after the subscriber reconnects, the auth cache is cleared (missed messages)', async () => {
      const { api_key } = (await (await createEvalTeam()).json()) as { api_key: string };
      await chat(api_key, 'mock-fast');
      expect(auth.size).toBeGreaterThan(0);
      const conn = (subscriber as unknown as { redis: { disconnect(reconnect: boolean): void } })
        .redis;
      conn.disconnect(true);
      for (let i = 0; i < 100 && auth.size > 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(auth.size).toBe(0);
    });
  });
});
