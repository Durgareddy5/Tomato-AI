import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { baseEnvSchema, envFlag, EnvValidationError, loadEnv } from './env';

const validBase = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

describe('loadEnv', () => {
  it('parses valid env and applies defaults', () => {
    const env = loadEnv(baseEnvSchema, validBase);
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.DATABASE_URL).toBe(validBase.DATABASE_URL);
  });

  it('lists every invalid variable at once', () => {
    try {
      loadEnv(baseEnvSchema, { DATABASE_URL: 'not-a-url' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const issues = (error as EnvValidationError).issues.join('\n');
      expect(issues).toContain('DATABASE_URL');
      expect(issues).toContain('REDIS_URL');
    }
  });
});

describe('envFlag', () => {
  const schema = z.object({ FLAG: envFlag(false), ON_BY_DEFAULT: envFlag(true) });

  it('uses the default when unset', () => {
    expect(loadEnv(schema, {})).toEqual({ FLAG: false, ON_BY_DEFAULT: true });
  });

  it('accepts true/1 and false/0', () => {
    expect(loadEnv(schema, { FLAG: 'true', ON_BY_DEFAULT: '0' })).toEqual({
      FLAG: true,
      ON_BY_DEFAULT: false,
    });
    expect(loadEnv(schema, { FLAG: '1' }).FLAG).toBe(true);
  });

  it('rejects anything else instead of guessing', () => {
    expect(() => loadEnv(schema, { FLAG: 'yes' })).toThrow(EnvValidationError);
  });
});
