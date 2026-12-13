import {
  ClubRole,
  DepositStatus,
  Prisma,
  TransactionType,
  type DepositRequest,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import {
  centsFromDb,
  CENTS_PER_CHIP,
  centsToChipAmount,
  formatCents,
  parseCents,
  parseChipAmountToCents,
} from '../poker/money';
import { getDownlineUserIds } from './AgentSettlementService';
import { clubRoleAtLeast } from './clubAuth';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TableActionError,
  ValidationError,
} from './errors';
import { openStake, setStakeStack } from './SeatStakeService';
import { recordTransaction } from './TransactionLedgerService';

/**
 * BankrollService — per-club chip balances (`ClubMember.chipsCents`, integer
 * cents) and the
 * player-requests / agent-approves deposit flow (`DepositRequest`).
 *
 * Also exposes the buy-in / cash-out helpers the table controller calls when a
 * player sits down or stands up.
 */

/** Largest single deposit request, in cents (1,000,000 chips). */
const MAX_DEPOSIT_CENTS = 100_000_000 * CENTS_PER_CHIP;

/** A deposit request as sent over REST (BigInt columns → JSON-safe numbers). */
export interface DepositRequestView {
  id: string;
  memberId: string;
  /** Requested amount, integer cents — authoritative. */
  amountCents: number;
  /** Same amount in chips (`amountCents / 100`) — display only. */
  amount: number;
  status: DepositStatus;
  /** ISO-8601 */
  createdAt: string;
  /** ISO-8601 | null */
  resolvedAt: string | null;
  resolvedByUserId: string | null;
}

export interface BankrollSnapshot {
  clubId: string;
  /** Club balance, integer cents — authoritative. */
  chipsCents: number;
  /** Same balance in chips (`chipsCents / 100`, e.g. `714.11`) — display only. */
  chips: number;
  pendingDeposits: DepositRequestView[];
}

export function toDepositView(row: DepositRequest): DepositRequestView {
  const amountCents = centsFromDb(row.amountCents);
  return {
    id: row.id,
    memberId: row.memberId,
    amountCents,
    amount: centsToChipAmount(amountCents),
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    resolvedByUserId: row.resolvedByUserId,
  };
}

/* -------------------------------------------------------------------------- */
/*  Deposit requests                                                          */
/* -------------------------------------------------------------------------- */

/**
 * A player asks an agent to credit an amount to their club balance. Pass
 * `amountCents` (integer cents) or `amount` (chips, up to 2 decimals, e.g.
 * `"714.11"`); sub-cent amounts are rejected, never rounded.
 */
export async function requestDeposit(
  userId: string,
  clubId: string,
  input: { amount?: unknown; amountCents?: unknown },
): Promise<DepositRequestView> {
  const amountCents = parseMoneyInput(input);
  if (amountCents === null || amountCents <= 0 || amountCents > MAX_DEPOSIT_CENTS) {
    throw new ValidationError(
      `amount must be a positive number of chips (at most 2 decimals, max ${formatCents(MAX_DEPOSIT_CENTS)})`,
    );
  }

  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId }, club: { deletedAt: null } },
    select: { id: true },
  });
  if (!member) {
    throw new NotFoundError('club membership', `${userId} @ ${clubId}`);
  }

  const alreadyPending = await prisma.depositRequest.findFirst({
    where: { memberId: member.id, status: DepositStatus.PENDING },
    select: { id: true },
  });
  if (alreadyPending) {
    throw new ConflictError('you already have a pending deposit request');
  }

  return toDepositView(
    await prisma.depositRequest.create({
      data: { memberId: member.id, amountCents },
    }),
  );
}

/** How many of a player's own deposit requests `listMyDeposits` returns. */
export const MY_DEPOSITS_LIMIT = 20;

/**
 * The caller's own deposit requests in this club — every status, newest
 * first, at most `MY_DEPOSITS_LIMIT`. Any member (PLAYER included).
 *
 * @throws {NotFoundError} caller isn't a member of the club.
 */
