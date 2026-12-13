import { randomUUID } from 'node:crypto';

import { ClubRole, TransactionType } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, CENTS_PER_CHIP, centsToChipAmount, formatCents } from '../poker/money';
import { getDownlineUserIds } from './AgentSettlementService';
import { parseMoneyInput } from './BankrollService';
import { type ClubActor, assertClubOwnerOrAgent } from './clubAuth';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';
import {
  recordTransaction,
  toTransactionView,
  type TransactionView,
} from './TransactionLedgerService';

/**
 * ChipService — manual chip movements onto / off a member's club balance.
 *
 * **Only the club OWNER creates or destroys chips** (audit S2). Who may do
 * what through `adjustMemberChips`:
 *
 *   • OWNER — a one-sided load / deduction / `ADJUSTMENT` on any other member
 *     (chips are minted or burned, exactly as at the Counter).
 *   • AGENT / SUPER_AGENT / MASTER — may only **send chips out of their own
 *     wallet** to a player in their own (recursive) downline. It is a zero-sum
 *     move: the agent's wallet is debited by the same amount in the same
 *     transaction, guarded on `chipsCents >= amount`. They can never deduct
 *     from anyone, never use `ADJUSTMENT`, and never touch a member outside
 *     their downline (so not the owner, not another agent's players).
 *
 * Every balance mutation and its `TransactionLedger` row(s) are written in a
 * single `$transaction`. Debits are race-safe: a conditional `updateMany`
 * guarded on `chipsCents >= |amount|`, so concurrent movements can never
 * drive a balance negative or spend the same chips twice.
 */

/** Largest single manual movement, in cents (matches the deposit-request cap). */
const MAX_CHIP_MOVEMENT_CENTS = 100_000_000 * CENTS_PER_CHIP;

/** Movement types an operator may pass to the endpoint. */
const MANUAL_TYPES: readonly TransactionType[] = [
  TransactionType.AGENT_DEPOSIT,
  TransactionType.AGENT_WITHDRAWAL,
  TransactionType.ADJUSTMENT,
];

export interface AdjustChipsInput {
  /** Signed delta in chips, up to 2 decimals (`"-12.50"`): positive loads, negative deducts. */
  amount?: unknown;
  /** Same, as integer cents — wins over `amount` when both are sent. */
  amountCents?: unknown;
  /** Optional explicit movement type; defaults from the sign of `amount`. */
  type?: TransactionType | string;
  /** Optional operator note stored on the ledger row. */
  memo?: string;
}

export interface AdjustChipsResult {
  /** `chipsCents` is authoritative; `chips` = `chipsCents / 100`, display only. */
  member: { userId: string; clubId: string; chipsCents: number; chips: number };
  transaction: TransactionView;
}

export async function adjustMemberChips(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  input: AdjustChipsInput,
): Promise<AdjustChipsResult> {
  if (typeof targetUserId !== 'string' || targetUserId.trim() === '') {
    throw new ValidationError('a target userId is required');
  }

  const amount = parseAmount(input);
  const type = resolveType(input.type, amount);
  const memo = parseMemo(input.memo);

  // Authorization: OWNER or agent-tier of *this* club (verifies the club exists).
  const { clubRole } = await assertClubOwnerOrAgent(actor, clubId);

  // Anyone but the OWNER moves real chips out of their own wallet — no minting.
  if (clubRole !== ClubRole.OWNER) {
    return agentSendFromOwnWallet(actor, clubId, targetUserId, amount, type, memo);
  }

  return prisma.$transaction(async (tx) => {
    const member = await tx.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId: targetUserId } },
      select: { id: true, chipsCents: true },
    });
    if (!member) {
      throw new NotFoundError('club membership', `${targetUserId} @ ${clubId}`);
    }

    // The owner mints for themselves at the Counter, not here.
    if (targetUserId === actor.userId) {
      throw new ForbiddenError('you cannot adjust your own chip balance');
    }

    if (amount < 0) {
      // Race-safe deduction: only succeeds if the balance still covers it.
      const res = await tx.clubMember.updateMany({
        where: { id: member.id, chipsCents: { gte: -amount } },
        data: { chipsCents: { increment: amount } },
      });
      if (res.count !== 1) {
        throw new ValidationError(
          `insufficient chips: balance ${formatCents(centsFromDb(member.chipsCents))}, tried to deduct ${formatCents(-amount)}`,
        );
      }
    } else {
      await tx.clubMember.update({
        where: { id: member.id },
        data: { chipsCents: { increment: amount } },
      });
    }

    const updated = await tx.clubMember.findUniqueOrThrow({
      where: { id: member.id },
      select: { chipsCents: true },
    });
    const chipsCents = centsFromDb(updated.chipsCents);

    const row = await recordTransaction(tx, {
      userId: targetUserId,
      clubId,
      amountCents: amount,
      type,
      memo,
      actorId: actor.userId,
    });

    return {
      member: {
        userId: targetUserId,
        clubId,
        chipsCents,
        chips: centsToChipAmount(chipsCents),
      },
      transaction: toTransactionView(row),
    };
  });
}

