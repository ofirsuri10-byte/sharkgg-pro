import { Prisma, type TransactionLedger, type TransactionType } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, centsToChipAmount } from '../poker/money';
import { NotFoundError, ValidationError } from './errors';

/**
 * TransactionLedgerService — append-only record of every chip movement in a
 * club (agent deposits/withdrawals, table buy-ins and cash-outs, manual
 * adjustments).
 *
 * `recordTransaction` is written to run **inside** a caller's `$transaction`
 * alongside the `ClubMember.chipsCents` mutation, so a balance change and its ledger
 * row commit or roll back together. Never call it on its own for a balance move.
 */

/** A Prisma client or an interactive-transaction client. */
export type Db = Prisma.TransactionClient | typeof prisma;

export interface RecordTransactionInput {
  /** The player whose balance moved. */
  userId: string;
  clubId: string;
  /** Signed delta actually applied to the balance, integer cents (non-zero). */
  amountCents: number;
  type: TransactionType;
  /** Optional context (table id, deposit-request id, operator note, …). */
  memo?: string | null;
  /** The agent/owner who performed the movement; null for system moves. */
  actorId?: string | null;
}

export interface TransactionView {
  id: string;
  userId: string;
  clubId: string;
  /** Signed delta, integer cents — the authoritative value. */
  amountCents: number;
  /** Same delta in chips (`amountCents / 100`, e.g. `714.11`) — display only. */
  amount: number;
  type: TransactionType;
  memo: string | null;
  actorId: string | null;
  /** ISO-8601 */
  createdAt: string;
}

export async function recordTransaction(
  db: Db,
  input: RecordTransactionInput,
): Promise<TransactionLedger> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents === 0) {
    throw new ValidationError('transaction amount must be a non-zero whole number of cents');
  }

  try {
    return await db.transactionLedger.create({
      data: {
        userId: input.userId,
        clubId: input.clubId,
        amountCents: input.amountCents,
        type: input.type,
        memo: input.memo ?? null,
        actorId: input.actorId ?? null,
      },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2003'
    ) {
      throw new NotFoundError(
        'user or club',
        `${input.userId} / ${input.clubId}`,
      );
    }
    throw err;
  }
}

export function toTransactionView(row: TransactionLedger): TransactionView {
  const amountCents = centsFromDb(row.amountCents);
  return {
    id: row.id,
    userId: row.userId,
    clubId: row.clubId,
    amountCents,
    amount: centsToChipAmount(amountCents),
    type: row.type,
    memo: row.memo,
    actorId: row.actorId,
    createdAt: row.createdAt.toISOString(),
  };
}
