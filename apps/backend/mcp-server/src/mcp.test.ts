import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createLogger } from '@tomato/observability';
import { afterEach, describe, expect, it } from 'vitest';
import { loadMcpEnv } from './config/env';
import { ControlPlaneError, type ControlPlaneApi } from './control-plane-client';
import { createHttpHandler, createMcpServer, sameToken } from './mcp';

const TEAM = { id: '11111111-1111-4111-8111-111111111111', name: 'payments', status: 'active' };
const RUN = '22222222-2222-4222-8222-222222222222';

interface Call {
  method: string;
  path: string;
  arg?: unknown;
}

/** A control plane that answers from a table and records every call. */
function fakeApi(overrides: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const answers: Record<string, unknown> = {
    'GET /teams': { data: [TEAM] },
    [`GET /teams/${TEAM.id}/prompts/refund`]: {
      prompt: { name: 'refund', description: null, labels: { production: 2 } },
      versions: [{ version: 3 }, { version: 2 }, { version: 1 }],
      promotions: [],
    },
    [`GET /teams/${TEAM.id}/datasets/cases`]: {
      dataset: { name: 'cases' },
      versions: [
        { version: 1, case_count: 10 },
        { version: 2, case_count: 12 },
      ],
    },
    [`POST /teams/${TEAM.id}/evals/runs`]: { run: { id: RUN, status: 'queued' } },
    [`PUT /teams/${TEAM.id}/prompts/refund/labels/production`]: { label: 'production', version: 1 },
    ...overrides,
  };
  const answer = (method: string, path: string, arg?: unknown) => {
    calls.push({ method, path, arg });
    const a = answers[`${method} ${path}`];
    if (a instanceof Error) return Promise.reject(a);
    if (a === undefined)
      return Promise.reject(new ControlPlaneError(404, 'not_found', `no ${path}`));
    return Promise.resolve(a);
  };
  const api: ControlPlaneApi = {
    get: <T>(path: string, query?: Record<string, string | number | undefined>) =>
      answer('GET', path, query) as Promise<T>,
    post: <T>(path: string, body: unknown) => answer('POST', path, body) as Promise<T>,
    put: <T>(path: string, body: unknown) => answer('PUT', path, body) as Promise<T>,
  };
  return { api, calls };
}

async function connect(api: ControlPlaneApi, opts: { readOnly?: boolean } = {}) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(api, opts).connect(serverSide);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}

const textOf = (r: Awaited<ReturnType<Client['callTool']>>) =>
  (r.content as Array<{ type: string; text: string }>)[0]!.text;

