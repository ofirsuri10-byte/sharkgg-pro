import { inject } from 'vitest';

/**
 * Runs before every integration test file, before it imports anything: point
 * Prisma (and `lib/config`'s dotenv, which never overrides) at the isolated
 * test database prepared by `test/globalSetup.ts`.
 */
process.env.DATABASE_URL = inject('testDatabaseUrl');
process.env.NODE_ENV = 'test';
delete process.env.ALLOW_MOCK_PAYMENTS;