/**
 * The agent-tier path of `adjustMemberChips`: a zero-sum transfer from the
 * agent's own wallet to a player in their downline. The player's row keeps
 * the `AGENT_DEPOSIT` type (their history reads the same as before); the
 * agent's matching debit is a `TRANSFER` row. Both share a transfer id in
 * their memo.
 *
 * @throws {ForbiddenError}  a deduction / `ADJUSTMENT`, the agent's own
 *                           balance, or a target outside the agent's downline.
 * @throws {NotFoundError}   the target is not a member of the club.
 * @throws {ValidationError} the agent's wallet does not cover the amount.
 */
async function agentSendFromOwnWallet(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  amount: number,
  type: TransactionType,
  memo: string | null,
): Promise<AdjustChipsResult> {
  if (targetUserId === actor.userId) {
    throw new ForbiddenError('you cannot adjust your own chip balance');
  }
  if (amount < 0 || type !== TransactionType.AGENT_DEPOSIT) {
    throw new ForbiddenError(
      'only the club owner can deduct or adjust chips — an agent can only send chips from their own wallet',
    );
  }

  const [actorMember, targetMember] = await Promise.all([
    prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId: actor.userId } },
      select: { id: true },
    }),
    prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId: targetUserId } },
      select: { id: true },
    }),
  ]);
  if (!actorMember) {
    throw new NotFoundError('club membership', `${actor.userId} @ ${clubId}`);
  }
  if (!targetMember) {
    throw new NotFoundError('club membership', `${targetUserId} @ ${clubId}`);
  }
  const downlineUserIds = await getDownlineUserIds(clubId, actorMember.id);
  if (!downlineUserIds.includes(targetUserId)) {
    throw new ForbiddenError(
      'you can only send chips to players in your own downline',
    );
  }

  const transferId = randomUUID();
  const note = memo ? ` ${memo}` : '';

  return prisma.$transaction(async (tx) => {
    // Race-safe debit of the agent's own wallet: succeeds only if it still
    // covers the amount at write time, so parallel sends can't overspend it.
    const debited = await tx.clubMember.updateMany({
      where: { id: actorMember.id, chipsCents: { gte: amount } },
      data: { chipsCents: { decrement: amount } },
    });
    if (debited.count !== 1) {
      const own = await tx.clubMember.findUnique({
        where: { id: actorMember.id },
        select: { chipsCents: true },
      });
      throw new ValidationError(
        `insufficient chips in your wallet: you have ${formatCents(centsFromDb(own?.chipsCents))}, tried to send ${formatCents(amount)}`,
      );
    }
    const updated = await tx.clubMember.update({
      where: { id: targetMember.id },
      data: { chipsCents: { increment: amount } },
      select: { chipsCents: true },
    });

    await recordTransaction(tx, {
      userId: actor.userId,
      clubId,
      amountCents: -amount,
      type: TransactionType.TRANSFER,
      memo: `agent_send:${transferId}:to:${targetUserId}${note}`,
      actorId: actor.userId,
    });
    const row = await recordTransaction(tx, {
      userId: targetUserId,
      clubId,
      amountCents: amount,
      type: TransactionType.AGENT_DEPOSIT,
      memo: `agent_send:${transferId}:from:${actor.userId}${note}`,
      actorId: actor.userId,
    });

    const chipsCents = centsFromDb(updated.chipsCents);
    return {
      member: { userId: targetUserId, clubId, chipsCents, chips: centsToChipAmount(chipsCents) },
      transaction: toTransactionView(row),
    };
  });
}

/* -------------------------------------------------------------------------- */

/** Signed non-zero cents from `amountCents` or `amount` (chips, ≤ 2 decimals). */
function parseAmount(input: AdjustChipsInput): number {
  const n = parseMoneyInput(input ?? {});
  if (n === null || n === 0) {
    throw new ValidationError(
      'amount must be a non-zero number of chips with at most 2 decimals',
    );
  }
  if (Math.abs(n) > MAX_CHIP_MOVEMENT_CENTS) {
    throw new ValidationError(
      `amount cannot exceed ${formatCents(MAX_CHIP_MOVEMENT_CENTS)} chips in one movement`,
    );
  }
  return n;
}

function resolveType(
  raw: TransactionType | string | undefined,
  amount: number,
): TransactionType {
  if (raw === undefined || raw === null || raw === '') {
    return amount > 0
      ? TransactionType.AGENT_DEPOSIT
      : TransactionType.AGENT_WITHDRAWAL;
  }
  if (!MANUAL_TYPES.includes(raw as TransactionType)) {
    throw new ValidationError(
      `type must be one of ${MANUAL_TYPES.join(', ')}`,
    );
  }
  const type = raw as TransactionType;
  if (type === TransactionType.AGENT_DEPOSIT && amount < 0) {
    throw new ValidationError('AGENT_DEPOSIT requires a positive amount');
  }
  if (type === TransactionType.AGENT_WITHDRAWAL && amount > 0) {
    throw new ValidationError('AGENT_WITHDRAWAL requires a negative amount');
  }
  return type;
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
