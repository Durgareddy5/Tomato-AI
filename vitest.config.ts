import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'apps/backend/*/src/**/*.test.ts',
      'tests/**/*.test.ts',
    ],
    environment: 'node',
    // Integration tests (Postgres/Redis) are opt-in with INTEGRATION=1, so the
    // default `pnpm test` stays fast and needs no running infrastructure.
    passWithNoTests: false,
  },
});
