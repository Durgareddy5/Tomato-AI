import { loadEnv } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import { createMockLlmServer } from '@tomato/providers';
import { z } from 'zod';

/** Standalone mock LLM process for load tests and CI (§17). */
const env = loadEnv(
  z.object({
    LOG_LEVEL: z.string().default('info'),
    MOCK_PORT: z.coerce.number().int().default(8090),
    MOCK_HOST: z.string().default('127.0.0.1'),
    MOCK_FIRST_TOKEN_MS: z.coerce.number().int().min(0).default(200),
    MOCK_TOKEN_DELAY_MS: z.coerce.number().int().min(0).default(20),
    MOCK_TOKENS: z.coerce.number().int().min(1).default(30),
  }),
);
const logger = createLogger({ service: 'mock-llm', level: env.LOG_LEVEL });
const mock = createMockLlmServer({
  firstTokenMs: env.MOCK_FIRST_TOKEN_MS,
  tokenDelayMs: env.MOCK_TOKEN_DELAY_MS,
  tokens: env.MOCK_TOKENS,
});
const url = await mock.listen(env.MOCK_PORT, env.MOCK_HOST);
logger.info(
  { url, firstTokenMs: env.MOCK_FIRST_TOKEN_MS, tokenDelayMs: env.MOCK_TOKEN_DELAY_MS },
  'mock LLM listening',
);

const stop = async () => {
  await mock.close();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
