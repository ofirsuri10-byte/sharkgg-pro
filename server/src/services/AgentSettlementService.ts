import {
  ClubRole,
  TransactionType,
  UserRole,
  type AgentSettlement,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, centsToChipAmount, formatCents } from '../poker/money';
import {
  assertClubStaffOrAdmin,
  clubRoleAtLeast,
  getClubRole,
  type ClubActor,
} from './clubAuth';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';

/**
 * AgentSettlementService — the automated revenue-share engine.
 *
 * An agent's "downline" is the whole subtree of the `ClubMember.referrerId`
 * referral tree rooted at that agent's own membership row. The engine sums the
 * `Ledger.rakeGeneratedCents` those downline players produced (optionally
 * within a date range) and applies the agent's `revenueShare` percentage:
 *
 *   netProfit = floor(downlineRake * revenueShare / 100)
 *
 * The club **OWNER** is the root of the whole club (Sprint 22): their
 * downline is every other member — whether or not anyone's `referrerId`
 * points at them — and their share is the house's: 100% of the rake minus
 * the `AGENT_COMMISSION` chips actually paid out to agents below them
 * (`houseEconomics`). Agents keep seeing only their own `referrerId` subtree.
 *
 * Money: every `*Cents` field is integer cents (authoritative); the matching
 * string field (`downlineRakeGenerated`, `netProfit`, …) is the same value in
 * chips with 2 decimals (`"714.11"`), kept for older clients.
 *
 * `computeAgentSettlement` is read-only. `recordAgentSettlement` runs the same
 * calculation and persists an `AgentSettlement` row (a recorded Monday payout).
 */

export interface AgentSettlementComputation {
  clubId: string;
  agent: {
    userId: string;
    nickname: string;
    /** The agent's own `ClubMember.id` — the root of their downline tree. */
    membershipId: string;
    role: ClubRole;
    revenueShare: number;
  };
  period: { start: string | null; end: string | null };
  downline: {
    /** Direct **and** indirect members beneath this agent. */
    memberCount: number;
    userIds: string[];
  };
  /** Σ `Ledger.rakeGeneratedCents` across the whole downline in the period, chips ("714.11"). */
  downlineRakeGenerated: string;
  downlineRakeGeneratedCents: number;
  /**
   * Agents: their configured `revenueShare`. OWNER: 100 — the house owns all
   * rake; what agents were paid is subtracted in `netProfit`.
   */
  revenueSharePercent: number;
  /**
   * Agents: `floor(downlineRake × revenueSharePercent / 100)`. OWNER: club
   * rake − Σ `AGENT_COMMISSION` paid in the period. Chips ("714.11").
   */
  netProfit: string;
  netProfitCents: number;
  /** OWNER only (else 0): Σ `AGENT_COMMISSION` paid to agents in the period, cents. */
  commissionsPaidCents: number;
}

export interface RecordedAgentSettlement extends AgentSettlementComputation {
  settlement: {
    id: string;
    status: AgentSettlement['status'];
    createdByUserId: string | null;
    createdAt: string;
    paidAt: string | null;
  };
}

/* -------------------------------------------------------------------------- */
/*  Compute                                                                   */
/* -------------------------------------------------------------------------- */

