import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'apps/backend/*/src/**/*.test.ts',
      'apps/frontend/*/src/**/*.test.ts',
      'tests/**/*.test.ts',
    ],
    environment: 'node',
    // Loads .env for local runs. Integration tests (tests/integration) need
    // Postgres + Redis: they skip when DATABASE_URL/REDIS_URL are missing,
    // except in CI, where REQUIRE_INTEGRATION=1 turns a skip into a failure.
    setupFiles: ['tests/setup-env.ts'],
    passWithNoTests: false,
  },
});
