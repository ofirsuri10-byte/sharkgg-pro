import { randomUUID } from 'node:crypto';

import { TransactionType } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, CENTS_PER_CHIP, centsToChipAmount, formatCents } from '../poker/money';
import { parseMoneyInput } from './BankrollService';
import { assertClubOwnerOrAgent, type ClubActor } from './clubAuth';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';
import { getDownlineUserIds } from './AgentSettlementService';
import {
  recordTransaction,
  toTransactionView,
  type TransactionView,
} from './TransactionLedgerService';

/**
 * CashierService — Sprint 16 "The Cashier": a real, zero-sum chip transfer
 * between an agent and a player in their own downline.
 *
 * Unlike `CounterService` (the OWNER's infinite mint/withdraw) and
 * `ChipService` (a one-sided OWNER/AGENT adjustment to a member's balance),
 * this always moves chips out of one real `ClubMember.chips` balance and into
 * another — no chips are created or destroyed. Both directions are the same
 * operation with the payer/payee swapped:
 *
 *   SEND  — the agent sends chips **out** to the player (agent pays).
 *   CLAIM — the agent claims chips **back** from the player (player pays).
 *
 * Every transfer writes **two** linked `TransactionLedger` rows (a debit and
 * a credit, same absolute amount, opposite sign) rather than one — the schema
 * records a chip movement per-balance, so a genuine two-party transfer needs
 * one row per balance it touches to keep both sides individually auditable.
 * The two rows share a `transferId` in their `memo` so they can be correlated.
 */

/** Hard ceiling on a single cashier transfer, in cents (matches `ChipService`). */
const MAX_TRANSFER_CENTS = 100_000_000 * CENTS_PER_CHIP;

export type CashierDirection = 'SEND' | 'CLAIM';

export interface CashierTransferInput {
  /** The player on the other side of the transfer — must be in the agent's downline. */
  targetUserId: string;
  /** Positive chips, up to 2 decimals — a JSON number or a string (`"12.50"`). */
  amount?: unknown;
  /** Same, as integer cents — wins over `amount` when both are sent. */
  amountCents?: unknown;
  /** `SEND` = agent → player. `CLAIM` = player → agent. */
  direction: CashierDirection;
}

export interface CashierTransferResult {
  clubId: string;
  transferId: string;
  direction: CashierDirection;
  /** Integer cents — authoritative. `amount` = `amountCents / 100`, display only. */
  amountCents: number;
  amount: number;
  /** The authenticated agent's side of the transfer, after the move. */
  actor: { userId: string; chipsCents: number; chips: number };
  /** The downline player's side of the transfer, after the move. */
  target: { userId: string; chipsCents: number; chips: number };
  /** `[debit, credit]` — the two linked ledger rows this transfer wrote. */
  transactions: TransactionView[];
}

/**
 * Move chips between an agent and a player in their downline.
 *
 * @throws {ValidationError} bad `targetUserId` / `amount` / `direction`, or the
 *                            payer doesn't have enough chips.
 * @throws {ForbiddenError}  caller isn't at least `AGENT`, is targeting
 *                            themselves, or `targetUserId` isn't in their downline.
 * @throws {NotFoundError}   no club, or the caller / target has no membership.
 */
