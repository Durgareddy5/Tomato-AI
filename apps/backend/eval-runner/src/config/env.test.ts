import { EnvValidationError, generateApiKey } from '@tomato/core';
import { describe, expect, it } from 'vitest';
import { loadEvalRunnerEnv } from './env';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  EVAL_RUNNER_API_KEY: generateApiKey().key,
};

describe('eval runner env', () => {
  it('needs Postgres and a key, not Redis; defaults suit the free tiers', () => {
    const env = loadEvalRunnerEnv(base);
    expect(env).toMatchObject({
      GATEWAY_URL: 'http://127.0.0.1:8080',
      EVAL_CONCURRENCY: 3,
      EVAL_POLL_MS: 2_000,
      EVAL_CALL_TIMEOUT_MS: 120_000,
      EVAL_STALE_MS: 120_000,
      EVAL_MAX_RETRIES: 4,
    });
    expect('REDIS_URL' in env).toBe(false);
  });

  it('refuses a missing or malformed key, and never echoes it', () => {
    expect(() => loadEvalRunnerEnv({ DATABASE_URL: base.DATABASE_URL })).toThrow(
      EnvValidationError,
    );
    try {
      loadEvalRunnerEnv({ ...base, EVAL_RUNNER_API_KEY: 'sk-not-ours-secret' });
      expect.unreachable();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('EVAL_RUNNER_API_KEY');
      expect(message).not.toContain('sk-not-ours-secret');
    }
  });

  it('bounds concurrency and the stale window', () => {
    expect(() => loadEvalRunnerEnv({ ...base, EVAL_CONCURRENCY: '0' })).toThrow(EnvValidationError);
    expect(() => loadEvalRunnerEnv({ ...base, EVAL_CONCURRENCY: '17' })).toThrow(
      EnvValidationError,
    );
    expect(() => loadEvalRunnerEnv({ ...base, EVAL_STALE_MS: '5000' })).toThrow(EnvValidationError);
  });
});
