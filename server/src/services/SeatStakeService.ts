import { randomUUID } from 'node:crypto';

import { type Prisma, TransactionType } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, formatCents } from '../poker/money';
import { TableActionError, ValidationError } from './errors';
import { recordTransaction } from './TransactionLedgerService';

/**
 * SeatStakeService — the crash-safety journal of chips sitting at live tables
 * (`TableSeatStake`, see the model comment in `schema.prisma`).
 *
 * Seats and stacks live only in the server's memory. Every chip that leaves a
 * wallet for a table is mirrored here in the **same transaction** as the wallet
 * debit, and the row is the claim ticket for getting those chips back:
 *
 *   buy-in    → `openStake`        (row created, stack = buy-in)
 *   rebuy     → `setStakeStack`    (row must still exist, stack = new stack)
 *   hand end  → `syncStakesAfterHand` (update-only: never re-creates a row)
 *   cash-out  → `settleStake`      (row deleted + wallet credited + CASH_OUT row)
 *   boot      → `recoverStrandedStakes` (rows of dead processes are refunded)
 *
 * The rule that makes it safe: **only the transaction that deletes the row may
 * credit the wallet.** A graceful shutdown and the next boot's recovery can
 * therefore never both pay the same stack, and running recovery twice pays
 * nothing the second time.
 *
 * During a hand the row still holds the start-of-hand stack, so a crash
 * mid-hand voids that hand — everyone is refunded what they started it with.
 */

type Tx = Prisma.TransactionClient;

/** Identifies this server process; rows of any other id belong to a dead one. */
let bootId = randomUUID();

export function currentBootId(): string {
  return bootId;
}

/** Test hook: pretend the process restarted (every existing row becomes stranded). */
export function _simulateRestartForTests(): string {
  bootId = randomUUID();
  return bootId;
}

export const CRASH_REFUND_MEMO_PREFIX = 'table_crash_refund:';

function assertCents(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ValidationError(`${what} must be a non-negative whole number of cents, got ${n}`);
  }
}

/**
 * Buy-in: record the new seat's stack. Runs inside the buy-in transaction,
 * after the wallet debit. If a row of a dead process is still there for this
 * (table, player) — its refund failed at boot — it is refunded first, here, so
 * it is never silently overwritten.
 */
export async function openStake(
  tx: Tx,
  input: { tableId: string; clubId: string; userId: string; stackCents: number },
): Promise<void> {
  const { tableId, clubId, userId, stackCents } = input;
  assertCents(stackCents, 'stack');
  const existing = await tx.tableSeatStake.findUnique({
    where: { tableId_userId: { tableId, userId } },
  });
  if (existing && existing.bootId !== bootId) {
    await refundRow(tx, existing);
  } else if (existing) {
    // Same process: the player stood up mid-hand (their dead money is still in
    // the pot) and is sitting down again — keep `inPotCents`.
    await tx.tableSeatStake.update({
      where: { id: existing.id },
      data: { stackCents: BigInt(stackCents), clubId },
    });
    return;
  }
  await tx.tableSeatStake.create({
    data: { tableId, clubId, userId, stackCents: BigInt(stackCents), bootId },
  });
}

/**
 * Rebuy: set the journaled stack to the seat's new stack. Runs inside the
 * rebuy transaction. The row must still be ours — if it is gone (another
 * process already refunded this seat) the rebuy is refused, so the chips
 * already refunded can't be journaled a second time.
 */
export async function setStakeStack(
  tx: Tx,
  input: { tableId: string; userId: string; stackCents: number },
): Promise<void> {
  assertCents(input.stackCents, 'stack');
  const res = await tx.tableSeatStake.updateMany({
    where: { tableId: input.tableId, userId: input.userId, bootId },
    data: { stackCents: BigInt(input.stackCents) },
  });
  if (res.count !== 1) {
    throw new TableActionError(
      'TABLE_CLOSED',
      'this seat is no longer valid — leave the table and sit down again',
    );
  }
}