export async function listMyDeposits(
  userId: string,
  clubId: string,
): Promise<DepositRequestView[]> {
  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId }, club: { deletedAt: null } },
    select: {
      depositRequests: {
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: MY_DEPOSITS_LIMIT,
      },
    },
  });
  if (!member) {
    throw new NotFoundError('club membership', `${userId} @ ${clubId}`);
  }
  return member.depositRequests.map(toDepositView);
}

/** A pending request as listed for an approver — who asked, and how much. */
export type PendingDepositView = DepositRequestView & {
  member: { userId: string; user: { nickname: string } };
};

/**
 * Pending deposit requests an approver may action, oldest first. The club
 * OWNER sees every request in the club; any other agent-tier member
 * (`AGENT`/`SUPER_AGENT`/`MASTER`) sees only requests from their own
 * downline (recursive `referrerId` tree). Never their own request.
 *
 * @throws {NotFoundError}  caller isn't a member of the club.
 * @throws {ForbiddenError} caller is a PLAYER.
 */
export async function listPendingDeposits(
  approverUserId: string,
  clubId: string,
): Promise<PendingDepositView[]> {
  const scope = await approverScope(approverUserId, clubId);

  const rows = await prisma.depositRequest.findMany({
    where: {
      status: DepositStatus.PENDING,
      member: {
        clubId,
        userId:
          scope.downlineUserIds === null
            ? { not: approverUserId }
            : { in: scope.downlineUserIds },
      },
    },
    orderBy: { createdAt: 'asc' },
    include: {
      member: { select: { userId: true, user: { select: { nickname: true } } } },
    },
  });
  return rows.map((r) => ({ ...toDepositView(r), member: r.member }));
}

/**
 * Approve a request: in one transaction, flip it PENDING → APPROVED (guarded,
 * so two concurrent approvals can't both credit), credit the member's wallet,
 * and append the `AGENT_DEPOSIT` ledger row. Any failure rolls everything back.
 *
 * **Only the club OWNER creates chips** (audit S2). When the approver is an
 * agent-tier member, the amount is paid **out of the approver's own wallet**
 * in the same transaction — a guarded debit (`chipsCents >= amount`) plus a
 * matching negative `TRANSFER` ledger row. If their wallet doesn't cover it
 * the approval is refused and the request stays PENDING.
 *
 * @throws {ValidationError} an agent approver's wallet doesn't cover the amount.
 * @throws {NotFoundError}  no such request in this club — or not in the
 *                          approver's downline (indistinguishable on purpose).
 * @throws {ForbiddenError} caller is a PLAYER, or it's their own request.
 * @throws {ConflictError}  the request was already resolved.
 */
export async function approveDeposit(
  approverUserId: string,
  clubId: string,
  requestId: string,
): Promise<DepositRequestView> {
  const scope = await approverScope(approverUserId, clubId);

  const row = await prisma.$transaction(async (tx) => {
    const request = await tx.depositRequest.findUnique({
      where: { id: requestId },
      include: { member: { select: { id: true, clubId: true, userId: true } } },
    });
    if (!request || request.member.clubId !== clubId) {
      throw new NotFoundError('deposit request', requestId);
    }
    assertMayResolve(scope, approverUserId, request.member.userId, requestId);
    if (request.status !== DepositStatus.PENDING) {
      throw new ConflictError(`request is already ${request.status}`);
    }

    // Flip the request first, guarded on PENDING, so two concurrent approvals
    // can't both credit it.
    const flipped = await tx.depositRequest.updateMany({
      where: { id: requestId, status: DepositStatus.PENDING },
      data: {
        status: DepositStatus.APPROVED,
        resolvedAt: new Date(),
        resolvedByUserId: approverUserId,
      },
    });
    if (flipped.count !== 1) {
      throw new ConflictError('request was already resolved');
    }

    // An agent pays the deposit out of their own wallet (zero-sum); only the
    // OWNER's approval mints. Guarded at write time, so concurrent approvals
    // can't spend the same chips twice.
    if (scope.downlineUserIds !== null) {
      const paid = await tx.clubMember.updateMany({
        where: { id: scope.memberId, chipsCents: { gte: request.amountCents } },
        data: { chipsCents: { decrement: request.amountCents } },
      });
      if (paid.count !== 1) {
        const own = await tx.clubMember.findUnique({
          where: { id: scope.memberId },
          select: { chipsCents: true },
        });
        throw new ValidationError(
          `insufficient chips in your wallet: you have ${formatCents(centsFromDb(own?.chipsCents))}, this deposit needs ${formatCents(centsFromDb(request.amountCents))}`,
        );
      }
      await recordTransaction(tx, {
        userId: approverUserId,
        clubId,
        amountCents: -centsFromDb(request.amountCents),
        type: TransactionType.TRANSFER,
        actorId: approverUserId,
        memo: `deposit_request:${requestId}:to:${request.member.userId}`,
      });
    }

    await tx.clubMember.update({
      where: { id: request.member.id },
      data: { chipsCents: { increment: request.amountCents } },
    });

    // Mirror the balance change into the append-only transaction ledger.
    await recordTransaction(tx, {
      userId: request.member.userId,
      clubId,
      amountCents: centsFromDb(request.amountCents),
      type: TransactionType.AGENT_DEPOSIT,
      actorId: approverUserId,
      memo: `deposit_request:${requestId}`,
    });

    return tx.depositRequest.findUniqueOrThrow({ where: { id: requestId } });
  });
  return toDepositView(row);
}

