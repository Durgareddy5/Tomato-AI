import { CONFIG_CHANNEL, hashPassword, newId, type TraceEvent } from '@tomato/core';
import { createPgPool, createRedis, type PgClient, type Queryable } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type ControlPlaneDeps } from '../../apps/backend/control-plane/src/app';
import { ConfigPublisher } from '../../apps/backend/control-plane/src/common/events/config-publisher';
import { AnalyticsRepository } from '../../apps/backend/control-plane/src/modules/analytics/analytics.repository';
import { PipelineHealth } from '../../apps/backend/control-plane/src/modules/analytics/pipeline-health';
import { ApiKeysService } from '../../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { AdminSessionService } from '../../apps/backend/control-plane/src/modules/auth/session.service';
import { budgetsRepository } from '../../apps/backend/control-plane/src/modules/budgets/budgets.repository';
import { BudgetsService } from '../../apps/backend/control-plane/src/modules/budgets/budgets.service';
import { EvalsService } from '../../apps/backend/control-plane/src/modules/evals/evals.service';
import { PromptsService } from '../../apps/backend/control-plane/src/modules/prompts/prompts.service';
import { RoutingService } from '../../apps/backend/control-plane/src/modules/routing/routing.service';
import { TeamsService } from '../../apps/backend/control-plane/src/modules/teams/teams.service';
import { TracesRepository } from '../../apps/backend/control-plane/src/modules/traces/traces.repository';
import { RedisHealthStore } from '../../apps/backend/gateway/src/resilience/breaker-store';
import { testRequestId, testUuid } from '../../apps/backend/gateway/src/test-support/test-ids';
import { writeSpanBatch } from '../../apps/backend/trace-worker/src/modules/spans/span-store';
import { writeTraceBatch } from '../../apps/backend/trace-worker/src/modules/traces/trace-store';
import { hasInfra, integrationEnv } from './infra';