export async function cashierTransfer(
  actor: ClubActor,
  clubId: string,
  input: CashierTransferInput,
): Promise<CashierTransferResult> {
  const targetUserId =
    typeof input?.targetUserId === 'string' ? input.targetUserId.trim() : '';
  if (!targetUserId) {
    throw new ValidationError('targetUserId is required');
  }
  if (targetUserId === actor.userId) {
    throw new ForbiddenError('you cannot cashier-transfer with yourself');
  }
  const direction = parseDirection(input?.direction);
  const amount = parseAmount(input);

  // Guardrail 1: the actor must be at least AGENT (AGENT / SUPER_AGENT /
  // MASTER / OWNER). Also verifies the club exists (404 before 403).
  await assertClubOwnerOrAgent(actor, clubId);

  const actorMembership = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: actor.userId } },
    select: { id: true },
  });
  if (!actorMembership) {
    throw new NotFoundError('club membership', `${actor.userId} @ ${clubId}`);
  }

  // Guardrail 2: targetUserId must be strictly within the actor's downline —
  // the same recursive `referrerId` walk every other agent-tier feature uses.
  const downlineUserIds = await getDownlineUserIds(clubId, actorMembership.id);
  if (!downlineUserIds.includes(targetUserId)) {
    throw new ForbiddenError(
      'targetUserId is not in your downline — you can only cashier-transfer with players you referred (directly or indirectly)',
    );
  }

  const targetMembership = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: targetUserId } },
    select: { id: true },
  });
  if (!targetMembership) {
    throw new NotFoundError('club membership', `${targetUserId} @ ${clubId}`);
  }

  // Direction just decides who pays and who's paid; the mechanics below are
  // identical either way.
  const [payerUserId, payerMemberId, payeeUserId, payeeMemberId] =
    direction === 'SEND'
      ? [actor.userId, actorMembership.id, targetUserId, targetMembership.id]
      : [targetUserId, targetMembership.id, actor.userId, actorMembership.id];

  const transferId = randomUUID();

  const { payerChips, payeeChips, transactions } = await prisma.$transaction(
    async (tx) => {
      // Guardrail 3: race-safe debit — never drives the payer negative. A
      // conditional `updateMany` (not a read-then-write) closes the TOCTOU gap
      // between checking and spending a balance under concurrent transfers.
      const debited = await tx.clubMember.updateMany({
        where: { id: payerMemberId, chipsCents: { gte: amount } },
        data: { chipsCents: { decrement: amount } },
      });
      if (debited.count !== 1) {
        const payer = await tx.clubMember.findUnique({
          where: { id: payerMemberId },
          select: { chipsCents: true },
        });
        throw new ValidationError(
          `insufficient chips: ${payerUserId} has ${formatCents(centsFromDb(payer?.chipsCents))}, tried to move ${formatCents(amount)}`,
        );
      }

      const payerAfter = await tx.clubMember.findUniqueOrThrow({
        where: { id: payerMemberId },
        select: { chipsCents: true },
      });
      const payeeAfter = await tx.clubMember.update({
        where: { id: payeeMemberId },
        data: { chipsCents: { increment: amount } },
        select: { chipsCents: true },
      });

      const debitRow = await recordTransaction(tx, {
        userId: payerUserId,
        clubId,
        amountCents: -amount,
        type: TransactionType.TRANSFER,
        memo: `cashier_transfer:${transferId}:to:${payeeUserId}`,
        actorId: actor.userId,
      });
      const creditRow = await recordTransaction(tx, {
        userId: payeeUserId,
        clubId,
        amountCents: amount,
        type: TransactionType.TRANSFER,
        memo: `cashier_transfer:${transferId}:from:${payerUserId}`,
        actorId: actor.userId,
      });

      return {
        payerChips: centsFromDb(payerAfter.chipsCents),
        payeeChips: centsFromDb(payeeAfter.chipsCents),
        transactions: [toTransactionView(debitRow), toTransactionView(creditRow)],
      };
    },
  );

  const actorChips = direction === 'SEND' ? payerChips : payeeChips;
  const targetChips = direction === 'SEND' ? payeeChips : payerChips;

  return {
    clubId,
    transferId,
    direction,
    amountCents: amount,
    amount: centsToChipAmount(amount),
    actor: {
      userId: actor.userId,
      chipsCents: actorChips,
      chips: centsToChipAmount(actorChips),
    },
    target: {
      userId: targetUserId,
      chipsCents: targetChips,
      chips: centsToChipAmount(targetChips),
    },
    transactions,
  };
}

/* -------------------------------------------------------------------------- */

function parseDirection(value: unknown): CashierDirection {
  if (value === 'SEND' || value === 'CLAIM') return value;
  throw new ValidationError("direction must be 'SEND' or 'CLAIM'");
}

/** Positive cents from `amountCents` or `amount` (chips, ≤ 2 decimals). */
function parseAmount(input: CashierTransferInput): number {
  const n = parseMoneyInput(input ?? {});
  if (n === null || n <= 0) {
    throw new ValidationError('amount must be a positive number of chips with at most 2 decimals');
  }
  if (n > MAX_TRANSFER_CENTS) {
    throw new ValidationError(
      `amount cannot exceed ${formatCents(MAX_TRANSFER_CENTS)} chips in one transfer`,
    );
  }
  return n;
}