describe('mcp tools', () => {
  it('lists every tool, the two write tools marked as such', async () => {
    const client = await connect(fakeApi().api);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'compare_eval_runs',
      'get_prompt',
      'get_trace',
      'list_eval_runs',
      'list_teams',
      'promote_prompt',
      'provider_health',
      'run_eval',
      'search_traces',
      'team_usage',
      'top_spending_teams',
    ]);
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name);
    expect(readOnly).not.toContain('run_eval');
    expect(readOnly).not.toContain('promote_prompt');
    expect(readOnly).toHaveLength(9);
  });

  it('read-only: only the 9 read tools exist, and a write tool cannot be called', async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api, { readOnly: true });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(9);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    expect(client.getInstructions()).toContain('read-only');
    const r = await client.callTool({
      name: 'promote_prompt',
      arguments: {
        team: 'payments',
        prompt: 'refund',
        label: 'production',
        version: 1,
        reason: 'x',
        confirm: true,
      },
    });
    expect(r.isError).toBe(true);
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('run_eval previews without starting anything, and starts only with confirm', async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const args = {
      team: 'Payments',
      prompt: 'refund',
      versions: [1, 2],
      models: ['m1'],
      dataset: 'cases',
    };

    const preview = JSON.parse(
      textOf(await client.callTool({ name: 'run_eval', arguments: args })),
    );
    expect(preview).toMatchObject({
      preview: true,
      calls: 24,
      would_start: { dataset_version: 2 },
    });
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);

    const done = await client.callTool({ name: 'run_eval', arguments: { ...args, confirm: true } });
    expect(JSON.parse(textOf(done))).toMatchObject({ started: true, run: { id: RUN } });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.path).toBe(`/teams/${TEAM.id}/evals/runs`);
    expect(post.arg).toEqual({
      prompt: 'refund',
      versions: [1, 2],
      models: ['m1'],
      dataset: 'cases',
    });
  });

  it('promote_prompt names a rollback in its preview and changes the label only with confirm', async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const args = {
      team: TEAM.id,
      prompt: 'refund',
      version: 1,
      reason: 'v2 regressed',
      eval_run_id: RUN,
    };

    const preview = JSON.parse(
      textOf(await client.callTool({ name: 'promote_prompt', arguments: args })),
    );
    expect(preview).toMatchObject({
      preview: true,
      kind: 'rollback',
      change: { label: 'production', from_version: 2, to_version: 1 },
    });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);

    await client.callTool({ name: 'promote_prompt', arguments: { ...args, confirm: true } });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.arg).toEqual({ version: 1, reason: 'v2 regressed', eval_run_id: RUN });
  });

  it('refuses a version the prompt does not have, before any change', async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const r = await client.callTool({
      name: 'promote_prompt',
      arguments: { team: 'payments', prompt: 'refund', version: 9, reason: 'x', confirm: true },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('no version 9');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('turns control-plane refusals into tool errors the assistant can explain', async () => {
    const forbidden = new ControlPlaneError(403, 'forbidden', 'Platform admins only.');
    const client = await connect(fakeApi({ 'GET /analytics/spend': forbidden }).api);
    const r = await client.callTool({ name: 'top_spending_teams', arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe('Not allowed for this identity (forbidden): Platform admins only.');

    const unknown = await client.callTool({ name: 'team_usage', arguments: { team: 'nope' } });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain('Teams: payments');
  });

  it('ranks spend and names the platform account', async () => {
    const spend = {
      window: { name: '24h' },
      total: { cost_inr: '3.5', requests: 3 },
      data: [
        { team_id: TEAM.id, team_name: 'payments', cost_inr: '1.25', requests: 2 },
        { team_id: null, team_name: null, cost_inr: '2.25', requests: 1 },
      ],
    };
    const { api, calls } = fakeApi({ 'GET /analytics/spend': spend });
    const client = await connect(api);
    const r = JSON.parse(
      textOf(await client.callTool({ name: 'top_spending_teams', arguments: { limit: 5 } })),
    );
    expect(r.teams.map((t: { team: string }) => t.team)).toEqual([
      'Platform account (shadow traffic)',
      'payments',
    ]);
    expect(calls[0]!.arg).toEqual({ window: '24h', group_by: 'team' });
  });

  it('validates tool arguments before calling the control plane', async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const r = await client.callTool({ name: 'search_traces', arguments: { status: 'nonsense' } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('mcp http transport', () => {
  const TOKEN = 'a'.repeat(40);
  let http: Server | undefined;
  afterEach(() => new Promise<void>((done) => (http ? http.close(() => done()) : done())));

  async function start(readOnly = false) {
    const logger = createLogger({ service: 'test', level: 'silent' });
    http = createServer(createHttpHandler({ api: fakeApi().api, token: TOKEN, logger, readOnly }));
    await new Promise<void>((done) => http!.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  }
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const headers = (token?: string) => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(token && { authorization: `Bearer ${token}` }),
  });

  it('needs the bearer token, and is POST only', async () => {
    const base = await start();
    const body = JSON.stringify(rpc);
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: headers(), body })).status).toBe(
      401,
    );
    expect(
      (await fetch(`${base}/mcp`, { method: 'POST', headers: headers('b'.repeat(40)), body }))
        .status,
    ).toBe(401);
    expect((await fetch(`${base}/mcp`, { headers: headers(TOKEN) })).status).toBe(405);
    expect((await fetch(`${base}/other`, { headers: headers(TOKEN) })).status).toBe(404);
  });

  it('answers a tools/list over Streamable HTTP', async () => {
    const base = await start();
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: headers(TOKEN),
      body: JSON.stringify(rpc),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('promote_prompt');
  });

  it('read-only over HTTP: the write tools are not listed', async () => {
    const base = await start(true);
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: headers(TOKEN),
      body: JSON.stringify(rpc),
    });
    const text = await res.text();
    expect(text).toContain('top_spending_teams');
    expect(text).not.toContain('promote_prompt');
    expect(text).not.toContain('run_eval');
  });

  it('refuses a body that is not JSON', async () => {
    const base = await start();
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: headers(TOKEN),
      body: '{nope',
    });
    expect(res.status).toBe(400);
  });
});

describe('mcp env and token check', () => {
  it('compares tokens of any length without throwing', () => {
    expect(sameToken('abc', 'abc')).toBe(true);
    expect(sameToken('abc', 'abcd')).toBe(false);
  });

  it('needs an identity, and a token for http', () => {
    expect(() => loadMcpEnv({})).toThrow(/ADMIN_TOKEN/);
    expect(() => loadMcpEnv({ ADMIN_TOKEN: 'x'.repeat(32), MCP_TRANSPORT: 'http' })).toThrow(
      /MCP_HTTP_TOKEN/,
    );
    expect(() =>
      loadMcpEnv({ MCP_USER_EMAIL: 'a@example.com', ADMIN_TOKEN: 'x'.repeat(32) }),
    ).toThrow(/together/);
    expect(loadMcpEnv({ ADMIN_TOKEN: 'x'.repeat(32) })).toMatchObject({
      MCP_TRANSPORT: 'stdio',
      MCP_HTTP_PORT: 8083,
      MCP_READ_ONLY: false,
    });
    expect(loadMcpEnv({ ADMIN_TOKEN: 'x'.repeat(32), MCP_READ_ONLY: 'true' }).MCP_READ_ONLY).toBe(
      true,
    );
  });
});