/**
 * Reject a request (no chips move). Same visibility rules as `approveDeposit`.
 *
 * @throws {NotFoundError} / {ForbiddenError} / {ConflictError} — see `approveDeposit`.
 */
export async function rejectDeposit(
  approverUserId: string,
  clubId: string,
  requestId: string,
): Promise<DepositRequestView> {
  const scope = await approverScope(approverUserId, clubId);

  const request = await prisma.depositRequest.findUnique({
    where: { id: requestId },
    include: { member: { select: { clubId: true, userId: true } } },
  });
  if (!request || request.member.clubId !== clubId) {
    throw new NotFoundError('deposit request', requestId);
  }
  assertMayResolve(scope, approverUserId, request.member.userId, requestId);
  if (request.status !== DepositStatus.PENDING) {
    throw new ConflictError(`request is already ${request.status}`);
  }

  const flipped = await prisma.depositRequest.updateMany({
    where: { id: requestId, status: DepositStatus.PENDING },
    data: {
      status: DepositStatus.REJECTED,
      resolvedAt: new Date(),
      resolvedByUserId: approverUserId,
    },
  });
  if (flipped.count !== 1) {
    throw new ConflictError('request was already resolved');
  }
  return toDepositView(
    await prisma.depositRequest.findUniqueOrThrow({ where: { id: requestId } }),
  );
}