const ADMIN_TOKEN = 'integration-admin-token-0123456789abcdef';
const PEPPER = 'integration-test-pepper-0123456789abcdef';
const PASSWORD = 'it-console-password';
const silent = createLogger({
  service: 'it',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

/** A logical database of its own: breaker keys written here never reach a running gateway. */
function isolatedRedisUrl(url: string): string {
  const u = new URL(url);
  u.pathname = '/14';
  return u.toString();
}

/**
 * The admin console's API (§20) over real HTTP, Postgres and Redis: sign-in,
 * roles on every kind of route, and the console's own endpoints (budgets,
 * routing, keys, audit, providers, sessions).
 *
 * Users and teams are committed (the services run their own transactions),
 * with names no real account can have (`@it.tomato`, `it-console-…`). Trace
 * and ledger fixtures are written in a transaction that is rolled back.
 */
describe.skipIf(!hasInfra)('admin console API (real Postgres + Redis)', () => {
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-admin-console',
  });
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-console' });
  const isolated = createRedis({
    url: isolatedRedisUrl(integrationEnv.redisUrl ?? 'redis://localhost:6379'),
    name: 'it-console-isolated',
  });
  const publisher = new ConfigPublisher(redis, silent);
  const apiKeys = new ApiKeysService(pool, PEPPER, publisher);
  const teams = new TeamsService(pool, apiKeys, publisher);
  const sessions = new AdminSessionService(pool, 3_600_000);

  function deps(over: Partial<ControlPlaneDeps> = {}): ControlPlaneDeps {
    return {
      logger: silent,
      teams,
      apiKeys,
      analytics: new AnalyticsRepository(pool),
      traces: new TracesRepository(pool),
      pipeline: new PipelineHealth({ redis, db: pool }),
      prompts: new PromptsService(pool, publisher),
      evals: new EvalsService(pool),
      adminToken: ADMIN_TOKEN,
      evalHooks: { enabled: false, perMinute: 1, providers: [] },
      readinessChecks: {},
      console: {
        sessions,
        budgets: new BudgetsService(pool, publisher),
        routing: new RoutingService(pool, publisher),
        db: pool,
        redis: isolated,
        configuredProviders: ['groq', 'gemini'],
        cookieSecure: false,
        sessionTtlMs: 3_600_000,
        loginPerMinute: 1_000,
      },
      ...over,
    };
  }

  const servers: Server[] = [];
  async function serve(d: ControlPlaneDeps): Promise<string> {
    const server = createApp(d).listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  let base: string;
  interface CallOptions {
    method?: string;
    body?: unknown;
    cookie?: string;
    token?: string;
    contentType?: string | null;
  }
  async function call(path: string, o: CallOptions = {}, at = base) {
    const headers: Record<string, string> = {};
    if (o.cookie) headers['cookie'] = o.cookie;
    if (o.token) headers['authorization'] = `Bearer ${o.token}`;
    const hasBody = o.body !== undefined;
    if (o.contentType !== null && (hasBody || o.contentType)) {
      headers['content-type'] = o.contentType ?? 'application/json';
    }
    const res = await fetch(`${at}${path}`, {
      method: o.method ?? 'GET',
      headers,
      ...(hasBody && { body: typeof o.body === 'string' ? o.body : JSON.stringify(o.body) }),
    });
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const json = text ? (JSON.parse(text) as Record<string, any>) : {};
    return { res, status: res.status, json };
  }

  async function login(email: string, password = PASSWORD) {
    const r = await call('/api/auth/login', { method: 'POST', body: { email, password } });
    const setCookie = r.res.headers.get('set-cookie') ?? '';
    return { ...r, setCookie, cookie: setCookie.split(';')[0] ?? '' };
  }

  const tag = randomUUID().slice(0, 8);
  const email = (who: string) => `${who}-${tag}@it.tomato`;
  async function user(who: string, platformAdmin = false) {
    const id = newId();
    await pool.query(
      `INSERT INTO platform.users (id, email, name, password_hash, is_platform_admin)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, email(who), `IT ${who}`, await hashPassword(PASSWORD), platformAdmin],
    );
    return id;
  }
  const member = (teamId: string, userId: string, role: string) =>
    pool.query(`INSERT INTO platform.team_members (team_id, user_id, role) VALUES ($1, $2, $3)`, [
      teamId,
      userId,
      role,
    ]);

  let teamA: string;
  let teamB: string;
  let teamBKey: string;
  const cookies: Record<'admin' | 'owner' | 'viewer' | 'otherOwner', string> = {
    admin: '',
    owner: '',
    viewer: '',
    otherOwner: '',
  };

  beforeAll(async () => {
    base = await serve(deps());
    const a = await teams.createTeam({ name: `it-console-a-${tag}` }, 'it');
    const b = await teams.createTeam({ name: `it-console-b-${tag}` }, 'it');
    teamA = a.team.id;
    teamB = b.team.id;
    teamBKey = b.issued.key.id;
    await user('admin', true);
    await member(teamA, await user('owner'), 'owner');
    await member(teamA, await user('viewer'), 'viewer');
    await member(teamB, await user('other'), 'owner');
    cookies.admin = (await login(email('admin'))).cookie;
    cookies.owner = (await login(email('owner'))).cookie;
    cookies.viewer = (await login(email('viewer'))).cookie;
    cookies.otherOwner = (await login(email('other'))).cookie;
  });

  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    await pool.end();
    await redis.quit();
    await isolated.quit();
  });

  // ------------------------------------------------------------ sign-in ---
  describe('sign-in', () => {
    it('sets an HttpOnly, SameSite=Strict cookie; only the token hash is stored', async () => {
      const r = await login(email('viewer'));
      expect(r.status).toBe(200);
      expect(r.setCookie).toMatch(
        /^tomato_admin=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=3600$/,
      );
      expect(r.json.user.email).toBe(email('viewer'));
      expect(r.json.platform_admin).toBe(false);
      expect(r.json.teams).toEqual([
        { id: teamA, name: `it-console-a-${tag}`, status: 'active', role: 'viewer' },
      ]);
      const token = r.cookie.split('=')[1]!;
      const stored = await pool.query(
        `SELECT 1 FROM platform.user_sessions WHERE token_hash = $1 OR token_hash = $2`,
        [token, (await import('node:crypto')).createHash('sha256').update(token).digest('hex')],
      );
      expect(stored.rowCount).toBe(1); // the hash, never the token itself
      const raw = await pool.query(`SELECT 1 FROM platform.user_sessions WHERE token_hash = $1`, [
        token,
      ]);
      expect(raw.rowCount).toBe(0);
    });

    it('answers a wrong password and an unknown email the same way', async () => {
      const wrong = await login(email('viewer'), 'not-the-password');
      const unknown = await login(email('nobody'));
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.json).toEqual(unknown.json);
      expect(wrong.json.error.code).toBe('invalid_credentials');
      expect(wrong.setCookie).toBe('');
    });

    it('signing out ends the session at once', async () => {
      const { cookie } = await login(email('viewer'));
      expect((await call('/api/auth/me', { cookie })).status).toBe(200);
      const out = await call('/api/auth/logout', { method: 'POST', body: {}, cookie });
      expect(out.status).toBe(204);
      expect(out.res.headers.get('set-cookie')).toMatch(/^tomato_admin=; .*Max-Age=0/);
      const after = await call('/api/auth/me', { cookie });
      expect(after.status).toBe(401);
      expect(after.json.error.code).toBe('not_signed_in');
    });

    it('refuses state changes that are not JSON when signed in with a cookie (CSRF)', async () => {
      const form = await call(`/api/teams/${teamA}/keys`, {
        method: 'POST',
        cookie: cookies.owner,
        body: 'name=x',
        contentType: 'application/x-www-form-urlencoded',
      });
      expect(form.status).toBe(415);
      const empty = await call(`/api/teams/${teamA}/cache/purge`, {
        method: 'POST',
        cookie: cookies.owner,
        contentType: null,
      });
      expect(empty.status).toBe(415);
      // Scripts with the admin token are not browsers: no such rule.
      const script = await call(`/api/teams/${teamA}/cache/purge`, {
        method: 'POST',
        token: ADMIN_TOKEN,
        contentType: null,
      });
      expect(script.status).toBe(200);
      expect(
        (
          await call('/api/auth/login', {
            method: 'POST',
            body: `email=${email('owner')}`,
            contentType: 'text/plain',
          })
        ).status,
      ).toBe(415);
    });

    it('a wrong admin token is a 401 even next to a valid cookie (no fallback)', async () => {
      const r = await call('/api/teams', { cookie: cookies.admin, token: 'wrong-token' });
      expect(r.status).toBe(401);
      expect(r.json.error.code).toBe('invalid_api_key');
      expect((await call('/api/teams')).status).toBe(401);
    });
  });

  // -------------------------------------------------------------- roles ---
  describe('roles', () => {
    it('a viewer reads their own team only, and changes nothing', async () => {
      const list = await call('/api/teams', { cookie: cookies.viewer });
      expect(list.json.data.map((t: { id: string }) => t.id)).toEqual([teamA]);
      expect((await call(`/api/teams/${teamA}`, { cookie: cookies.viewer })).status).toBe(200);
      expect((await call(`/api/teams/${teamA}/members`, { cookie: cookies.viewer })).status).toBe(
        200,
      );

      const other = await call(`/api/teams/${teamB}`, { cookie: cookies.viewer });
      expect(other.status).toBe(403);
      expect(other.json.error.code).toBe('not_a_member');

      for (const [method, path, body] of [
        ['PATCH', `/api/teams/${teamA}/guardrails`, { pii_mode: 'mask' }],
        ['POST', `/api/teams/${teamA}/keys`, {}],
        ['PUT', `/api/teams/${teamA}/routing`, { strategy: 'cheapest', entries: [] }],
        ['POST', `/api/teams/${teamA}/prompts`, { name: 'x' }],
        ['POST', `/api/teams/${teamA}/evals/runs`, {}],
      ] as const) {
        const r = await call(path, { method, body, cookie: cookies.viewer });
        expect(r.status, `${method} ${path}`).toBe(403);
        expect(r.json.error.code).toBe('read_only_role');
      }
    });

    it("an owner manages their team's keys, and only theirs", async () => {
      const issued = await call(`/api/teams/${teamA}/keys`, {
        method: 'POST',
        body: { name: 'it-key', rpm: 30 },
        cookie: cookies.owner,
      });
      expect(issued.status).toBe(201);
      expect(issued.json.api_key).toMatch(/^tk_live_/);
      const keyId = issued.json.key.id as string;

      const sub = redis.duplicate();
      const events: string[] = [];
      await sub.subscribe(CONFIG_CHANNEL);
      sub.on('message', (_c, m) => events.push(m));
      const changed = await call(`/api/keys/${keyId}`, {
        method: 'PATCH',
        body: { rpm: 120, name: 'it-key-renamed' },
        cookie: cookies.owner,
      });
      expect(changed.status).toBe(200);
      expect(changed.json.key).toMatchObject({ rpm: 120, name: 'it-key-renamed' });
      await expect
        .poll(() => events)
        .toContainEqual(JSON.stringify({ type: 'team.updated', teamId: teamA }));
      await sub.quit();

      const audit = await call(`/api/audit?team_id=${teamA}&action=api_key.update`, {
        cookie: cookies.owner,
      });
      expect(audit.json.data[0]).toMatchObject({
        action: 'api_key.update',
        actor_email: email('owner'),
        actor_kind: 'user',
        before: { name: 'it-key', rpm: 30 },
        after: { name: 'it-key-renamed', rpm: 120 },
      });

      const foreign = await call(`/api/keys/${teamBKey}/revoke`, {
        method: 'POST',
        body: {},
        cookie: cookies.owner,
      });
      expect(foreign.status).toBe(403);
      expect(foreign.json.error.code).toBe('not_a_member');
      const missing = await call(`/api/keys/${randomUUID()}`, {
        method: 'PATCH',
        body: { rpm: 1 },
        cookie: cookies.owner,
      });
      expect(missing.status).toBe(404);

      const revoked = await call(`/api/keys/${keyId}/revoke`, {
        method: 'POST',
        body: {},
        cookie: cookies.owner,
      });
      expect(revoked.json.key.status).toBe('revoked');
      const limitRevoked = await call(`/api/keys/${keyId}`, {
        method: 'PATCH',
        body: { rpm: 5 },
        cookie: cookies.owner,
      });
      expect(limitRevoked.status).toBe(400);
      expect(limitRevoked.json.error.code).toBe('key_revoked');
    });

    it('budgets, new teams, suspension, the pipeline and the whole audit log are for platform admins', async () => {
      for (const [method, path, body] of [
        ['PUT', `/api/teams/${teamA}/budgets/monthly`, { limit_inr: '1', limit_tokens: null }],
        ['POST', '/api/teams', { name: `it-console-x-${tag}` }],
        ['PATCH', `/api/teams/${teamA}`, { status: 'suspended' }],
        ['GET', '/api/analytics/pipeline', undefined],
        ['GET', '/api/audit', undefined],
      ] as const) {
        const r = await call(path, { method, body, cookie: cookies.owner });
        expect(r.status, `${method} ${path}`).toBe(403);
        expect(r.json.error.code).toBe('platform_admin_only');
      }
      expect((await call('/api/audit', { cookie: cookies.admin })).status).toBe(200);
      expect((await call('/api/analytics/pipeline', { cookie: cookies.admin })).status).toBe(200);
    });

    it('team members must scope analytics, traces and sessions to one of their teams', async () => {
      for (const path of [
        '/api/analytics/metrics',
        '/api/analytics/timeseries',
        '/api/analytics/spend',
        '/api/analytics/providers',
        '/api/traces',
        '/api/sessions',
      ]) {
        const none = await call(path, { cookie: cookies.viewer });
        expect(none.status, path).toBe(400);
        expect(none.json.error.param).toBe('team_id');
        const other = await call(`${path}?team_id=${teamB}`, { cookie: cookies.viewer });
        expect(other.status, path).toBe(403);
        const own = await call(`${path}?team_id=${teamA}`, { cookie: cookies.viewer });
        expect(own.status, path).toBe(200);
      }
      // A platform admin may look across every team.
      expect((await call('/api/analytics/metrics', { cookie: cookies.admin })).status).toBe(200);
    });

    it('a role change applies on the next request, without signing in again', async () => {
      const id = await user(`promoted`);
      await member(teamB, id, 'viewer');
      const { cookie } = await login(email('promoted'));
      const before = await call(`/api/teams/${teamB}/guardrails`, {
        method: 'PATCH',
        body: { store_prompts: true },
        cookie,
      });
      expect(before.status).toBe(403);
      await pool.query(
        `UPDATE platform.team_members SET role = 'admin' WHERE team_id = $1 AND user_id = $2`,
        [teamB, id],
      );
      const after = await call(`/api/teams/${teamB}/guardrails`, {
        method: 'PATCH',
        body: { store_prompts: true },
        cookie,
      });
      expect(after.status).toBe(200);
    });
  });

  // ------------------------------------------------------------ budgets ---
  describe('budgets', () => {
    it('sets and removes limits, with exact decimals and validation', async () => {
      const set = await call(`/api/teams/${teamA}/budgets/daily`, {
        method: 'PUT',
        body: { limit_inr: '12.5', limit_tokens: 50_000, warn_pct: 90 },
        cookie: cookies.admin,
      });
      expect(set.status).toBe(200);
      expect(set.json.budget).toEqual({
        period: 'daily',
        limit_inr: '12.5000',
        limit_tokens: '50000',
        warn_pct: 90,
      });
      const read = await call(`/api/teams/${teamA}/budgets`, { cookie: cookies.viewer });
      expect(read.json.data).toContainEqual(set.json.budget);
      expect(read.json.usage.source).toBe('ledger');

      for (const body of [
        { limit_inr: 12.5, limit_tokens: null }, // a float is never money
        { limit_inr: null, limit_tokens: null }, // no limit at all: delete instead
        { limit_inr: '1.23456', limit_tokens: null },
        { limit_inr: '-1', limit_tokens: null },
      ]) {
        const bad = await call(`/api/teams/${teamA}/budgets/daily`, {
          method: 'PUT',
          body,
          cookie: cookies.admin,
        });
        expect(bad.status, JSON.stringify(body)).toBe(400);
      }
      expect(
        (
          await call(`/api/teams/${teamA}/budgets/weekly`, {
            method: 'PUT',
            body: { limit_inr: '1', limit_tokens: null },
            cookie: cookies.admin,
          })
        ).status,
      ).toBe(404);

      const del = await call(`/api/teams/${teamA}/budgets/daily`, {
        method: 'DELETE',
        body: {},
        cookie: cookies.admin,
      });
      expect(del.status).toBe(204);
      const again = await call(`/api/teams/${teamA}/budgets/daily`, {
        method: 'DELETE',
        body: {},
        cookie: cookies.admin,
      });
      expect(again.status).toBe(404);
    });

    it('counts spend in the IST day and month, from the ledger', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const team = testUuid();
        await client.query(`INSERT INTO platform.teams (id, name) VALUES ($1, $2)`, [
          team,
          `it-console-ledger-${randomUUID()}`,
        ]);
        const { rows } = await client.query<{ id: string }>(
          `SELECT id FROM platform.provider_pricing LIMIT 1`,
        );
        const pricing = rows[0]!.id;
        // now = 2026-03-10 00:30 IST = 2026-03-09 19:00 UTC.
        const now = new Date('2026-03-09T19:00:00Z');
        const at = async (iso: string, inr: string, tokens: number) =>
          client.query(
            `INSERT INTO platform.usage_ledger (id, request_id, team_id, kind, pricing_id, usd_inr_rate,
               prompt_tokens, completion_tokens, cost_usd, cost_inr, created_at)
             VALUES ($1, $2, $3, 'charge', $4, 90, $5, 0, 0, $6, $7)`,
            [newId(), testRequestId(), team, pricing, tokens, inr, iso],
          );
        await at('2026-03-09T18:45:00Z', '1.25', 10); // 00:15 IST on the 10th: today
        await at('2026-03-09T18:15:00Z', '2.00', 20); // 23:45 IST on the 9th: this month, not today
        await at('2026-02-28T18:15:00Z', '4.00', 40); // 23:45 IST on 28 Feb: last month
        await at('2026-02-28T18:45:00Z', '8.00', 80); // 00:15 IST on 1 Mar: this month
        const usage = await budgetsRepository.usage(client as Queryable, team, now);
        expect(Number(usage.dailyInr)).toBe(1.25);
        expect(usage.dailyTokens).toBe('10');
        expect(Number(usage.monthlyInr)).toBe(11.25);
        expect(usage.monthlyTokens).toBe('110');
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });

  // ------------------------------------------------------------ routing ---
  describe('routing', () => {
    const policy = {
      strategy: 'fastest',
      timeout_ms: 30_000,
      entries: [
        { provider: 'groq', model: 'openai/gpt-oss-20b', role: 'primary' },
        { provider: 'gemini', model: 'gemini-3.1-flash-lite', role: 'primary' },
        { provider: 'groq', model: 'openai/gpt-oss-120b', role: 'fallback' },
      ],
    };

    it('sets a route policy, replaces it, and removes it; gateways are told each time', async () => {
      const sub = redis.duplicate();
      const events: string[] = [];
      await sub.subscribe(CONFIG_CHANNEL);
      sub.on('message', (_c, m) => events.push(m));

      const put = await call(`/api/teams/${teamA}/routing/checkout`, {
        method: 'PUT',
        body: policy,
        cookie: cookies.owner,
      });
      expect(put.status).toBe(200);
      expect(put.json.policy).toMatchObject({
        scope: 'team',
        route: 'checkout',
        strategy: 'fastest',
      });
      expect(put.json.policy.entries.map((e: { model: string }) => e.model)).toEqual([
        'openai/gpt-oss-20b',
        'gemini-3.1-flash-lite',
        'openai/gpt-oss-120b',
      ]);

      const replaced = await call(`/api/teams/${teamA}/routing/checkout`, {
        method: 'PUT',
        body: { strategy: 'cheapest', entries: [policy.entries[1]] },
        cookie: cookies.owner,
      });
      expect(replaced.json.policy.id).toBe(put.json.policy.id);
      expect(replaced.json.policy.entries).toHaveLength(1);
      expect(replaced.json.policy.timeout_ms).toBe(60_000);

      const list = await call(`/api/teams/${teamA}/routing`, { cookie: cookies.viewer });
      expect(
        list.json.data.map((p: { scope: string; route: string | null }) => [p.scope, p.route]),
      ).toEqual([
        ['platform', null],
        ['team', 'checkout'],
      ]);

      const del = await call(`/api/teams/${teamA}/routing/checkout`, {
        method: 'DELETE',
        body: {},
        cookie: cookies.owner,
      });
      expect(del.status).toBe(204);
      expect(
        (
          await call(`/api/teams/${teamA}/routing/checkout`, {
            method: 'DELETE',
            body: {},
            cookie: cookies.owner,
          })
        ).status,
      ).toBe(404);

      const policyEvent = JSON.stringify({ type: 'policy.updated', teamId: teamA });
      await expect
        .poll(() => events.filter((e) => e === policyEvent).length)
        .toBeGreaterThanOrEqual(3);
      await sub.quit();
    });

    it("the team's default policy has no route segment", async () => {
      const put = await call(`/api/teams/${teamA}/routing`, {
        method: 'PUT',
        body: policy,
        cookie: cookies.owner,
      });
      expect(put.json.policy.route).toBeNull();
      const again = await call(`/api/teams/${teamA}/routing`, {
        method: 'PUT',
        body: policy,
        cookie: cookies.owner,
      });
      expect(again.json.policy.id).toBe(put.json.policy.id); // one default per team
    });

    it('refuses models the gateway cannot route to', async () => {
      const cases: Array<[unknown, string]> = [
        [
          { ...policy, entries: [{ provider: 'groq', model: 'gpt-9', role: 'primary' }] },
          'unknown_model',
        ],
        [
          {
            ...policy,
            entries: [{ provider: 'gemini', model: 'openai/gpt-oss-20b', role: 'primary' }],
          },
          'provider_mismatch',
        ],
        [
          { ...policy, entries: [{ provider: 'mock', model: 'mock-fast', role: 'primary' }] },
          'unknown_model',
        ],
        [{ ...policy, entries: [policy.entries[2]] }, 'invalid_request'], // no primary
        [{ ...policy, entries: [policy.entries[0], policy.entries[0]] }, 'invalid_request'],
        [{ ...policy, timeout_ms: 500 }, 'invalid_request'],
      ];
      for (const [body, code] of cases) {
        const r = await call(`/api/teams/${teamA}/routing/other`, {
          method: 'PUT',
          body,
          cookie: cookies.owner,
        });
        expect(r.status, JSON.stringify(body)).toBe(400);
        expect(r.json.error.code).toBe(code);
      }
      expect(
        (
          await call(`/api/teams/${teamA}/routing/${encodeURIComponent('bad route')}`, {
            method: 'PUT',
            body: policy,
            cookie: cookies.owner,
          })
        ).status,
      ).toBe(404);
    });
  });

  // -------------------------------------------------------------- audit ---
  describe('audit log', () => {
    it('pages newest first, without repeats, scoped to the team', async () => {
      for (let i = 0; i < 3; i++) {
        await call(`/api/teams/${teamB}/guardrails`, {
          method: 'PATCH',
          body: { pii_ttl_s: 3_600 + i },
          cookie: cookies.otherOwner,
        });
      }
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof call>> = await call(
          `/api/audit?team_id=${teamB}&action=guardrails.&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
          { cookie: cookies.otherOwner },
        );
        expect(page.status).toBe(200);
        expect(page.json.data.length).toBeLessThanOrEqual(2);
        seen.push(...page.json.data.map((e: { id: string }) => e.id));
        cursor = page.json.next_cursor;
      } while (cursor);
      expect(seen.length).toBeGreaterThanOrEqual(3);
      expect(new Set(seen).size).toBe(seen.length);

      const all = await call(`/api/audit?team_id=${teamB}`, { cookie: cookies.otherOwner });
      const times = all.json.data.map((e: { at: string }) => e.at);
      expect([...times].sort().reverse()).toEqual(times);
      expect(all.json.data.every((e: { team_id: string }) => e.team_id === teamB)).toBe(true);
      expect((await call(`/api/audit?team_id=${teamB}`, { cookie: cookies.owner })).status).toBe(
        403,
      );
      expect(
        (await call('/api/audit?cursor=bm90LWEtY3Vyc29y', { cookie: cookies.admin })).status,
      ).toBe(400);
    });
  });

  // ---------------------------------------------------------- providers ---
  describe('providers', () => {
    it('lists the routable catalog with current prices, never mock models', async () => {
      const r = await call('/api/models', { cookie: cookies.viewer });
      expect(r.status).toBe(200);
      const ids = r.json.data.map((m: { id: string }) => m.id);
      expect(ids).toContain('gemini-3.1-flash-lite');
      expect(ids.some((id: string) => id.startsWith('mock'))).toBe(false);
      const model = r.json.data.find((m: { id: string }) => m.id === 'openai/gpt-oss-20b');
      expect(model.capabilities.tools).toBe(true);
      expect(model.price).toMatchObject({ currency: 'USD' });
      expect(model.price.input_per_1m).toMatch(/^\d+\.\d+$/);
    });

    it("reads each breaker exactly as the gateway's health store does", async () => {
      const t0 = 1_900_000_000_000;
      let now = t0;
      const store = new RedisHealthStore(isolated, () => now);
      const key = 'groq:openai/gpt-oss-120b';
      await isolated.del(`cb:${key}`, `cb:${key}:all`, `cb:${key}:fail`, `cool:${key}`);
      await store.forceOpen([key]);
      await store.setCooldown(key, 20_000);
      const live = async (at: number) => {
        const app = await serve(deps({ console: { ...deps().console!, now: () => at } }));
        const r = await call('/api/providers/live', { cookie: cookies.viewer }, app);
        expect(r.json.redis).toBe('ok');
        return (model: string) => r.json.data.find((m: { model: string }) => m.model === model);
      };
      try {
        now = t0 + 10_000;
        const open = (await live(now))('openai/gpt-oss-120b');
        expect((await store.snapshot([key])).get(key)?.state).toBe('open');
        expect(open.state).toBe('open');
        expect(open.probe_in_ms).toBe(20_000); // opened at t0, 30 s cooldown
        expect(open.rate_limited_for_ms).toBeGreaterThan(0);

        now = t0 + 31_000;
        const at31 = await live(now);
        expect((await store.snapshot([key])).get(key)?.state).toBe('half_open');
        expect(at31('openai/gpt-oss-120b').state).toBe('half_open');
        expect(at31('openai/gpt-oss-120b').probe_in_ms).toBeNull();
        expect(at31('gemini-3.6-flash').state).toBe('closed');
      } finally {
        await isolated.del(`cb:${key}`, `cb:${key}:all`, `cb:${key}:fail`, `cool:${key}`);
      }
    });
  });

  // --------------------------------------------- sessions and trace scope ---
  describe('conversations and trace scope', () => {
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

    async function withTraces(fn: (client: PgClient, at: string) => Promise<void>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const at = await serve(deps({ traces: new TracesRepository(client as Queryable) }));
        await fn(client, at);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }

    it("groups a conversation's requests and spans, for its team only", async () => {
      await withTraces(async (client, at) => {
        const session = `it-session-${randomUUID()}`;
        const turn1 = hex(16);
        const turn2 = hex(16);
        const rootSpan = hex(8);
        await writeTraceBatch(client, [
          event(teamA, 1, { sessionId: session, traceId: turn1, parentSpanId: rootSpan }),
          event(teamA, 2, { sessionId: session, traceId: turn1, parentSpanId: rootSpan }),
          event(teamA, 3, {
            sessionId: session,
            traceId: turn2,
            status: 'rate_limited',
            httpStatus: 429,
          }),
          // The same session id in another team is another conversation.
          event(teamB, 4, { sessionId: session }),
        ]);
        await writeSpanBatch(client, [
          {
            v: 1,
            traceId: turn1,
            spanId: rootSpan,
            sessionId: session,
            atMs: MINUTE + 500,
            name: 'agent.turn',
            kind: 'agent',
            status: 'ok',
            durationMs: 2_000,
            attrs: { turn: 1 },
          },
          {
            v: 1,
            traceId: turn1,
            spanId: hex(8),
            parentSpanId: rootSpan,
            sessionId: session,
            atMs: MINUTE + 1_500,
            name: 'tool.get_order_details',
            kind: 'tool',
            status: 'ok',
            durationMs: 12,
            attrs: {},
          },
        ]);

        const list = await call(`/api/sessions?team_id=${teamA}`, { cookie: cookies.viewer }, at);
        const row = list.json.data.find((s: { session_id: string }) => s.session_id === session);
        expect(row).toMatchObject({
          team_id: teamA,
          requests: 3,
          turns: 2,
          errors: 1,
          tokens: '90',
        });

        const one = await call(
          `/api/sessions/${encodeURIComponent(session)}?team_id=${teamA}`,
          { cookie: cookies.viewer },
          at,
        );
        expect(one.status).toBe(200);
        expect(one.json.requests).toHaveLength(3);
        expect(one.json.requests.every((r: { team_id: string }) => r.team_id === teamA)).toBe(true);
        expect(one.json.spans.map((s: { name: string }) => s.name)).toEqual([
          'agent.turn',
          'tool.get_order_details',
        ]);

        const foreign = await call(
          `/api/sessions/${encodeURIComponent(session)}?team_id=${teamB}`,
          { cookie: cookies.viewer },
          at,
        );
        expect(foreign.status).toBe(403);
        const none = await call(
          `/api/sessions/${encodeURIComponent(session)}`,
          { cookie: cookies.admin },
          at,
        );
        expect(none.status).toBe(400);
      });
    });

    it("a member opens only their team's traces, and sees only their team's requests in it", async () => {
      await withTraces(async (client, at) => {
        const shared = hex(16);
        const mine = event(teamA, 1, { traceId: shared });
        const theirs = event(teamB, 2, { traceId: shared });
        await writeTraceBatch(client, [mine, theirs]);

        const own = await call(`/api/traces/${mine.requestId}`, { cookie: cookies.viewer }, at);
        expect(own.status).toBe(200);
        expect(own.json.trace_requests.map((r: { request_id: string }) => r.request_id)).toEqual([
          mine.requestId,
        ]);
        const other = await call(`/api/traces/${theirs.requestId}`, { cookie: cookies.viewer }, at);
        expect(other.status).toBe(404);
        const admin = await call(`/api/traces/${mine.requestId}`, { cookie: cookies.admin }, at);
        expect(admin.json.trace_requests).toHaveLength(2);
      });
    });
  });
});
