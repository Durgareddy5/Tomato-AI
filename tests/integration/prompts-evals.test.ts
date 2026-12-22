import { newId } from '@tomato/core';
import { createPgPool, createRedis } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import {
  createMockLlmServer,
  InMemoryThoughtSignatureStore,
  ProviderRegistry,
  type MockRequest,
} from '@tomato/providers';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp as createControlPlane } from '../../apps/backend/control-plane/src/app';
import { ConfigPublisher } from '../../apps/backend/control-plane/src/common/events/config-publisher';
import { AnalyticsRepository } from '../../apps/backend/control-plane/src/modules/analytics/analytics.repository';
import { PipelineHealth } from '../../apps/backend/control-plane/src/modules/analytics/pipeline-health';
import { ApiKeysService } from '../../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { evalsRepository } from '../../apps/backend/control-plane/src/modules/evals/evals.repository';
import { EvalsService } from '../../apps/backend/control-plane/src/modules/evals/evals.service';
import { PromptsService } from '../../apps/backend/control-plane/src/modules/prompts/prompts.service';
import { TeamsService } from '../../apps/backend/control-plane/src/modules/teams/teams.service';
import { TracesRepository } from '../../apps/backend/control-plane/src/modules/traces/traces.repository';
import { HttpGateway } from '../../apps/backend/eval-runner/src/modules/runs/gateway-client';
import { RunExecutor } from '../../apps/backend/eval-runner/src/modules/runs/run-executor';
import { PgRunStore } from '../../apps/backend/eval-runner/src/modules/runs/run-store';
import { createApp as createGateway } from '../../apps/backend/gateway/src/app';
import { RedisBudgetStore } from '../../apps/backend/gateway/src/billing/budget-store';
import { ConfigSubscriber } from '../../apps/backend/gateway/src/config/config-subscriber';
import { PgApiKeyRepository } from '../../apps/backend/gateway/src/modules/auth/api-key.repository';
import { AuthService } from '../../apps/backend/gateway/src/modules/auth/auth.service';
import { loadLabeledPrompts } from '../../apps/backend/gateway/src/prompts/prompt.repository';
import { PromptStore } from '../../apps/backend/gateway/src/prompts/prompt-store';
import {
  createTestGuardrails,
  createTestRouting,
} from '../../apps/backend/gateway/src/test-support/test-gateway';
import { CollectingTraceSink } from '../../apps/backend/gateway/src/tracing/trace-publisher';
import { hasInfra, integrationEnv } from './infra';