export async function computeAgentSettlement(
  actor: ClubActor,
  clubId: string,
  agentUserId: string,
  startDate?: Date | null,
  endDate?: Date | null,
): Promise<AgentSettlementComputation> {
  if (typeof clubId !== 'string' || clubId.trim() === '') {
    throw new ValidationError('clubId is required');
  }
  if (typeof agentUserId !== 'string' || agentUserId.trim() === '') {
    throw new ValidationError('an agent userId is required');
  }

  const [start, end] = normalizePeriod(startDate, endDate);

  const club = await prisma.club.findUnique({
    where: { id: clubId, deletedAt: null },
    select: { id: true },
  });
  if (!club) throw new NotFoundError('club', clubId);

  // Authorization: the agent may view their own settlement; otherwise the
  // caller must be the club OWNER or a platform ADMIN.
  if (actor.userId !== agentUserId) {
    const callerRole = await getClubRole(actor.userId, clubId);
    const isOwnerOrAdmin =
      callerRole === ClubRole.OWNER || actor.globalRole === UserRole.ADMIN;
    if (!isOwnerOrAdmin) {
      throw new ForbiddenError(
        'only the agent, the club owner, or a platform admin may view this settlement',
      );
    }
  }

  const agentMembership = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: agentUserId } },
    select: {
      id: true,
      role: true,
      revenueShare: true,
      user: { select: { nickname: true } },
    },
  });
  if (!agentMembership) {
    throw new NotFoundError('club membership', `${agentUserId} @ ${clubId}`);
  }
  if (!clubRoleAtLeast(agentMembership.role, ClubRole.AGENT)) {
    throw new ValidationError(
      `user ${agentUserId} is not an agent in club ${clubId} (role: ${agentMembership.role})`,
    );
  }

  const isOwner = agentMembership.role === ClubRole.OWNER;
  const downlineUserIds = isOwner
    ? await getClubMemberUserIdsExcept(clubId, agentUserId)
    : await getDownlineUserIds(clubId, agentMembership.id);

  let downlineRake = 0;
  let share = agentMembership.revenueShare;
  let netProfit = 0;
  let commissionsPaid = 0;
  if (isOwner) {
    const house = await houseEconomics(clubId, start, end);
    downlineRake = house.grossRakeCents;
    share = 100;
    netProfit = house.netCents;
    commissionsPaid = house.commissionsPaidCents;
  } else if (downlineUserIds.length > 0) {
    const agg = await prisma.ledger.aggregate({
      _sum: { rakeGeneratedCents: true },
      where: {
        clubId,
        userId: { in: downlineUserIds },
        ...ledgerPeriod(start, end),
      },
    });
    downlineRake = centsFromDb(agg._sum.rakeGeneratedCents);
    netProfit = Number((BigInt(downlineRake) * BigInt(share)) / 100n);
  }

  return {
    clubId,
    agent: {
      userId: agentUserId,
      nickname: agentMembership.user.nickname,
      membershipId: agentMembership.id,
      role: agentMembership.role,
      revenueShare: share,
    },
    period: {
      start: start ? start.toISOString() : null,
      end: end ? end.toISOString() : null,
    },
    downline: {
      memberCount: downlineUserIds.length,
      userIds: downlineUserIds,
    },
    downlineRakeGenerated: formatCents(downlineRake),
    downlineRakeGeneratedCents: downlineRake,
    revenueSharePercent: share,
    netProfit: formatCents(netProfit),
    netProfitCents: netProfit,
    commissionsPaidCents: commissionsPaid,
  };
}

/* -------------------------------------------------------------------------- */
/*  Analytics (Sprint 15 — transparent Monday settlements)                    */
/* -------------------------------------------------------------------------- */

