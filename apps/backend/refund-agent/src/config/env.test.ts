import { describe, expect, it } from 'vitest';
import { cookieSecure, loadRefundAgentEnv } from './env';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  REFUND_AGENT_API_KEY: `tk_live_${'a'.repeat(43)}`,
  REFUND_AGENT_SECRET: 'x'.repeat(32),
};

describe('refund agent env', () => {
  it('applies the defaults', () => {
    const env = loadRefundAgentEnv(base);
    expect(env).toMatchObject({
      REFUND_AGENT_PORT: 8082,
      GATEWAY_URL: 'http://127.0.0.1:8080',
      REFUND_AGENT_MODEL: 'auto',
      REFUND_AGENT_PROMPT: 'refund-agent',
      REFUND_AGENT_PROMPT_LABEL: 'production',
      REFUND_SESSION_TTL_HOURS: 12,
    });
  });

  it('requires a well-formed key and a long secret', () => {
    expect(() => loadRefundAgentEnv({ ...base, REFUND_AGENT_API_KEY: 'sk-123' })).toThrow(
      /REFUND_AGENT_API_KEY/,
    );
    expect(() => loadRefundAgentEnv({ ...base, REFUND_AGENT_SECRET: 'short' })).toThrow(
      /REFUND_AGENT_SECRET/,
    );
  });

  it('secure cookies: on in production unless explicitly off, off in development unless on', () => {
    expect(cookieSecure(loadRefundAgentEnv({ ...base, NODE_ENV: 'production' }))).toBe(true);
    expect(
      cookieSecure(
        loadRefundAgentEnv({ ...base, NODE_ENV: 'production', REFUND_COOKIE_SECURE: 'false' }),
      ),
    ).toBe(false);
    expect(cookieSecure(loadRefundAgentEnv(base))).toBe(false);
    expect(cookieSecure(loadRefundAgentEnv({ ...base, REFUND_COOKIE_SECURE: '1' }))).toBe(true);
    expect(() => loadRefundAgentEnv({ ...base, REFUND_COOKIE_SECURE: 'yes' })).toThrow();
  });
});
