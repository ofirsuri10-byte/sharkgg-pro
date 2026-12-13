import { PrismaClient } from '@prisma/client';

/**
 * A single shared PrismaClient for the whole server process.
 *
 * In dev, `tsx watch` reloads the module graph on every change; without the
 * `globalThis` cache each reload would open a new connection pool and eventually
 * exhaust the database's connection limit. In production the module is evaluated
 * once, so the cache is a no-op.
 */
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log:
      process.env.NODE_ENV === 'production'
        ? ['error']
        : ['warn', 'error'],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