export interface AgentAnalytics {
  clubId: string;
  agent: {
    userId: string;
    nickname: string;
    /** This agent's own `ClubMember.id` — the root of their downline tree. */
    membershipId: string;
    role: ClubRole;
  };
  period: { start: string | null; end: string | null };
  downline: {
    /**
     * Direct **and** indirect members beneath this agent. OWNER (and the
     * platform-ADMIN club-wide view): every club member except the caller.
     */
    memberCount: number;
    userIds: string[];
  };
  /** `true` for the OWNER / platform-ADMIN house view (whole club), else agent view. */
  clubWide: boolean;
  /**
   * The **gross** (100%) rake generated by this agent's entire downline in the
   * period — Σ `Ledger.rakeGeneratedCents`, before any commission split.
   * Chips with 2 decimals ("714.11"); `grossRakeGeneratedCents` is authoritative.
   */
  grossRakeGenerated: string;
  grossRakeGeneratedCents: number;
  /**
   * Agents: their configured commission percentage, 0–100
   * (`ClubMember.revenueShare`). House view: 100 — the club owns all rake;
   * agent payouts come out of it (see `commissionsPaidCents`).
   */
  revenueShare: number;
  /**
   * What share of the gross the caller actually kept, in percent with 2
   * decimals (`netProfitCents / grossRakeGeneratedCents`). House view: 100 −
   * the agents' cut; agents: ≤ `revenueShare` (waterfall). 0 when no rake.
   */
  effectiveSharePercent: number;
  /** House view only (else 0): Σ `AGENT_COMMISSION` paid to agents in the period, cents. */
  commissionsPaidCents: number;
  /**
   * The agent's **actual, audited** take: Σ `TransactionLedger.amount` where
   * `type = AGENT_COMMISSION` and `userId` = this agent, in the period. This is
   * the real chip total the Sprint 14 real-time cascade already credited them —
   * **not** a re-derived `grossRakeGenerated × revenueShare` estimate, which
   * can overstate reality: that cascade is a waterfall (each ancestor's cut
   * comes out of whatever rake the ancestors *below* them in the chain didn't
   * already claim), so an ancestor further up can end up with less than a
   * naive percentage of the full gross figure.
   *
   * House view: club rake − Σ commissions paid to agents (what the house kept).
   * Chips ("714.11"); `netProfitCents` is authoritative.
   */
  netProfit: string;
  netProfitCents: number;
  /**
   * Per-table breakdown of the downline's activity in the period (Sprint 16),
   * one entry per distinct table, ordered by `fee` descending. Built from a
   * single grouped query — see `getTableSessions`. Rows recorded before
   * `Ledger.tableId` existed aren't attributable to a table and are excluded
   * here (they're still counted in `grossRakeGenerated`, which sums
   * regardless of `tableId`) — so `Σ sessions[].fee` may be `<=
   * grossRakeGenerated`, never more.
   */
  sessions: AgentAnalyticsSession[];
}

export interface AgentAnalyticsSession {
  tableId: string;
  /** `"<smallBlind>/<bigBlind>"` in chips, e.g. `"1/2"` or `"0.01/0.02"`. Display only. */
  blinds: string;
  /** Display-only chip amounts; exact values in `minCents` / `maxCents`. */
  buyIn: { min: number; max: number; minCents: number; maxCents: number };
  /**
   * Time between this downline's earliest and latest recorded rake-generating
   * hand at this table in the period, in whole minutes — the closest thing to
   * a session length derivable from `Ledger.timestamp` (there is no explicit
   * sit-down/stand-up span tracked per table). `0` if only one hand in range.
   */
  durationMinutes: number;
  /** Rake generated by this agent's downline **at this specific table**, in the period. Chips ("714.11"). */
  fee: string;
  feeCents: number;
}

/**
 * A caller's own agent analytics for `clubId` — **self-service only** (there is
 * no `:userId` path param; this is always computed for `actor`, never for a
 * third party). Requires club **staff**: any role at or above `AGENT`
 * (`AGENT` / `SUPER_AGENT` / `MASTER` / `OWNER`), or a global `ADMIN` — the
 * same hierarchical rule used everywhere else in this codebase
 * (`assertClubStaffOrAdmin`). A plain `PLAYER` is rejected outright, even for
 * their own numbers.
 *
 * @throws {ForbiddenError} the caller isn't club staff and isn't a platform admin.
 * @throws {NotFoundError}  no club with id `clubId`.
 * @throws {ValidationError} a malformed date range.
 */