/** A member's chip balance + their outstanding requests. */
export async function getBankroll(
  userId: string,
  clubId: string,
): Promise<BankrollSnapshot> {
  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId }, club: { deletedAt: null } },
    select: {
      id: true,
      chipsCents: true,
      depositRequests: {
        where: { status: DepositStatus.PENDING },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  if (!member) {
    throw new NotFoundError('club membership', `${userId} @ ${clubId}`);
  }

  const chipsCents = centsFromDb(member.chipsCents);
  return {
    clubId,
    chipsCents,
    chips: centsToChipAmount(chipsCents),
    pendingDeposits: member.depositRequests.map(toDepositView),
  };
}

/* -------------------------------------------------------------------------- */
/*  Table buy-in / cash-out (called by TableController)                        */
/* -------------------------------------------------------------------------- */

/**
 * Debit an exact table buy-in (`buyInCents`) from the member's club balance
 * and claim the seat, **atomically**: in one `$transaction` the balance is
 * debited with a race-safe conditional update (`chipsCents >= buyIn`), the
 * `BUY_IN` ledger row is written, and then `claimSeat` runs as the last step.
 * `claimSeat` is a synchronous **pre-commit check** (table still open, …): if
 * it throws, the transaction rolls back and nothing is debited. The table
 * controller no longer mutates the engine inside it — it takes the engine
 * seat only after this function resolves (the money has really moved), and
 * hands the buy-in back if the seat can't be taken then. Never seats for less
 * than asked (no silent clamping).
 *
 * `stake` (always passed by the table controller): the buy-in is also written
 * to the crash-safety journal (`TableSeatStake`) in the same transaction, so
 * chips that left the wallet for a table can always be returned after a crash.
 *
 * Returns the member's balance after the debit, in cents.
 *
 * @throws {TableActionError} NOT_CLUB_MEMBER / INSUFFICIENT_BALANCE, or
 *                            whatever `claimSeat` throws.
 */
export async function debitBuyInAndSeat(
  userId: string,
  clubId: string,
  buyInCents: number,
  claimSeat: () => void,
  stake?: { tableId: string },
): Promise<number> {
  if (!Number.isSafeInteger(buyInCents) || buyInCents <= 0) {
    throw new TableActionError('INVALID_BUY_IN', 'buy-in must be a positive whole number of cents');
  }
  return prisma.$transaction(async (tx) => {
    const member = await tx.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId }, club: { deletedAt: null } },
      select: { id: true, chipsCents: true },
    });
    if (!member) {
      throw new TableActionError('NOT_CLUB_MEMBER', 'you are not a member of this club');
    }

    // Guarded debit: succeeds only if the balance still covers the buy-in at
    // write time (closes the read-then-write race with concurrent spends).
    const debited = await tx.clubMember.updateMany({
      where: { id: member.id, chipsCents: { gte: buyInCents } },
      data: { chipsCents: { decrement: buyInCents } },
    });
    if (debited.count !== 1) {
      const have = centsFromDb(
        (await tx.clubMember.findUnique({ where: { id: member.id }, select: { chipsCents: true } }))
          ?.chipsCents,
      );
      throw new TableActionError(
        'INSUFFICIENT_BALANCE',
        `not enough chips: you have ${formatCents(have)}, this buy-in needs ${formatCents(buyInCents)}`,
      );
    }

    await recordTransaction(tx, {
      userId,
      clubId,
      amountCents: -buyInCents,
      type: TransactionType.BUY_IN,
      memo: 'table_buy_in',
    });

    // Journal the stack before the seat exists in memory, so the only step
    // after the (synchronous, un-awaitable) seat claim is the commit itself.
    if (stake) {
      await openStake(tx, { tableId: stake.tableId, clubId, userId, stackCents: buyInCents });
    }

    // Last: claim the seat. Throwing here rolls the debit + ledger row back.
    claimSeat();

    const after = await tx.clubMember.findUniqueOrThrow({
      where: { id: member.id },
      select: { chipsCents: true },
    });
    return centsFromDb(after.chipsCents);
  });
}

/**
 * Rebuy / top-up (Sprint 24): debit `amountCents` from the member's club
 * balance and credit the seated stack, **atomically** — same shape as
 * `debitBuyInAndSeat`: one `$transaction` with a race-safe conditional debit
 * (`chipsCents >= amount`), a `REBUY` ledger row, then `creditStack` as the
 * last step: a synchronous **pre-commit check** (seat still there, table max)
 * that returns the stack the seat will have. If it throws, nothing is
 * debited. The table controller adds the chips to the in-memory stack only
 * after this function resolves.
 *
 * Returns the balance after the debit, in cents.
 *
 * @throws {TableActionError} BAD_AMOUNT / NOT_CLUB_MEMBER / INSUFFICIENT_FUNDS,
 *                            or whatever `creditStack` throws.
 */