export interface HandEndStakes {
  /** Players dealt into the hand who are still seated → their stack now. */
  stacks: { userId: string; stackCents: number }[];
  /** Players who stood up during the hand and are not seated any more. */
  departedUserIds: string[];
}

/**
 * End of a hand: bring the journal up to the settled stacks. Update-only — a
 * row that was already cashed out (deleted) is never brought back.
 */
export async function syncStakesAfterHand(
  tx: Tx,
  tableId: string,
  stakes: HandEndStakes,
): Promise<void> {
  for (const s of stakes.stacks) {
    assertCents(s.stackCents, 'stack');
    await tx.tableSeatStake.updateMany({
      where: { tableId, userId: s.userId, bootId },
      data: { stackCents: BigInt(s.stackCents), inPotCents: 0n },
    });
  }
  if (stakes.departedUserIds.length > 0) {
    // Their dead money was just awarded to the winners — nothing left to return.
    await tx.tableSeatStake.deleteMany({
      where: { tableId, bootId, userId: { in: stakes.departedUserIds }, stackCents: 0n },
    });
  }
}

export type SettleOutcome =
  /** Row deleted and `amountCents` credited (or nothing owed). */
  | 'PAID'
  /** No row of this process — the seat was already refunded elsewhere. Nothing credited. */
  | 'NO_STAKE'
  /** The player is no longer a club member — row kept for a manual ADJUSTMENT. */
  | 'NO_MEMBER';

/**
 * Cash a seat out: credit `amountCents` (the exact stack being returned) to
 * the wallet with a `CASH_OUT` ledger row and drop the journal row, in one
 * transaction. `leaveInPotCents` > 0 ⇒ the player stood up mid-hand: the row
 * is kept with only that dead money on it (see `syncStakesAfterHand`).
 */
export async function settleStake(input: {
  tableId: string;
  clubId: string;
  userId: string;
  amountCents: number;
  memo: string;
  leaveInPotCents?: number;
}): Promise<SettleOutcome> {
  const { tableId, clubId, userId, amountCents, memo } = input;
  const leaveInPot = input.leaveInPotCents ?? 0;
  assertCents(amountCents, 'cash-out');
  assertCents(leaveInPot, 'in-pot amount');
  return prisma.$transaction(async (tx) => {
    const where = { tableId, userId, bootId };
    const claimed =
      leaveInPot > 0
        ? await tx.tableSeatStake.updateMany({
            // A dealt-in player's row always has a positive stack, so a row
            // that already reads { 0, leaveInPot } means this very cash-out
            // has committed before (ambiguous commit + retry): pay nothing.
            where: { ...where, NOT: { stackCents: 0n, inPotCents: BigInt(leaveInPot) } },
            data: { stackCents: 0n, inPotCents: BigInt(leaveInPot) },
          })
        : await tx.tableSeatStake.deleteMany({ where });
    if (claimed.count !== 1) return 'NO_STAKE';
    if (amountCents === 0) return 'PAID';
    const credited = await tx.clubMember.updateMany({
      where: { clubId, userId },
      data: { chipsCents: { increment: amountCents } },
    });
    if (credited.count === 0) {
      // Keep what is owed on the journal so it isn't lost; an operator (or a
      // later recovery, should they rejoin the club) can settle it.
      await tx.tableSeatStake.upsert({
        where: { tableId_userId: { tableId, userId } },
        create: {
          tableId,
          clubId,
          userId,
          stackCents: BigInt(amountCents),
          inPotCents: BigInt(leaveInPot),
          bootId,
        },
        update: { stackCents: BigInt(amountCents), inPotCents: BigInt(leaveInPot) },
      });
      return 'NO_MEMBER';
    }
    await recordTransaction(tx, {
      userId,
      clubId,
      amountCents,
      type: TransactionType.CASH_OUT,
      memo,
    });
    return 'PAID';
  });
}