export async function getAgentAnalytics(
  actor: ClubActor,
  clubId: string,
  startDate?: Date | null,
  endDate?: Date | null,
): Promise<AgentAnalytics> {
  const [start, end] = normalizePeriod(startDate, endDate);

  // Access control: AGENT and anything that outranks it (SUPER_AGENT, MASTER,
  // OWNER), or a global ADMIN. Also verifies the club exists (404) before the
  // role check (403).
  await assertClubStaffOrAdmin(actor, clubId);

  // `assertClubStaffOrAdmin` lets a global ADMIN through even if they aren't a
  // club member here — but "self-service" analytics needs an actual membership
  // to report on, so that combination is a clean 404, not a crash.
  const membership = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: actor.userId } },
    select: {
      id: true,
      role: true,
      revenueShare: true,
      user: { select: { nickname: true } },
    },
  });
  if (!membership) {
    throw new NotFoundError('club membership', `${actor.userId} @ ${clubId}`);
  }

  // Club OWNER (and platform ADMIN acting as OWNER) is the root of the
  // club: "Club Data" shows the house — every member, every chip of rake the
  // club took, and what it kept after paying agents. Agents / super-agents
  // still see only their own downline.
  const clubWide =
    membership.role === ClubRole.OWNER || actor.globalRole === UserRole.ADMIN;

  const downlineUserIds = clubWide
    ? await getClubMemberUserIdsExcept(clubId, actor.userId)
    : await getDownlineUserIds(clubId, membership.id);

  let grossRakeGenerated = 0;
  let netProfit = 0;
  let commissionsPaid = 0;
  let revenueShare = membership.revenueShare;
  if (clubWide) {
    const house = await houseEconomics(clubId, start, end);
    grossRakeGenerated = house.grossRakeCents;
    netProfit = house.netCents;
    commissionsPaid = house.commissionsPaidCents;
    revenueShare = 100;
  } else {
    if (downlineUserIds.length > 0) {
      const agg = await prisma.ledger.aggregate({
        _sum: { rakeGeneratedCents: true },
        where: {
          clubId,
          userId: { in: downlineUserIds },
          ...ledgerPeriod(start, end),
        },
      });
      grossRakeGenerated = centsFromDb(agg._sum.rakeGeneratedCents);
    }
    // The real, audited payout: what the Sprint 14 commission cascade
    // actually credited this agent, not a recomputation.
    netProfit = await sumCommissions(clubId, actor.userId, start, end);
  }

  // OWNER/ADMIN: per-table sessions across the whole club. Agents: downline only.
  const sessions = await getTableSessions(
    clubId,
    clubWide ? null : downlineUserIds,
    start,
    end,
  );

  return {
    clubId,
    agent: {
      userId: actor.userId,
      nickname: membership.user.nickname,
      membershipId: membership.id,
      role: membership.role,
    },
    period: {
      start: start ? start.toISOString() : null,
      end: end ? end.toISOString() : null,
    },
    downline: {
      memberCount: downlineUserIds.length,
      userIds: downlineUserIds,
    },
    clubWide,
    grossRakeGenerated: formatCents(grossRakeGenerated),
    grossRakeGeneratedCents: grossRakeGenerated,
    revenueShare,
    effectiveSharePercent: sharePercent(netProfit, grossRakeGenerated),
    commissionsPaidCents: commissionsPaid,
    netProfit: formatCents(netProfit),
    netProfitCents: netProfit,
    sessions,
  };
}

/**
 * The house's numbers for `clubId` in the period: all rake the club took
 * (Σ `Ledger.rakeGeneratedCents`), the agent commissions paid out of it
 * (Σ `AGENT_COMMISSION`), and what the house kept (the difference — the
 * commission cascade never pays out more than the rake, so it's ≥ 0).
 */
async function houseEconomics(
  clubId: string,
  start: Date | null,
  end: Date | null,
): Promise<{ grossRakeCents: number; commissionsPaidCents: number; netCents: number }> {
  const [rake, commissions] = await Promise.all([
    prisma.ledger.aggregate({
      _sum: { rakeGeneratedCents: true },
      where: { clubId, ...ledgerPeriod(start, end) },
    }),
    sumCommissions(clubId, null, start, end),
  ]);
  const grossRakeCents = centsFromDb(rake._sum.rakeGeneratedCents);
  return {
    grossRakeCents,
    commissionsPaidCents: commissions,
    netCents: Math.max(0, grossRakeCents - commissions),
  };
}