export async function debitRebuy(
  userId: string,
  clubId: string,
  amountCents: number,
  memo: string,
  creditStack: () => void | number,
  stake?: { tableId: string },
): Promise<number> {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new TableActionError('BAD_AMOUNT', 'rebuy must be a positive whole number of cents');
  }
  return prisma.$transaction(async (tx) => {
    const member = await tx.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId }, club: { deletedAt: null } },
      select: { id: true },
    });
    if (!member) {
      throw new TableActionError('NOT_CLUB_MEMBER', 'you are not a member of this club');
    }
    const debited = await tx.clubMember.updateMany({
      where: { id: member.id, chipsCents: { gte: amountCents } },
      data: { chipsCents: { decrement: amountCents } },
    });
    if (debited.count !== 1) {
      const have = centsFromDb(
        (await tx.clubMember.findUnique({ where: { id: member.id }, select: { chipsCents: true } }))
          ?.chipsCents,
      );
      throw new TableActionError(
        'INSUFFICIENT_FUNDS',
        `not enough chips: you have ${formatCents(have)}, this rebuy needs ${formatCents(amountCents)}`,
      );
    }
    await recordTransaction(tx, {
      userId,
      clubId,
      amountCents: -amountCents,
      type: TransactionType.REBUY,
      memo,
    });
    // `creditStack` returns the seat's stack after the credit; journal it in
    // the same transaction (`TableSeatStake`). A throw rolls everything back
    // and the caller takes the in-memory credit back.
    const newStack = creditStack();
    if (stake) {
      if (typeof newStack !== 'number') {
        throw new Error('creditStack must return the new stack when a stake is journaled');
      }
      await setStakeStack(tx, { tableId: stake.tableId, userId, stackCents: newStack });
    }
    const after = await tx.clubMember.findUniqueOrThrow({
      where: { id: member.id },
      select: { chipsCents: true },
    });
    return centsFromDb(after.chipsCents);
  });
}

/**
 * Return a player's table stack to their club balance — the **exact** stack,
 * to the cent (`stackCents`), with its `CASH_OUT` ledger row in the same
 * transaction. Returns false (and writes nothing) if the membership is gone.
 */
export async function creditCashOut(
  userId: string,
  clubId: string,
  stackCents: number,
  memo = 'table_cash_out',
): Promise<boolean> {
  if (!Number.isSafeInteger(stackCents) || stackCents < 0) {
    throw new ValidationError(`cash-out must be a non-negative whole number of cents, got ${stackCents}`);
  }
  if (stackCents === 0) return true;
  return prisma.$transaction(async (tx) => {
    const res = await tx.clubMember.updateMany({
      where: { clubId, userId },
      data: { chipsCents: { increment: stackCents } },
    });
    if (res.count === 0) return false; // membership gone — nothing to credit or log
    await recordTransaction(tx, {
      userId,
      clubId,
      amountCents: stackCents,
      type: TransactionType.CASH_OUT,
      memo,
    });
    return true;
  });
}

/** `amountCents` (integer) wins over `amount` (chips, ≤ 2 decimals). */
export function parseMoneyInput(input: {
  amount?: unknown;
  amountCents?: unknown;
}): number | null {
  if (input.amountCents !== undefined && input.amountCents !== null) {
    return parseCents(input.amountCents);
  }
  return parseChipAmountToCents(input.amount);
}

/* -------------------------------------------------------------------------- */

interface ApproverScope {
  /** The approver's own `ClubMember.id` (an agent's approvals debit this wallet). */
  memberId: string;
  /** `null` ⇒ the club OWNER: every member's requests. Else the caller's downline. */
  downlineUserIds: string[] | null;
}

/**
 * Who `userId` may action deposits for in `clubId`: the OWNER — everyone;
 * `AGENT`/`SUPER_AGENT`/`MASTER` — their recursive downline only.
 *
 * @throws {NotFoundError}  not a member (or the club is gone).
 * @throws {ForbiddenError} a PLAYER.
 */
async function approverScope(userId: string, clubId: string): Promise<ApproverScope> {
  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId }, club: { deletedAt: null } },
    select: { id: true, role: true },
  });
  if (!member) {
    throw new NotFoundError('club membership', `${userId} @ ${clubId}`);
  }
  if (member.role === ClubRole.OWNER) return { memberId: member.id, downlineUserIds: null };
  if (!clubRoleAtLeast(member.role, ClubRole.AGENT)) {
    throw new ForbiddenError('only agents or owners can action deposits');
  }
  return { memberId: member.id, downlineUserIds: await getDownlineUserIds(clubId, member.id) };
}

function assertMayResolve(
  scope: ApproverScope,
  approverUserId: string,
  requesterUserId: string,
  requestId: string,
): void {
  if (requesterUserId === approverUserId) {
    throw new ForbiddenError('you cannot action your own deposit request');
  }
  if (scope.downlineUserIds !== null && !scope.downlineUserIds.includes(requesterUserId)) {
    // Outside your downline: as far as you're concerned it doesn't exist.
    throw new NotFoundError('deposit request', requestId);
  }
}