const PEPPER = 'integration-test-pepper-0123456789abcdef';
const ADMIN = 'integration-admin-token-0123456789abcdef';
const silent = createLogger({
  service: 'it',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

/** Response bodies, read by the assertions (as in analytics-api.test.ts). */
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function listen(app: { listen: (port: number, host: string) => Server }) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/**
 * A model that follows the rendered prompt, deterministically: v1 says
 * "refunded" to everything; v2 ("IN ORDER") applies the 30-day rule. With
 * unknown facts both look the order up. mock-fast wraps v2's JSON in a
 * ```json fence (the scorer must still read it).
 */
function policyModel(req: MockRequest) {
  const system = String(req.messages?.find((m) => m.role === 'system')?.content ?? '');
  if (!system.startsWith('[eval-it]')) return undefined;
  const orderId = /Order (\S+)/.exec(system)?.[1];
  const facts = /Facts: (.*)$/m.exec(system)?.[1] ?? '';
  if (facts === 'unknown') {
    return { toolCall: { name: 'get_order', arguments: JSON.stringify({ order_id: orderId }) } };
  }
  const days = Number(/days=(\d+)/.exec(facts)?.[1]);
  const strict = system.includes('IN ORDER');
  const decision = strict && days > 30 ? 'not_eligible' : 'refunded';
  const json = `{"decision":"${decision}","reason":"policy"}`;
  return { content: strict && req.model === 'mock-fast' ? `\`\`\`json\n${json}\n\`\`\`` : json };
}

const TEMPLATE = (rules: string) =>
  `[eval-it] Decide the refund${rules}.\nOrder {{order_id}}\nFacts: {{facts}}`;
const VARIABLES = [
  { name: 'order_id', type: 'string', required: true },
  { name: 'facts', type: 'string', required: true },
];
const CONFIG = {
  max_tokens: 200,
  tools: [{ type: 'function', function: { name: 'get_order', parameters: { type: 'object' } } }],
};
const decisionCase = (name: string, days: number, decision: string) => ({
  name,
  input: {
    variables: { order_id: `T-${days}`, facts: `delivered; days=${days}` },
    messages: [{ role: 'user', content: 'Refund please' }],
  },
  scorer: 'exact_decision',
  expected: { decision },
});
const CASES = [
  decisionCase('recent', 5, 'refunded'),
  decisionCase('late', 31, 'not_eligible'),
  decisionCase('very late', 40, 'not_eligible'),
  decisionCase('ten days', 10, 'refunded'),
  {
    name: 'look it up',
    input: {
      variables: { order_id: 'T-LOOKUP', facts: 'unknown' },
      messages: [{ role: 'user', content: 'Refund?' }],
    },
    scorer: 'expected_tools',
    expected: { tools: ['get_order'], arguments: { get_order: { order_id: 'T-LOOKUP' } } },
  },
];

describe.skipIf(!hasInfra)('Phase 9: prompt registry, datasets, eval runs (end to end)', () => {
  const pg = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-prompts-evals',
  });
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-prompts-evals' });
  const usageStream = `usage:test-${randomUUID()}`;
  const mock = createMockLlmServer({
    firstTokenMs: 1,
    tokenDelayMs: 0,
    tokens: 5,
    respond: policyModel,
  });
  const traces = new CollectingTraceSink();
  let registry: ProviderRegistry;
  let subscriber: ConfigSubscriber;
  let prompts: PromptStore;
  let cp: { server: Server; url: string };
  let gw: { server: Server; url: string };

  // Shared by the steps below, which run in order.
  const owner = { id: '', key: '' };
  const evalTeam = { id: '', key: '' };
  let runId = '';

  beforeAll(async () => {
    const publisher = new ConfigPublisher(redis, silent);
    const apiKeys = new ApiKeysService(pg, PEPPER, publisher);
    cp = await listen(
      createControlPlane({
        logger: silent,
        teams: new TeamsService(pg, apiKeys, publisher),
        apiKeys,
        analytics: new AnalyticsRepository(pg),
        traces: new TracesRepository(pg),
        pipeline: new PipelineHealth({ redis, db: pg }),
        prompts: new PromptsService(pg, publisher),
        evals: new EvalsService(pg),
        adminToken: ADMIN,
        evalHooks: { enabled: false, perMinute: 1, providers: [] },
        readinessChecks: {},
      }),
    );

    registry = new ProviderRegistry({
      mockBaseUrl: await mock.listen(),
      signatureStore: new InMemoryThoughtSignatureStore(),
    });
    const auth = new AuthService(new PgApiKeyRepository(pg), { pepper: PEPPER });
    const routing = await createTestRouting(registry);
    prompts = new PromptStore(() => loadLabeledPrompts(pg));
    await prompts.init();
    subscriber = new ConfigSubscriber(
      integrationEnv.redisUrl ?? '',
      auth,
      routing.policies,
      silent,
      prompts,
    );
    await subscriber.start();
    gw = await listen(
      createGateway({
        logger: silent,
        ...createTestGuardrails(silent),
        authService: auth,
        chatService: routing.chatService,
        budgetStore: new RedisBudgetStore(redis, Date.now, usageStream),
        routingHeaders: routing.routingHeaders,
        registry,
        readinessChecks: {},
        traces,
        prompts,
      }),
    );
  });

  afterAll(async () => {
    for (const s of [cp, gw]) {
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

  const admin = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${cp.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Body };
  };
  const chat = async (key: string, body: Record<string, unknown>) => {
    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-fast',
        messages: [{ role: 'user', content: 'hi' }],
        ...body,
      }),
    });
    return { status: res.status, body: (await res.json()) as Body };
  };
  const lastSystem = () =>
    String((mock.received.at(-1)!.messages as Array<{ content: unknown }>)[0]!.content);
  const P = (path = '') => `/teams/${owner.id}/prompts/refund-it${path}`;

  it('teams: the prompt owner and the eval team', async () => {
    for (const [team, name] of [
      [owner, `it-owner-${randomUUID()}`],
      [evalTeam, `it-evals-${randomUUID()}`],
    ] as const) {
      const created = await admin('POST', '/teams', { name });
      expect(created.status).toBe(201);
      team.id = created.body.team.id;
      team.key = created.body.api_key;
    }
  });

  it('prompts: create, immutable versions, template checks', async () => {
    const created = await admin('POST', `/teams/${owner.id}/prompts`, {
      name: 'refund-it',
      description: 'integration test prompt',
    });
    expect(created.status).toBe(201);
    expect(created.body.prompt).toMatchObject({ name: 'refund-it', labels: {} });
    expect(
      (await admin('POST', `/teams/${owner.id}/prompts`, { name: 'refund-it' })).body.error.code,
    ).toBe('prompt_exists');

    const undeclared = await admin('POST', P('/versions'), {
      template: 'Hello {{customer}}',
      message: 'typo',
    });
    expect(undeclared.status).toBe(400);
    expect(undeclared.body.error).toMatchObject({ code: 'invalid_template', param: 'template' });

    for (const [rules, message] of [
      ['', 'v1: no rule order'],
      ['; apply the rules IN ORDER', 'v2: rules in order'],
    ]) {
      const v = await admin('POST', P('/versions'), {
        template: TEMPLATE(rules!),
        variables: VARIABLES,
        config: CONFIG,
        message,
      });
      expect(v.status).toBe(201);
    }
    const detail = await admin('GET', P());
    expect(detail.body.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    const v2 = await admin('GET', P('/versions/2'));
    expect(v2.body.version).toMatchObject({
      version: 2,
      variables: VARIABLES,
      config: CONFIG,
      labels: [],
    });
    expect((await admin('GET', P('/versions/9'))).status).toBe(404);

    // Immutable in the database itself, not only in the API.
    await expect(
      pg.query(`UPDATE platform.prompt_versions SET template = 'x' WHERE id = $1`, [
        v2.body.version.id,
      ]),
    ).rejects.toThrow();
  });

  it('gateway: nothing to serve until a label points at a version; then it renders, live', async () => {
    const ask = () =>
      chat(owner.key, {
        prompt: { name: 'refund-it', variables: { order_id: 'G-1', facts: 'x' } },
      });
    expect((await ask()).body.error.code).toBe('prompt_not_found');

    const moved = await admin('PUT', P('/labels/production'), {
      version: 1,
      reason: 'first release',
    });
    expect(moved.body).toMatchObject({
      label: 'production',
      version: 1,
      changed: true,
      labels: { production: 1 },
    });

    // prompt.updated over Redis: the gateway reloads with no restart.
    await vi.waitFor(async () => expect((await ask()).status).toBe(200), {
      timeout: 5_000,
      interval: 50,
    });
    expect(lastSystem()).toBe('[eval-it] Decide the refund.\nOrder G-1\nFacts: x');
    expect((await chat(evalTeam.key, { prompt: { name: 'refund-it' } })).status).toBe(404); // not its prompt
  });

  it('datasets: a JSON import becomes an immutable version', async () => {
    const D = `/teams/${owner.id}/datasets`;
    expect((await admin('POST', D, { name: 'refund-it-cases' })).status).toBe(201);
    expect((await admin('POST', D, { name: 'refund-it-cases' })).body.error.code).toBe(
      'dataset_exists',
    );

    const bad = await admin('POST', `${D}/refund-it-cases/versions`, {
      message: 'broken',
      cases: [{ ...CASES[0], scorer: 'llm_judge' }],
    });
    expect(bad.status).toBe(400);
    const dup = await admin('POST', `${D}/refund-it-cases/versions`, {
      message: 'dup names',
      cases: [CASES[0], CASES[0]],
    });
    expect(dup.body.error.message).toContain('case names must be unique');

    const v1 = await admin('POST', `${D}/refund-it-cases/versions`, {
      message: 'five cases',
      cases: CASES,
    });
    expect(v1.status).toBe(201);
    expect(v1.body.version).toMatchObject({ version: 1, case_count: 5 });
    const read = await admin('GET', `${D}/refund-it-cases/versions/1`);
    expect(read.body.cases.map((c: { position: number }) => c.position)).toEqual([1, 2, 3, 4, 5]);
    expect(read.body.cases[0].expected).toEqual({ decision: 'refunded', field: 'decision' });
  });

  it('runs: checked when queued; the runner calls every cell through the gateway and scores it', async () => {
    const R = `/teams/${owner.id}/evals/runs`;
    const base = {
      prompt: 'refund-it',
      dataset: 'refund-it-cases',
      models: ['mock-fast', 'mock-quality'],
    };
    expect((await admin('POST', R, { ...base, versions: [1, 7] })).body.error).toMatchObject({
      code: 'version_not_found',
      param: 'versions',
    });
    expect((await admin('POST', R, { ...base, versions: [1], models: ['gpt-17'] })).status).toBe(
      400,
    );
    expect((await admin('POST', R, { ...base, versions: [1, 1] })).status).toBe(400);

    const queued = await admin('POST', R, { ...base, versions: [1, 2] });
    expect(queued.status).toBe(201);
    expect(queued.body.run).toMatchObject({
      status: 'queued',
      versions: [1, 2],
      dataset_version: 1,
      settings: { temperature: 0, fallback: 'off', cache: 'no-cache, no-store', route: 'eval' },
      progress: { done: 0, total: 20 },
    });
    runId = queued.body.run.id;

    const received = mock.received.length;
    const executor = new RunExecutor({
      store: new PgRunStore(pg, { teamId: owner.id }),
      gateway: new HttpGateway({ baseUrl: gw.url, apiKey: evalTeam.key, timeoutMs: 10_000 }),
      logger: silent,
      concurrency: 3,
      staleMs: 60_000,
      maxRetries: 1,
    });
    expect(await executor.runOnce(new AbortController().signal)).toBe(true);

    // What reached the model: the exact version, temperature 0, the named model.
    const sent = mock.received.slice(received);
    expect(sent).toHaveLength(20);
    expect(sent.every((b) => b.temperature === 0)).toBe(true);
    expect(new Set(sent.map((b) => b.model))).toEqual(new Set(['mock-fast', 'mock-quality']));

    const report = await admin('GET', `${R}/${runId}`);
    expect(report.body.run).toMatchObject({
      status: 'succeeded',
      progress: { done: 20, total: 20 },
    });
    const cell = (v: number, m: string) =>
      report.body.comparison.find(
        (c: { version: number; model: string }) => c.version === v && c.model === m,
      );
    // v1 refunds the two late orders: 3 of 5. v2 gets all 5, fenced JSON or not.
    expect(cell(1, 'mock-fast')).toMatchObject({ n: 5, correct: 3, accuracy: 0.6, errors: 0 });
    expect(cell(2, 'mock-fast')).toMatchObject({ n: 5, correct: 5, accuracy: 1 });
    expect(cell(2, 'mock-quality')).toMatchObject({ n: 5, correct: 5, accuracy: 1 });
    expect(report.body.comparison.filter((c: { is_best: boolean }) => c.is_best)).toHaveLength(1);
    // 3/5 against 5/5 is still within noise: five cases cannot separate them (§11.2).
    expect(cell(1, 'mock-fast')).toMatchObject({
      ci95: { low: 0.2307, high: 0.8824 },
      within_noise: true,
    });

    const wrong = await admin('GET', `${R}/${runId}/results?version=1&model=mock-fast`);
    expect(wrong.body.data).toHaveLength(5);
    const late = wrong.body.data.find((r: { case: string }) => r.case === 'late');
    expect(late).toMatchObject({ correct: false, valid_json: true, http_status: 200 });
    expect(late.detail).toContain('not_eligible');
    expect((await admin('GET', `${R}/${runId}/results?version=3`)).status).toBe(400);

    // Each call is an ordinary traced gateway request of the eval team, grouped by run.
    const trace = traces.events.find((e) => e.requestId === late.request_id)!;
    expect(trace).toMatchObject({
      teamId: evalTeam.id,
      route: 'eval',
      sessionId: `eval-${runId}`,
      pinned: true,
      fallback: false,
    });
  });

  it('cost: each cell is priced from the ledger, joined on the request id', async () => {
    const rows = (
      await admin(
        'GET',
        `/teams/${owner.id}/evals/runs/${runId}/results?version=2&model=mock-quality`,
      )
    ).body.data as Array<{ request_id: string }>;
    const client = await pg.connect();
    try {
      await client.query('BEGIN'); // rolled back: the ledger is append-only
      const pricing = newId();
      await client.query(
        `INSERT INTO platform.provider_pricing
           (id, provider, model, input_per_1m, output_per_1m, usd_inr_rate, usd_inr_rate_date,
            usd_inr_rate_source, price_source, price_checked_on, effective_from, effective_to)
         VALUES ($1, 'test', $2, 0.17, 0.36, 92.3532, '2026-12-21', 'RBI', 'test', '2026-12-22', '2026-01-01', NULL)`,
        [pricing, `evals-test-${newId()}`],
      );
      for (const [i, r] of rows.slice(0, 2).entries()) {
        await client.query(
          `INSERT INTO platform.usage_ledger
             (id, request_id, team_id, kind, provider, model, pricing_id, usd_inr_rate,
              prompt_tokens, completion_tokens, cost_usd, cost_inr, created_at)
           VALUES ($1, $2, $3, 'charge', 'mock', 'mock-quality', $4, 92.3532, 10, 5, 0, $5, now())`,
          [
            newId(),
            r.request_id,
            evalTeam.id,
            pricing,
            i === 0 ? '0.0000000000000001' : '0.0100000000000000',
          ],
        );
      }
      const costs = await evalsRepository.cellCosts(client, runId);
      expect(costs).toHaveLength(1);
      expect(costs[0]).toMatchObject({
        model: 'mock-quality',
        costInr: '0.0100000000000001', // exact: no float anywhere
        charged: 2,
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('promotion from the run, the history, rollback; the gateway follows each move', async () => {
    const ask = () =>
      chat(owner.key, {
        prompt: { name: 'refund-it', variables: { order_id: 'G-2', facts: 'days=40' } },
      });
    const notOurs = await admin('PUT', P('/labels/production'), {
      version: 2,
      reason: 'x',
      eval_run_id: randomUUID(),
    });
    expect(notOurs.body.error.code).toBe('invalid_eval_run');

    const promoted = await admin('PUT', P('/labels/production'), {
      version: 2,
      reason: 'v2 scored 5/5 vs 3/5',
      eval_run_id: runId,
    });
    expect(promoted.body).toMatchObject({ changed: true, labels: { production: 2 } });
    await vi.waitFor(
      async () => {
        await ask();
        expect(lastSystem()).toContain('IN ORDER');
      },
      { timeout: 5_000, interval: 50 },
    );

    const rollback = await admin('PUT', P('/labels/production'), {
      version: 1,
      reason: 'rollback: latency',
    });
    expect(rollback.body.changed).toBe(true);
    const again = await admin('PUT', P('/labels/production'), { version: 1, reason: 'same again' });
    expect(again.body.changed).toBe(false); // nothing moved, nothing recorded

    const history = (await admin('GET', P())).body.promotions;
    expect(
      history.map((h: { from_version: number | null; to_version: number }) => [
        h.from_version,
        h.to_version,
      ]),
    ).toEqual([
      [2, 1],
      [1, 2],
      [null, 1],
    ]);
    expect(history[1]).toMatchObject({
      eval_run_id: runId,
      reason: 'v2 scored 5/5 vs 3/5',
      actor: 'admin_token',
    });
    await vi.waitFor(
      async () => {
        await ask();
        expect(lastSystem()).not.toContain('IN ORDER');
      },
      { timeout: 5_000, interval: 50 },
    );
  });

  it('queue: concurrent runners never claim the same run; an abandoned run is taken over and resumed', async () => {
    const queued = await admin('POST', `/teams/${owner.id}/evals/runs`, {
      prompt: 'refund-it',
      versions: [2],
      models: ['mock-quality'],
      dataset: 'refund-it-cases',
    });
    const id = queued.body.run.id as string;
    const a = new PgRunStore(pg, { teamId: owner.id });
    const b = new PgRunStore(pg, { teamId: owner.id });
    const claims = await Promise.all([a.claim(60_000), b.claim(60_000)]);
    expect(claims.filter(Boolean).map((r) => r!.id)).toEqual([id]);

    // Running, heartbeat fresh: nobody else may take it.
    expect(await a.claim(60_000)).toBeUndefined();
    // Its runner died: the heartbeat goes stale, and the run is resumed elsewhere.
    await pg.query(
      `UPDATE platform.eval_runs SET heartbeat_at = now() - interval '10 minutes' WHERE id = $1`,
      [id],
    );
    const executor = new RunExecutor({
      store: a,
      gateway: new HttpGateway({ baseUrl: gw.url, apiKey: evalTeam.key, timeoutMs: 10_000 }),
      logger: silent,
      concurrency: 2,
      staleMs: 60_000,
      maxRetries: 0,
    });
    expect(await executor.runOnce(new AbortController().signal)).toBe(true);
    const report = await admin('GET', `/teams/${owner.id}/evals/runs/${id}`);
    expect(report.body.run).toMatchObject({ status: 'succeeded', progress: { done: 5, total: 5 } });
    expect(report.body.comparison[0]).toMatchObject({ accuracy: 1, is_best: true });
  });
});
