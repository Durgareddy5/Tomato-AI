import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger';

function captureLogger() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(JSON.parse(chunk.toString()));
      callback();
    },
  });
  const logger = createLogger({ service: 'test', level: 'debug', destination });
  return { logger, lines };
}

describe('createLogger', () => {
  it('writes structured JSON with the service name and a string level', () => {
    const { logger, lines } = captureLogger();
    logger.info({ team: 'refunds' }, 'hello');
    expect(lines[0]).toMatchObject({
      service: 'test',
      level: 'info',
      team: 'refunds',
      msg: 'hello',
    });
  });

  it('redacts secrets wherever they appear', () => {
    const { logger, lines } = captureLogger();
    logger.info({
      req: { headers: { authorization: 'Bearer tk_live_abc' } },
      apiKey: 'tk_live_abc',
      provider: { api_key: 'gsk_secret' },
      password: 'hunter2',
    });
    const line = JSON.stringify(lines[0]);
    expect(line).not.toContain('tk_live_abc');
    expect(line).not.toContain('gsk_secret');
    expect(line).not.toContain('hunter2');
    expect(line).toContain('[REDACTED]');
  });
});
