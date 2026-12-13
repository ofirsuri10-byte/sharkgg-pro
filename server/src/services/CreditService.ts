import { ClubRole, TransactionType, type ClubMember } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, centsToChipAmount } from '../poker/money';
import { getDownlineUserIds } from './AgentSettlementService';
import { parseMoneyInput } from './BankrollService';
import { type ClubActor, assertClubExists, getClubRole } from './clubAuth';
import { presentCredit, type CreditPresentation } from './creditPolicy';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';
import { recordTransaction, toTransactionView, type TransactionView } from './TransactionLedgerService';

/**
 * ClubGG Blue `C` Credit, beside the existing chip cashier.
 *
 * Credit is not a wallet. `CashierService`, `CounterService`, buy-in, rake,
 * and settlement never read `creditCents`. This service is the only writer.
 *
 *   • OWNER / MASTER — Unlimited. Send Out mints red chips (same economic
 *     effect as the owner counter) and Claim Back burns them.
 *   • SUPER_AGENT / AGENT — numeric credit. Send Out converts credit into
 *     the target's red chips. Claim Back burns those chips and restores credit.
 *   • PLAYER — no credit. They only hold red chips.
 *
 * Agents may only move chips for their own downline. Owner and Manager may
 * move chips for any member of the club.
 */

const MAX_CENTS = 1_000_000_000 * 100;

export interface CreditDesk {
  clubId: string;
  me: CreditPresentation & { chipsCents: number; chips: number; role: ClubRole };
  /** Sum of numeric agent/SA credit (unlimited roles are not added). */
  totalAgentCreditCents: number;
  totalAgentCredit: number;
  /** Sum of players' red chips. */
  totalMemberChipsCents: number;
  totalMemberChips: number;
}

export interface CreditMoveResult {
  clubId: string;
  actor: CreditPresentation & { userId: string; chipsCents: number; chips: number };
  target: CreditPresentation & { userId: string; chipsCents: number; chips: number };
  amountCents: number;
  amount: number;
  transaction: TransactionView;
}

function parsePositive(input: { amount?: unknown; amountCents?: unknown }): number {
  const cents = parseMoneyInput(input);
  if (cents == null || !Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_CENTS) {
    throw new ValidationError('amount must be a positive chip value up to 1,000,000,000');
  }
  return cents;
}

async function loadMember(clubId: string, userId: string) {
  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId } },
  });
  if (!member) throw new NotFoundError('club membership', `${userId} @ ${clubId}`);
  return member;
}

function viewOf(member: ClubMember, creditCents?: number) {
  const cents = creditCents ?? centsFromDb(member.creditCents);
  const chipsCents = centsFromDb(member.chipsCents);
  return {
    userId: member.userId,
    role: member.role,
    chipsCents,
    chips: centsToChipAmount(chipsCents),
    ...presentCredit(member.role, member.creditUnlimited, cents),
  };
}

async function assertCanMove(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
): Promise<{ actorMember: ClubMember; target: ClubMember }> {
  await assertClubExists(clubId);
  if (!targetUserId) throw new ValidationError('userId is required');
  if (targetUserId === actor.userId) {
    throw new ValidationError('choose another member');
  }
  const actorMember = await loadMember(clubId, actor.userId);
  if (actorMember.role === ClubRole.PLAYER && actor.globalRole !== 'ADMIN') {
    throw new ForbiddenError('players cannot send or claim club credit');
  }
  const target = await loadMember(clubId, targetUserId);
  const staffWide =
    actorMember.role === ClubRole.OWNER ||
    actorMember.role === ClubRole.MASTER ||
    actor.globalRole === 'ADMIN';
  if (!staffWide) {
    const downline = await getDownlineUserIds(clubId, actorMember.id);
    if (!downline.includes(targetUserId)) {
      throw new ForbiddenError('that member is outside your downline');
    }
  }
  return { actorMember, target };
}

export async function getCreditDesk(actor: ClubActor, clubId: string): Promise<CreditDesk> {
  await assertClubExists(clubId);
  const role = await getClubRole(actor.userId, clubId);
  if (!role && actor.globalRole !== 'ADMIN') {
    throw new ForbiddenError('only members of this club may open the counter');
  }
  const members = await prisma.clubMember.findMany({ where: { clubId } });
  const me = members.find((m) => m.userId === actor.userId);
  if (!me) throw new NotFoundError('club membership', actor.userId);

  let totalAgentCreditCents = 0;
  let totalMemberChipsCents = 0;
  for (const m of members) {
    if (
      (m.role === ClubRole.AGENT || m.role === ClubRole.SUPER_AGENT) &&
      !m.creditUnlimited
    ) {
      totalAgentCreditCents += centsFromDb(m.creditCents);
    }
    if (m.role === ClubRole.PLAYER) {
      totalMemberChipsCents += centsFromDb(m.chipsCents);
    }
  }
  const mine = viewOf(me);
  return {
    clubId,
    me: mine,
    totalAgentCreditCents,
    totalAgentCredit: centsToChipAmount(totalAgentCreditCents),
    totalMemberChipsCents,
    totalMemberChips: centsToChipAmount(totalMemberChipsCents),
  };
}

/**
 * Send red chips to a member. Unlimited credit mints them. Numeric credit is
 * spent 1:1 and the target's red-chip balance increases. The actor's own
 * red chips do not move.
 */