/** Σ `AGENT_COMMISSION` cents in `clubId` (for one user, or all when `userId` is null). */
async function sumCommissions(
  clubId: string,
  userId: string | null,
  start: Date | null,
  end: Date | null,
): Promise<number> {
  const agg = await prisma.transactionLedger.aggregate({
    _sum: { amountCents: true },
    where: {
      clubId,
      ...(userId ? { userId } : {}),
      type: TransactionType.AGENT_COMMISSION,
      ...(start || end
        ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } }
        : {}),
    },
  });
  return centsFromDb(agg._sum.amountCents);
}

/** `part / whole` as a percent with 2 decimals (integer basis-point math). */
function sharePercent(partCents: number, wholeCents: number): number {
  if (wholeCents <= 0) return 0;
  const bps = (BigInt(partCents) * 10_000n) / BigInt(wholeCents);
  return Number(bps) / 100;
}

function ledgerPeriod(start: Date | null, end: Date | null) {
  return start || end
    ? { timestamp: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } }
    : {};
}

/** Every member of `clubId` except `excludeUserId` — the OWNER's whole-club "downline". */
async function getClubMemberUserIdsExcept(
  clubId: string,
  excludeUserId: string,
): Promise<string[]> {
  const rows = await prisma.clubMember.findMany({
    where: { clubId, userId: { not: excludeUserId } },
    select: { userId: true },
    orderBy: { joinedAt: 'asc' },
  });
  return rows.map((r) => r.userId);
}

/* -------------------------------------------------------------------------- */
/*  Record (persist a Monday payout)                                          */
/* -------------------------------------------------------------------------- */

export async function recordAgentSettlement(
  actor: ClubActor,
  clubId: string,
  agentUserId: string,
  startDate?: Date | null,
  endDate?: Date | null,
): Promise<RecordedAgentSettlement> {
  // Recording is an owner/admin action (compute already enforces this too,
  // but be explicit so "self" can't record their own payout).
  const callerRole = await getClubRole(actor.userId, clubId);
  if (callerRole !== ClubRole.OWNER && actor.globalRole !== UserRole.ADMIN) {
    throw new ForbiddenError(
      'only the club owner or a platform admin may record a settlement',
    );
  }

  const computation = await computeAgentSettlement(
    actor,
    clubId,
    agentUserId,
    startDate,
    endDate,
  );

  const row = await prisma.agentSettlement.create({
    data: {
      clubId,
      agentUserId,
      periodStart: startDate ?? null,
      periodEnd: endDate ?? null,
      downlineRakeCents: computation.downlineRakeGeneratedCents,
      revenueShare: computation.revenueSharePercent,
      netProfitCents: computation.netProfitCents,
      createdByUserId: actor.userId,
    },
    select: {
      id: true,
      status: true,
      createdByUserId: true,
      createdAt: true,
      paidAt: true,
    },
  });

  return {
    ...computation,
    settlement: {
      id: row.id,
      status: row.status,
      createdByUserId: row.createdByUserId,
      createdAt: row.createdAt.toISOString(),
      paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    },
  };
}

/* -------------------------------------------------------------------------- */

/**
 * Every `ClubMember` in the subtree rooted at `membershipId` — a recursive
 * walk of `referrerId` (direct **and** indirect downline). Shared by
 * `computeAgentSettlement`, `getAgentAnalytics`, and (Sprint 16)
 * `CashierService`'s downline-membership check — exported so every "is this
 * player in my downline?" check in the app reads the exact same tree.
 */
export async function getDownlineUserIds(
  clubId: string,
  membershipId: string,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ userId: string }[]>`
    WITH RECURSIVE tree AS (
      SELECT "id", "userId"
        FROM "ClubMember"
       WHERE "clubId" = ${clubId} AND "referrerId" = ${membershipId}
      UNION ALL
      SELECT cm."id", cm."userId"
        FROM "ClubMember" cm
        JOIN tree t ON cm."referrerId" = t."id"
       WHERE cm."clubId" = ${clubId}
    )
    SELECT DISTINCT "userId" FROM tree
  `;
  return rows.map((r) => r.userId);
}

