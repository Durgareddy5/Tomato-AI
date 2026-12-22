import { describe, expect, it } from 'vitest';
import { loadGatewayEnv } from './env';

const minimal = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  KEY_HASH_PEPPER: 'x'.repeat(32),
  ENABLE_MOCK_PROVIDER: 'true',
};

describe('gateway env: output caps', () => {
  it('defaults to a 4,096-token cap and no per-model overrides', () => {
    const env = loadGatewayEnv(minimal);
    expect(env.DEFAULT_MAX_OUTPUT_TOKENS).toBe(4096);
    expect(env.DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL).toEqual({});
    expect(
      loadGatewayEnv({ ...minimal, DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL: '  ' })
        .DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL,
    ).toEqual({});
  });

  it('parses per-model overrides from JSON', () => {
    const env = loadGatewayEnv({
      ...minimal,
      DEFAULT_MAX_OUTPUT_TOKENS: '2048',
      DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL: '{"openai/gpt-oss-120b":8192}',
    });
    expect(env.DEFAULT_MAX_OUTPUT_TOKENS).toBe(2048);
    expect(env.DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL).toEqual({ 'openai/gpt-oss-120b': 8192 });
  });

  it.each([
    ['not JSON', '{gpt:1}'],
    ['a non-integer cap', '{"m":1.5}'],
    ['a zero cap', '{"m":0}'],
    ['a string cap', '{"m":"4096"}'],
  ])('refuses to start with %s', (_label, value) => {
    expect(() => loadGatewayEnv({ ...minimal, DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL: value })).toThrow(
      /DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL/,
    );
  });
});

describe('gateway env: replicas', () => {
  it('defaults to 1 and accepts a count', () => {
    expect(loadGatewayEnv(minimal).GATEWAY_REPLICAS).toBe(1);
    expect(loadGatewayEnv({ ...minimal, GATEWAY_REPLICAS: '3' }).GATEWAY_REPLICAS).toBe(3);
  });

  it.each(['0', '1.5', 'two'])('refuses GATEWAY_REPLICAS=%s', (value) => {
    expect(() => loadGatewayEnv({ ...minimal, GATEWAY_REPLICAS: value })).toThrow(
      /GATEWAY_REPLICAS/,
    );
  });
});
