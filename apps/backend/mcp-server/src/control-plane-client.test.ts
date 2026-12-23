import { describe, expect, it } from 'vitest';
import { ControlPlaneClient, ControlPlaneError } from './control-plane-client';

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** A fetch that answers from a queue and records each request. */
function fakeFetch(responses: Array<() => Response>) {
  const seen: Seen[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    seen.push({
      method: init.method ?? 'GET',
      url,
      headers: init.headers as Record<string, string>,
      ...(typeof init.body === 'string' && { body: init.body }),
    });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next();
  }) as unknown as typeof fetch;
  return { impl, seen };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const loggedIn = (value: string) =>
  json(
    200,
    { user: {} },
    { 'set-cookie': `__Host-tomato_admin=${value}; Path=/; HttpOnly; Secure` },
  );

const USER = { kind: 'user', email: 'a@example.com', password: 'pw' } as const;

describe('ControlPlaneClient', () => {
  it('sends the admin token and query, and JSON bodies on changes', async () => {
    const { impl, seen } = fakeFetch([() => json(200, { data: [] }), () => json(201, { run: {} })]);
    const c = new ControlPlaneClient(
      'http://cp',
      { kind: 'admin_token', token: 't'.repeat(32) },
      1000,
      impl,
    );
    await c.get('/traces', { window: '1h', team_id: undefined, limit: 5 });
    await c.post('/teams/x/evals/runs', { a: 1 });
    expect(seen[0]).toMatchObject({ method: 'GET', url: 'http://cp/api/traces?window=1h&limit=5' });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${'t'.repeat(32)}`);
    expect(seen[1]).toMatchObject({ method: 'POST', body: '{"a":1}' });
    expect(seen[1]!.headers['content-type']).toBe('application/json');
  });

  it('signs in once as the user, sends the cookie, and signs in again after a 401', async () => {
    const { impl, seen } = fakeFetch([
      () => loggedIn('one'),
      () => json(200, { data: 1 }),
      () => json(401, { error: { message: 'expired', code: 'unauthorized' } }),
      () => loggedIn('two'),
      () => json(200, { data: 2 }),
    ]);
    const c = new ControlPlaneClient('http://cp', USER, 1000, impl);
    expect(await c.get('/teams')).toEqual({ data: 1 });
    expect(await c.get('/teams')).toEqual({ data: 2 });
    expect(seen.map((s) => `${s.method} ${s.url.replace('http://cp/api', '')}`)).toEqual([
      'POST /auth/login',
      'GET /teams',
      'GET /teams',
      'POST /auth/login',
      'GET /teams',
    ]);
    expect(seen[1]!.headers.cookie).toBe('__Host-tomato_admin=one');
    expect(seen[4]!.headers.cookie).toBe('__Host-tomato_admin=two');
    expect(JSON.parse(seen[0]!.body!)).toEqual({ email: 'a@example.com', password: 'pw' });
  });

  it("gives the control plane's error, and does not loop on a wrong password", async () => {
    const { impl, seen } = fakeFetch([
      () =>
        json(401, { error: { message: 'Wrong email or password.', code: 'invalid_credentials' } }),
    ]);
    const c = new ControlPlaneClient('http://cp', USER, 1000, impl);
    const error = await c.get('/teams').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).toMatchObject({
      status: 401,
      code: 'invalid_credentials',
      message: 'Wrong email or password.',
    });
    expect(seen).toHaveLength(1);
  });

  it('maps a non-JSON failure to its status', async () => {
    const { impl } = fakeFetch([() => new Response('bad gateway', { status: 502 })]);
    const c = new ControlPlaneClient(
      'http://cp',
      { kind: 'admin_token', token: 't'.repeat(32) },
      1000,
      impl,
    );
    await expect(c.get('/teams')).rejects.toMatchObject({ status: 502, code: null });
  });
});