/**
 * Per-table breakdown of `userIds`' rake in `[start, end]` — one row per
 * distinct `Ledger.tableId`, ordered by `fee` descending. Two queries total,
 * regardless of how many tables are involved (no N+1): one grouped aggregate
 * over `Ledger`, then one batched `Table` lookup for the table ids it found.
 * Rows with a `null` tableId (recorded before Sprint 16) are excluded — they
 * can't be attributed to a table — as is any grouped id whose `Table` row no
 * longer exists (defensive; in practice `Ledger.tableId` is set null the
 * moment its table is deleted, via `onDelete: SetNull`).
 */
async function getTableSessions(
  clubId: string,
  /** `null` = every player in the club (OWNER Club Data). Empty array = no rows. */
  userIds: string[] | null,
  start: Date | null,
  end: Date | null,
): Promise<AgentAnalyticsSession[]> {
  if (userIds !== null && userIds.length === 0) return [];

  const grouped = await prisma.ledger.groupBy({
    by: ['tableId'],
    where: {
      clubId,
      ...(userIds !== null ? { userId: { in: userIds } } : {}),
      tableId: { not: null },
      ...(start || end
        ? { timestamp: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } }
        : {}),
    },
    _sum: { rakeGeneratedCents: true },
    _min: { timestamp: true },
    _max: { timestamp: true },
  });
  if (grouped.length === 0) return [];

  const tableIds = grouped.map((g) => g.tableId).filter((id): id is string => id !== null);
  const tables = await prisma.table.findMany({
    where: { id: { in: tableIds } },
    select: { id: true, smallBlindCents: true, bigBlindCents: true, buyInMinCents: true, buyInMaxCents: true },
  });
  const tableById = new Map(tables.map((t) => [t.id, t]));

  const sessions: AgentAnalyticsSession[] = [];
  for (const g of grouped) {
    if (!g.tableId) continue;
    const table = tableById.get(g.tableId);
    if (!table) continue; // orphaned group id — table no longer exists

    const first = g._min.timestamp;
    const last = g._max.timestamp;
    const durationMinutes =
      first && last
        ? Math.max(0, Math.round((last.getTime() - first.getTime()) / 60_000))
        : 0;

    sessions.push({
      tableId: g.tableId,
      blinds: `${chipText(centsFromDb(table.smallBlindCents))}/${chipText(centsFromDb(table.bigBlindCents))}`,
      buyIn: {
        min: centsToChipAmount(centsFromDb(table.buyInMinCents)),
        max: centsToChipAmount(centsFromDb(table.buyInMaxCents)),
        minCents: centsFromDb(table.buyInMinCents),
        maxCents: centsFromDb(table.buyInMaxCents),
      },
      durationMinutes,
      fee: formatCents(centsFromDb(g._sum.rakeGeneratedCents)),
      feeCents: centsFromDb(g._sum.rakeGeneratedCents),
    });
  }

  sessions.sort((a, b) => b.feeCents - a.feeCents);
  return sessions;
}

/** Both dates, or neither. Returns `[start, end]` as `Date | null`. */
function normalizePeriod(
  start?: Date | null,
  end?: Date | null,
): [Date | null, Date | null] {
  const hasStart = start instanceof Date && !Number.isNaN(start.getTime());
  const hasEnd = end instanceof Date && !Number.isNaN(end.getTime());

  if ((start != null && !hasStart) || (end != null && !hasEnd)) {
    throw new ValidationError('startDate and endDate must be valid ISO-8601 dates');
  }
  if (hasStart !== hasEnd) {
    throw new ValidationError(
      'provide both startDate and endDate, or neither (all-time)',
    );
  }
  if (hasStart && hasEnd && start!.getTime() > end!.getTime()) {
    throw new ValidationError('startDate must be on or before endDate');
  }
  return [hasStart ? start! : null, hasEnd ? end! : null];
}

/** 200 → "2", 2 → "0.02". Display only. */
function chipText(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : formatCents(cents);
}
