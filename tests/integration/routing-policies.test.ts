import { createPgPool } from '@tomato/db';
import { afterAll, describe, expect, it } from 'vitest';
import { loadRoutingPolicies } from '../../apps/backend/gateway/src/routing/routing-policy.repository';
import { hasInfra, integrationEnv } from './infra';

describe.skipIf(!hasInfra)('routing policies (real Postgres)', () => {
  const pg = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it',
  });
  afterAll(() => pg.end());

  it('loads the platform default policy with Qwen as the last fallback (migrations 003 + 004)', async () => {
    const policies = await loadRoutingPolicies(pg);
    const platform = policies.find((p) => p.teamId === null && p.route === null);
    expect(platform).toMatchObject({ strategy: 'cheapest', timeoutMs: 60_000 });
    expect(platform?.entries.map((e) => [e.position, e.provider, e.model, e.role])).toEqual([
      [0, 'gemini', 'gemini-3.1-flash-lite', 'primary'],
      [1, 'groq', 'openai/gpt-oss-20b', 'primary'],
      [2, 'gemini', 'gemini-3.5-flash-lite', 'fallback'],
      [3, 'groq', 'qwen/qwen3.8-27b', 'fallback'],
    ]);
  });
});