export async function sendFromCredit(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  raw: { amount?: unknown; amountCents?: unknown },
): Promise<CreditMoveResult> {
  const amount = parsePositive(raw);
  const { actorMember, target } = await assertCanMove(actor, clubId, targetUserId);
  const unlimited =
    actorMember.creditUnlimited ||
    actorMember.role === ClubRole.OWNER ||
    actorMember.role === ClubRole.MASTER;

  const txRow = await prisma.$transaction(async (tx) => {
    if (!unlimited) {
      const spent = await tx.clubMember.updateMany({
        where: {
          id: actorMember.id,
          creditUnlimited: false,
          creditCents: { gte: amount },
        },
        data: { creditCents: { decrement: amount } },
      });
      if (spent.count !== 1) {
        throw new ValidationError('not enough credit for that send out');
      }
    }
    await tx.clubMember.update({
      where: { id: target.id },
      data: { chipsCents: { increment: amount } },
    });
    return recordTransaction(tx, {
      userId: target.userId,
      clubId,
      amountCents: amount,
      type: unlimited ? TransactionType.COUNTER_MINT : TransactionType.AGENT_DEPOSIT,
      memo: unlimited ? 'credit send (unlimited)' : 'credit send',
      actorId: actor.userId,
    });
  });

  const [actorNow, targetNow] = await Promise.all([
    loadMember(clubId, actor.userId),
    loadMember(clubId, target.userId),
  ]);
  return {
    clubId,
    actor: viewOf(actorNow),
    target: viewOf(targetNow),
    amountCents: amount,
    amount: centsToChipAmount(amount),
    transaction: toTransactionView(txRow),
  };
}

/** Pull red chips back. Unlimited credit burns them. Numeric credit is restored. */
export async function claimToCredit(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  raw: { amount?: unknown; amountCents?: unknown },
): Promise<CreditMoveResult> {
  const amount = parsePositive(raw);
  const { actorMember, target } = await assertCanMove(actor, clubId, targetUserId);
  const unlimited =
    actorMember.creditUnlimited ||
    actorMember.role === ClubRole.OWNER ||
    actorMember.role === ClubRole.MASTER;

  const txRow = await prisma.$transaction(async (tx) => {
    const pulled = await tx.clubMember.updateMany({
      where: { id: target.id, chipsCents: { gte: amount } },
      data: { chipsCents: { decrement: amount } },
    });
    if (pulled.count !== 1) {
      throw new ValidationError('that member does not have enough chips to claim back');
    }
    if (!unlimited) {
      await tx.clubMember.update({
        where: { id: actorMember.id },
        data: { creditCents: { increment: amount } },
      });
    }
    return recordTransaction(tx, {
      userId: target.userId,
      clubId,
      amountCents: -amount,
      type: unlimited ? TransactionType.COUNTER_WITHDRAWAL : TransactionType.AGENT_WITHDRAWAL,
      memo: unlimited ? 'credit claim (unlimited)' : 'credit claim',
      actorId: actor.userId,
    });
  });

  const [actorNow, targetNow] = await Promise.all([
    loadMember(clubId, actor.userId),
    loadMember(clubId, target.userId),
  ]);
  return {
    clubId,
    actor: viewOf(actorNow),
    target: viewOf(targetNow),
    amountCents: amount,
    amount: centsToChipAmount(amount),
    transaction: toTransactionView(txRow),
  };
}

/** Set an agent or super-agent's numeric credit. Does not move red chips. */
export async function grantCredit(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  raw: { amount?: unknown; amountCents?: unknown },
): Promise<{ userId: string } & CreditPresentation> {
  const amount = parsePositive(raw);
  await assertClubExists(clubId);
  const actorRole = await getClubRole(actor.userId, clubId);
  const allowed =
    actorRole === ClubRole.OWNER ||
    actorRole === ClubRole.MASTER ||
    actor.globalRole === 'ADMIN';
  if (!allowed) throw new ForbiddenError('only the owner or a manager may grant credit');
  const target = await loadMember(clubId, targetUserId);
  if (target.role !== ClubRole.AGENT && target.role !== ClubRole.SUPER_AGENT) {
    throw new ValidationError('credit is granted to agents and super agents');
  }
  const updated = await prisma.clubMember.update({
    where: { id: target.id },
    data: { creditCents: amount, creditUnlimited: false },
  });
  return { userId: updated.userId, ...presentCredit(updated.role, false, centsFromDb(updated.creditCents)) };
}

export async function listClubTransactions(actor: ClubActor, clubId: string, take = 40) {
  await assertClubExists(clubId);
  const role = await getClubRole(actor.userId, clubId);
  if (!role && actor.globalRole !== 'ADMIN') {
    throw new ForbiddenError('only members of this club may view the trade record');
  }
  const limit = Number.isFinite(take) ? Math.min(80, Math.max(1, Math.floor(take))) : 40;
  const where =
    role === ClubRole.PLAYER
      ? { clubId, OR: [{ userId: actor.userId }, { actorId: actor.userId }] }
      : { clubId };
  const rows = await prisma.transactionLedger.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: {
      user: { select: { id: true, nickname: true } },
      actor: { select: { id: true, nickname: true } },
    },
  });
  return rows.map((row) => ({
    ...toTransactionView(row),
    user: row.user,
    actor: row.actor,
  }));
}
