import { ClubRole, TransactionType } from '@prisma/client';

import { assertCents, percentOfCents } from '../poker/money';
import { clubRoleAtLeast } from './clubAuth';
import type { Db } from './TransactionLedgerService';
import { recordTransaction } from './TransactionLedgerService';

/**
 * AgentCommissionService — real-time rake-share payout up the referral tree.
 *
 * Every hand's collected rake is attributed to one player (see
 * `TableController.persistRake` — the pot winner, matching the existing
 * `Ledger.rakeGenerated` attribution `AgentSettlementService` already sums
 * over). This walks that player's `ClubMember.referrerId` chain — parent,
 * grandparent, … — and pays each **agent-tier** ancestor (`AGENT` and above)
 * their own `revenueShare` percentage, immediately, as real chips — in exact
 * integer cents (Sprint 22). A sub-cent fraction can't be paid; it stays in
 * the unclaimed remainder (the house's).
 *
 * This is a **waterfall**, not the independent-per-agent math
 * `AgentSettlementService` uses for its on-demand report: each ancestor's cut
 * is a percentage of whatever rake is *still unclaimed* after the ancestors
 * below them already took theirs, so the chain can never pay out more than the
 * rake actually collected. Chips nobody in the chain claims stay off-ledger —
 * they are simply not distributed (the same as before this sprint, when 100%
 * of the rake went unclaimed).
 */

/** Hard ceiling on how far up the tree we walk — guards against bad data. */
const MAX_CHAIN_DEPTH = 20;

export interface CommissionPayout {
  userId: string;
  clubMemberId: string;
  role: ClubRole;
  /** The ancestor's configured cut, 0–100 (%). */
  revenueShare: number;
  /** Cents actually credited to this ancestor. */
  commission: number;
}

export interface CommissionDistribution {
  /** The rake amount this distribution started from, cents. */
  rakeCents: number;
  payouts: CommissionPayout[];
  /** Sum of `payouts[].commission`, cents. */
  totalDistributed: number;
  /** Rake left unclaimed after the walk — the house's share, cents. */
  remaining: number;
}

/**
 * Distribute `rakeCents` up `winnerUserId`'s referral chain in `clubId`.
 * A no-op (returns an all-zero result) if the winner isn't a member, has no
 * referrer, or `rakeCents <= 0`. Must run inside the same `$transaction` as the
 * rake's `Ledger` row so a crash can never credit chips without recording why.
 */
export async function distributeRakeCommissions(
  db: Db,
  clubId: string,
  winnerUserId: string,
  rakeCents: number,
): Promise<CommissionDistribution> {
  assertCents(rakeCents, 'rakeCents');
  const empty: CommissionDistribution = {
    rakeCents,
    payouts: [],
    totalDistributed: 0,
    remaining: rakeCents,
  };
  if (rakeCents === 0) return empty;

  const winner = await db.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: winnerUserId } },
    select: { id: true, referrerId: true },
  });
  if (!winner?.referrerId) return empty;

  const payouts: CommissionPayout[] = [];
  let remaining = rakeCents;
  let nextId: string | null = winner.referrerId;
  let depth = 0;

  while (nextId && remaining > 0 && depth < MAX_CHAIN_DEPTH) {
    const ancestor: {
      id: string;
      userId: string;
      role: ClubRole;
      revenueShare: number;
      referrerId: string | null;
    } | null = await db.clubMember.findUnique({
      where: { id: nextId },
      select: {
        id: true,
        userId: true,
        role: true,
        revenueShare: true,
        referrerId: true,
      },
    });
    if (!ancestor) break;

    if (clubRoleAtLeast(ancestor.role, ClubRole.AGENT) && ancestor.revenueShare > 0) {
      const commission = percentOfCents(remaining, ancestor.revenueShare);
      if (commission > 0) {
        await db.clubMember.update({
          where: { id: ancestor.id },
          data: { chipsCents: { increment: commission } },
        });
        await recordTransaction(db, {
          userId: ancestor.userId,
          clubId,
          amountCents: commission,
          type: TransactionType.AGENT_COMMISSION,
          memo: `rake_commission:${winnerUserId}`,
          actorId: null,
        });
        payouts.push({
          userId: ancestor.userId,
          clubMemberId: ancestor.id,
          role: ancestor.role,
          revenueShare: ancestor.revenueShare,
          commission,
        });
        remaining -= commission;
      }
    }

    nextId = ancestor.referrerId;
    depth += 1;
  }

  const totalDistributed = payouts.reduce((sum, p) => sum + p.commission, 0);
  return {
    rakeCents,
    payouts,
    totalDistributed,
    remaining,
  };
}