/** Refund one stranded row inside `tx`: delete it, credit the wallet, write the ledger row. */
async function refundRow(
  tx: Tx,
  row: { id: string; tableId: string; clubId: string; userId: string; stackCents: bigint; inPotCents: bigint },
): Promise<'REFUNDED' | 'GONE' | 'NO_MEMBER'> {
  const amountCents = centsFromDb(row.stackCents) + centsFromDb(row.inPotCents);
  // Delete first: if another recovery already took this row, pay nothing.
  const claimed = await tx.tableSeatStake.deleteMany({ where: { id: row.id } });
  if (claimed.count !== 1) return 'GONE';
  if (amountCents <= 0) return 'REFUNDED';
  const credited = await tx.clubMember.updateMany({
    where: { clubId: row.clubId, userId: row.userId },
    data: { chipsCents: { increment: amountCents } },
  });
  if (credited.count === 0) return 'NO_MEMBER';
  await recordTransaction(tx, {
    userId: row.userId,
    clubId: row.clubId,
    amountCents,
    type: TransactionType.CASH_OUT,
    memo: `${CRASH_REFUND_MEMO_PREFIX}${row.tableId}`,
  });
  return 'REFUNDED';
}

export interface StakeRecoveryReport {
  /** Rows found that belong to a dead process. */
  found: number;
  refunded: number;
  refundedCents: number;
  /** Rows that could not be refunded (kept, logged) — need a manual ADJUSTMENT. */
  failed: number;
}

/**
 * Boot-time recovery: every journal row left by a previous process is a stack
 * that was never cashed out (crash, kill, deploy). Return each to its owner's
 * wallet with a `CASH_OUT` ledger row (memo `table_crash_refund:<tableId>`).
 *
 * Idempotent: each refund deletes its row in the same transaction, so a
 * second run (or a concurrent one) finds nothing to pay. A row that can't be
 * refunded (membership gone, DB error) is left in place and logged.
 */
export async function recoverStrandedStakes(): Promise<StakeRecoveryReport> {
  const rows = await prisma.tableSeatStake.findMany({
    where: { bootId: { not: bootId } },
    orderBy: { createdAt: 'asc' },
  });
  const report: StakeRecoveryReport = { found: rows.length, refunded: 0, refundedCents: 0, failed: 0 };
  for (const row of rows) {
    const amountCents = centsFromDb(row.stackCents) + centsFromDb(row.inPotCents);
    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const res = await refundRow(tx, row);
        // Roll the delete back — the row stays as the record of what is owed.
        if (res === 'NO_MEMBER') throw new NoMemberError();
        return res;
      });
      if (outcome === 'REFUNDED') {
        report.refunded += 1;
        report.refundedCents += amountCents;
        if (amountCents > 0) {
          console.log(
            `[recovery] returned ${formatCents(amountCents)} to ${row.userId} ` +
              `(table ${row.tableId}, club ${row.clubId})`,
          );
        }
      }
    } catch (err) {
      report.failed += 1;
      console.error(
        `[recovery] COULD NOT REFUND — needs a manual ADJUSTMENT: user=${row.userId} ` +
          `club=${row.clubId} table=${row.tableId} amountCents=${amountCents}` +
          (err instanceof NoMemberError ? ' (no club membership)' : ''),
        err instanceof NoMemberError ? '' : err,
      );
    }
  }
  if (report.found > 0) {
    console.log(
      `[recovery] stranded table stacks: ${report.found} found, ${report.refunded} refunded ` +
        `(${formatCents(report.refundedCents)}), ${report.failed} failed`,
    );
  }
  return report;
}

class NoMemberError extends Error {}

/** Σ chips journaled as sitting at tables (all processes), in cents — for audits. */
export async function totalStakedCents(where: Prisma.TableSeatStakeWhereInput = {}): Promise<number> {
  const agg = await prisma.tableSeatStake.aggregate({
    where,
    _sum: { stackCents: true, inPotCents: true },
  });
  return centsFromDb(agg._sum.stackCents ?? 0n) + centsFromDb(agg._sum.inPotCents ?? 0n);
}
