import { execFileSync } from 'node:child_process';
import path from 'node:path';

import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import type { TestProject } from 'vitest/node';

/**
 * Integration-test database bootstrap (runs once, before any integration file).
 *
 *   1. Pick the test DB: `TEST_DATABASE_URL` if set, otherwise
 *      `DATABASE_URL` (from env or `server/.env`) with the database name
 *      replaced by `shark_poker_test` — same server, separate database.
 *   2. Safety: refuse to run if that resolves to the dev `DATABASE_URL`, or if
 *      the database name doesn't contain "test" — this setup truncates it.
 *   3. `prisma migrate deploy` against it (creates the database if missing).
 *   4. Truncate every table except `_prisma_migrations` and the migration-
 *      seeded reference data (`club_level_configs`), so each run starts clean.
 *
 * The URL is handed to test workers via `provide('testDatabaseUrl')`;
 * `test/integration/setupEnv.ts` points `DATABASE_URL` at it before anything
 * imports Prisma.
 */

const SERVER_DIR = path.resolve(__dirname, '..');
const DEFAULT_TEST_DB = 'shark_poker_test';
/** Seeded by migrations — must survive the truncate. */
const KEEP_TABLES = new Set(['_prisma_migrations', 'club_level_configs']);

declare module 'vitest' {
  export interface ProvidedContext {
    testDatabaseUrl: string;
  }
}

export function resolveTestDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const explicit = env.TEST_DATABASE_URL?.trim();
  const devUrl = env.DATABASE_URL?.trim();
  let testUrl: string;
  if (explicit) {
    testUrl = explicit;
  } else {
    if (!devUrl) {
      throw new Error(
        'integration tests need TEST_DATABASE_URL, or DATABASE_URL to derive a shark_poker_test database from',
      );
    }
    const u = new URL(devUrl);
    u.pathname = `/${DEFAULT_TEST_DB}`;
    testUrl = u.toString();
  }

  const dbName = decodeURIComponent(new URL(testUrl).pathname.replace(/^\//, ''));
  if (!/test/i.test(dbName)) {
    throw new Error(
      `refusing to use database "${dbName}" for tests — its name must contain "test" (it gets truncated)`,
    );
  }
  if (devUrl && sameDatabase(devUrl, testUrl) && !/test/i.test(new URL(devUrl).pathname)) {
    throw new Error('refusing to run tests against the dev DATABASE_URL');
  }
  return testUrl;
}

function sameDatabase(a: string, b: string): boolean {
  const ua = new URL(a);
  const ub = new URL(b);
  return ua.host === ub.host && ua.pathname === ub.pathname;
}

export default async function setup(project: TestProject): Promise<void> {
  // Don't override anything already in the environment (CI sets it explicitly).
  dotenv.config({ path: path.join(SERVER_DIR, '.env') });
  const testUrl = resolveTestDatabaseUrl(process.env);

  execFileSync(
    path.join(SERVER_DIR, 'node_modules', '.bin', 'prisma'),
    ['migrate', 'deploy'],
    {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: testUrl },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );

  const prisma = new PrismaClient({ datasourceUrl: testUrl });
  try {
    const rows = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = current_schema()
    `;
    const tables = rows.map((r) => r.tablename).filter((t) => !KEEP_TABLES.has(t));
    if (tables.length > 0) {
      await prisma.$executeRawUnsafe(
        `TRUNCATE ${tables.map((t) => `"${t.replace(/"/g, '""')}"`).join(', ')} RESTART IDENTITY CASCADE`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }

  project.provide('testDatabaseUrl', testUrl);
}
