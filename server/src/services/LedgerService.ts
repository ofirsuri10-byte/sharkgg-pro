import { Prisma, type Ledger } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { NotFoundError, ValidationError } from './errors';
import type { Db } from './TransactionLedgerService';

/**
 * LedgerService — append-only financial records.
 *
 * Every completed cash-game session for a player produces one Ledger row: how
 * many cents they won or lost (`balanceChangeCents`, may be negative) and how
 * much rake their play generated (`rakeGeneratedCents`, always >= 0). The Monday
 * "Shark Settlements" job and the agent reports read exclusively from this table.
 */

export interface RecordPlayerSessionInput {
  userId: string;
  clubId: string;
  /** Net won (+) or lost (-) in the session, cents. */
  balanceChangeCents: bigint;
  /** Rake the session generated for the club, cents. Must be >= 0. */
  rakeGeneratedCents: bigint;
  /** The table this row happened at, if known (Sprint 16 — per-table analytics). */
  tableId?: string | null;
}

/**
 * Create a single Ledger entry for a player's session.
 *
 * Pass `tableId` so this row can be attributed to a specific table for the
 * `GET /analytics` per-table `sessions` breakdown (Sprint 16) — omit it only
 * for rake that genuinely isn't tied to one table. Pass `db` (a `$transaction`
 * callback's `tx`) to compose this with other writes atomically — e.g.
 * `TableController` records the rake and distributes agent commissions in one
 * transaction so a crash can't do one without the other. `db` defaults to the
 * bare client for the common single-write case.
 *
 * Both amounts are integer **cents**.
 *
 * @throws {ValidationError} if `rakeGeneratedCents` is negative.
 * @throws {NotFoundError}   if the user, club, or table does not exist (FK violation).
 */
export async function recordPlayerSession(
  userId: string,
  clubId: string,
  balanceChangeCents: bigint,
  rakeGeneratedCents: bigint,
  tableId?: string | null,
  db: Db = prisma,
  handNumber?: number | null,
): Promise<Ledger> {
  if (typeof balanceChangeCents !== 'bigint' || typeof rakeGeneratedCents !== 'bigint') {
    throw new ValidationError('balanceChangeCents and rakeGeneratedCents must be bigint');
  }
  if (rakeGeneratedCents < 0n) {
    throw new ValidationError('rakeGeneratedCents cannot be negative');
  }

  try {
    return await db.ledger.create({
      data: {
        userId,
        clubId,
        balanceChangeCents,
        rakeGeneratedCents,
        tableId: tableId ?? null,
        handNumber: handNumber ?? null,
      },
    });
  } catch (err) {
    // P2003 = foreign key constraint failed -> the userId, clubId, or tableId is unknown.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2003'
    ) {
      throw new NotFoundError(
        'user, club, or table',
        `${userId} / ${clubId} / ${tableId ?? 'none'}`,
      );
    }
    throw err;
  }
}
