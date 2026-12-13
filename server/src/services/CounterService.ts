import { TransactionType } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, CENTS_PER_CHIP, centsToChipAmount, formatCents } from '../poker/money';
import { parseMoneyInput } from './BankrollService';
import { type ClubActor, assertClubOwnerOrAdmin } from './clubAuth';
import { NotFoundError, ValidationError } from './errors';
import {
  recordTransaction,
  toTransactionView,
  type TransactionView,
} from './TransactionLedgerService';

/**
 * CounterService — the club cashier desk ("the counter").
 *
 * The `OWNER` runs an **infinite** counter: their C-Chips are unbounded, so
 * depositing to a player just *mints* Red Chips (`ClubMember.chips`) straight
 * into that player's balance (`ClubMember.chipsCents`, integer cents) — no
 * source balance is checked or debited.
 * Withdrawals pull Red Chips back out and can never drive a player negative.
 * Every move is written to the append-only `TransactionLedger` in the same
 * transaction as the balance change.
 */

/** Hard ceiling on a single counter transfer, in cents (1,000,000,000 chips). */
const MAX_COUNTER_MOVEMENT_CENTS = 1_000_000_000 * CENTS_PER_CHIP;

export interface CounterTransferInput {
  /** The target member's user id. */
  userId: string;
  /** Signed chips, up to 2 decimals: `> 0` deposits (mints) into the player, `< 0` withdraws. */
  amount?: unknown;
  /** Same, as integer cents — wins over `amount` when both are sent. */
  amountCents?: unknown;
  /** Optional operator note stored on the ledger row. */
  memo?: string;
}

/**
 * Every `*Cents` field is authoritative integer cents; its un-suffixed twin is
 * the same value in chips (`/ 100`, e.g. `714.11`) for display only.
 */
export interface CounterTransferResult {
  clubId: string;
  userId: string;
  previousChipsCents: number;
  previousChips: number;
  /** The player's Red Chips balance after the transfer. */
  chipsCents: number;
  chips: number;
  amountCents: number;
  amount: number;
  /** Created from nothing on this transfer (the deposit amount, else 0). */
  mintedCents: number;
  minted: number;
  transaction: TransactionView;
}

/**
 * Move Red Chips across the counter for one player. **Club `OWNER` or global
 * `ADMIN` only.**
 *
 * @throws {ValidationError} bad `amount` / `memo`; a withdrawal exceeding balance.
 * @throws {NotFoundError}   no club, or `userId` is not a member.
 * @throws {ForbiddenError}  caller is not the owner / a platform admin.
 */
export async function counterTransfer(
  actor: ClubActor,
  clubId: string,
  input: CounterTransferInput,
): Promise<CounterTransferResult> {
  const targetUserId =
    typeof input?.userId === 'string' ? input.userId.trim() : '';
  if (!targetUserId) {
    throw new ValidationError('userId (the target member) is required');
  }

  const amount = parseAmount(input);
  const memo = parseMemo(input.memo);

  await assertClubOwnerOrAdmin(actor, clubId);

  return prisma.$transaction(async (tx) => {
    const member = await tx.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId: targetUserId } },
      select: { id: true, chipsCents: true },
    });
    if (!member) {
      throw new NotFoundError('club membership', `${targetUserId} @ ${clubId}`);
    }

    const previousChips = centsFromDb(member.chipsCents);

    if (amount > 0) {
      // Mint: infinite counter — no source balance is checked or debited.
      await tx.clubMember.update({
        where: { id: member.id },
        data: { chipsCents: { increment: amount } },
      });
    } else {
      // Withdrawal: conditional update so the player can never go negative.
      const res = await tx.clubMember.updateMany({
        where: { id: member.id, chipsCents: { gte: -amount } },
        data: { chipsCents: { increment: amount } },
      });
      if (res.count !== 1) {
        throw new ValidationError(
          `insufficient chips: balance ${formatCents(previousChips)}, tried to withdraw ${formatCents(-amount)}`,
        );
      }
    }

    const updated = await tx.clubMember.findUniqueOrThrow({
      where: { id: member.id },
      select: { chipsCents: true },
    });
    const chips = centsFromDb(updated.chipsCents);

    const row = await recordTransaction(tx, {
      userId: targetUserId,
      clubId,
      amountCents: amount,
      type:
        amount > 0
          ? TransactionType.COUNTER_MINT
          : TransactionType.COUNTER_WITHDRAWAL,
      memo: memo ?? 'counter',
      actorId: actor.userId,
    });

    return {
      clubId,
      userId: targetUserId,
      previousChipsCents: previousChips,
      previousChips: centsToChipAmount(previousChips),
      chipsCents: chips,
      chips: centsToChipAmount(chips),
      amountCents: amount,
      amount: centsToChipAmount(amount),
      mintedCents: amount > 0 ? amount : 0,
      minted: centsToChipAmount(amount > 0 ? amount : 0),
      transaction: toTransactionView(row),
    };
  });
}

/* -------------------------------------------------------------------------- */

/** Signed non-zero cents from `amountCents` or `amount` (chips, ≤ 2 decimals). */
function parseAmount(input: CounterTransferInput): number {
  const n = parseMoneyInput(input ?? {});
  if (n === null || n === 0) {
    throw new ValidationError(
      'amount must be a non-zero number of chips with at most 2 decimals',
    );
  }
  if (Math.abs(n) > MAX_COUNTER_MOVEMENT_CENTS) {
    throw new ValidationError(
      `amount cannot exceed ${formatCents(MAX_COUNTER_MOVEMENT_CENTS)} chips in one transfer`,
    );
  }
  return n;
}

function parseMemo(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ValidationError('memo must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 280) {
    throw new ValidationError('memo cannot exceed 280 characters');
  }
  return trimmed;
}
