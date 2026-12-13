import { defineConfig } from 'vitest/config';

/**
 * Two projects:
 *   • unit        — pure engine / helper tests, no database (`test/unit`).
 *   • integration — real Postgres via Prisma (`test/integration`). Runs
 *     against an isolated test database prepared by `test/globalSetup.ts`
 *     (`TEST_DATABASE_URL`, else `shark_poker_test` on DATABASE_URL's server)
 *     — never the dev database.
 *
 * `npm test` runs both; `npm run test:unit` needs no database at all.
 */
export default defineConfig({
  test: {
    // Integration files share one database and must not interleave (this is
    // a root-only option; unit files are fast enough not to care).
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/scripts/**', 'src/index.ts', 'src/types/**'],
      reporter: ['text-summary', 'text', 'json-summary'],
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['test/globalSetup.ts'],
          setupFiles: ['test/integration/setupEnv.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
