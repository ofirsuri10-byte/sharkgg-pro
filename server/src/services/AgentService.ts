import { ClubRole } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, formatCents } from '../poker/money';
import { type ClubActor, getClubRole } from './clubAuth';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';

/**
 * AgentService — reporting over an agent's downline.
 *
 * A "downline" is every ClubMember in a club whose `referredByAgentId` points at
 * the agent (for the club OWNER: every other member — the owner is the root of
 * the club). The weekly report aggregates those players' Ledger rows for a
 * date range, which is what drives the agent's rake-share on settlement day.
 *
 * Money: the in-memory report holds `bigint` **cents**; the JSON form renders
 * each as a chip string with 2 decimals ("714.11") plus a `*Cents` number.
 */

/** Per-player slice of an agent's weekly report. */
export interface AgentDownlinePlayerReport {
  userId: string;
  nickname: string;
  /** Number of Ledger rows in the period. */
  sessions: number;
  /** Player's net for the period, cents (may be negative). */
  balanceChange: bigint;
  /** Rake this player generated in the period, cents (>= 0). */
  rakeGenerated: bigint;
}

/** Full weekly report for one agent in one club. */
export interface AgentWeeklyReport {
  agentId: string;
  agentNickname: string;
  clubId: string;
  clubName: string;
  period: {
    start: string; // ISO-8601
    end: string; // ISO-8601
  };
  /** Every member referred by this agent, whether or not they played. */
  totalReferredPlayers: number;
  /** Referred members with at least one Ledger row in the period. */
  activePlayers: number;
  /** Total Ledger rows across the downline in the period. */
  totalSessions: number;
  /** Sum of the downline's `balanceChange` (their combined net win/loss). */
  netPlayerBalanceChange: bigint;
  /** Sum of the downline's `rakeGenerated`. */
  totalRakeGenerated: bigint;
  /** Per-player breakdown, ordered by rake generated (desc). */
  players: AgentDownlinePlayerReport[];
}

/**
 * The report with every `bigint` rendered as a decimal string, safe to pass to
 * `JSON.stringify` / send over the wire.
 */
export type AgentWeeklyReportJSON = Omit<
  AgentWeeklyReport,
  'netPlayerBalanceChange' | 'totalRakeGenerated' | 'players'
> & {
  netPlayerBalanceChange: string;
  netPlayerBalanceChangeCents: number;
  totalRakeGenerated: string;
  totalRakeGeneratedCents: number;
  players: (Omit<
    AgentDownlinePlayerReport,
    'balanceChange' | 'rakeGenerated'
  > & {
    balanceChange: string;
    balanceChangeCents: number;
    rakeGenerated: string;
    rakeGeneratedCents: number;
  })[];
};

/**
 * Build the weekly settlement report for `agentId`'s downline in `clubId`,
 * covering Ledger rows with `timestamp` in `[startDate, endDate]` (inclusive).
 *
 * Visible only to **that agent themself or the club OWNER** (audit S4) — the
 * report lists every downline player's results and rake. A platform ADMIN who
 * is not the club's owner is refused like anyone else.
 *
 * @throws {ValidationError} if the date range is invalid.
 * @throws {ForbiddenError}  the caller is neither the agent nor the club OWNER.
 * @throws {NotFoundError}   if the club, the agent user, or the agent's
 *                           membership in the club does not exist.
 */
export async function getAgentWeeklyReport(
  actor: ClubActor,
  agentId: string,
  clubId: string,
  startDate: Date,
  endDate: Date,
): Promise<AgentWeeklyReport> {
  if (
    !(startDate instanceof Date) ||
    !(endDate instanceof Date) ||
    Number.isNaN(startDate.getTime()) ||
    Number.isNaN(endDate.getTime())
  ) {
    throw new ValidationError('startDate and endDate must be valid Date objects');
  }
  if (startDate.getTime() > endDate.getTime()) {
    throw new ValidationError('startDate must be on or before endDate');
  }

  // 1. Validate the club, the agent user, and the agent's role in the club.
  const [club, agentUser, agentMembership] = await Promise.all([
    prisma.club.findUnique({ where: { id: clubId, deletedAt: null }, select: { id: true, name: true } }),
    prisma.user.findUnique({ where: { id: agentId }, select: { id: true, nickname: true } }),
    prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId: agentId } },
      select: { role: true },
    }),
  ]);

  if (!club) {
    throw new NotFoundError('club', clubId);
  }
  // Authorize before saying anything about the agent (no probing of who is
  // a member / an agent in a club you have no business in).
  if (
    actor.userId !== agentId &&
    (await getClubRole(actor.userId, clubId)) !== ClubRole.OWNER
  ) {
    throw new ForbiddenError(
      'only the club owner or the agent themself may view this report',
    );
  }
  if (!agentUser) {
    throw new NotFoundError('agent (user)', agentId);
  }
  if (!agentMembership) {
    throw new NotFoundError('agent membership in club', `${agentId} @ ${clubId}`);
  }
  if (
    agentMembership.role !== ClubRole.AGENT &&
    agentMembership.role !== ClubRole.OWNER
  ) {
    throw new ValidationError(
      `user ${agentId} is not an agent or owner in club ${clubId} (role: ${agentMembership.role})`,
    );
  }

  // 2. The agent's downline: every membership referred by this agent — or,
  //    for the OWNER, every other member of the club.
  const downline = await prisma.clubMember.findMany({
    where:
      agentMembership.role === ClubRole.OWNER
        ? { clubId, userId: { not: agentId } }
        : { clubId, referredByAgentId: agentId },
    select: { userId: true, user: { select: { nickname: true } } },
  });

  const nicknameByUserId = new Map(
    downline.map((m) => [m.userId, m.user.nickname]),
  );
  const downlineUserIds = [...nicknameByUserId.keys()];

  // Short-circuit: no referred players -> everything is zero.
  if (downlineUserIds.length === 0) {
    return emptyReport(agentUser, club, startDate, endDate);
  }

  // 3. Aggregate the downline's Ledger rows in the period, grouped by player.
  //    The sums are done in PostgreSQL; only one row per player comes back.
  const grouped = await prisma.ledger.groupBy({
    by: ['userId'],
    where: {
      clubId,
      userId: { in: downlineUserIds },
      timestamp: { gte: startDate, lte: endDate },
    },
    _sum: { balanceChangeCents: true, rakeGeneratedCents: true },
    _count: { _all: true },
  });

  // 4. Fold the grouped rows into the report shape.
  let netPlayerBalanceChange = 0n;
  let totalRakeGenerated = 0n;
  let totalSessions = 0;

  const players: AgentDownlinePlayerReport[] = grouped.map((row) => {
    const balanceChange = row._sum.balanceChangeCents ?? 0n;
    const rakeGenerated = row._sum.rakeGeneratedCents ?? 0n;

    netPlayerBalanceChange += balanceChange;
    totalRakeGenerated += rakeGenerated;
    totalSessions += row._count._all;

    return {
      userId: row.userId,
      nickname: nicknameByUserId.get(row.userId) ?? 'unknown',
      sessions: row._count._all,
      balanceChange,
      rakeGenerated,
    };
  });

  players.sort((a, b) =>
    b.rakeGenerated === a.rakeGenerated
      ? 0
      : b.rakeGenerated > a.rakeGenerated
        ? 1
        : -1,
  );

  return {
    agentId: agentUser.id,
    agentNickname: agentUser.nickname,
    clubId: club.id,
    clubName: club.name,
    period: { start: startDate.toISOString(), end: endDate.toISOString() },
    totalReferredPlayers: downlineUserIds.length,
    activePlayers: players.length,
    totalSessions,
    netPlayerBalanceChange,
    totalRakeGenerated,
    players,
  };
}

/** Convert a report's `bigint` fields to strings for JSON transport. */
export function serializeAgentWeeklyReport(
  report: AgentWeeklyReport,
): AgentWeeklyReportJSON {
  const net = centsFromDb(report.netPlayerBalanceChange);
  const rake = centsFromDb(report.totalRakeGenerated);
  return {
    ...report,
    netPlayerBalanceChange: formatCents(net),
    netPlayerBalanceChangeCents: net,
    totalRakeGenerated: formatCents(rake),
    totalRakeGeneratedCents: rake,
    players: report.players.map((p) => {
      const balanceChangeCents = centsFromDb(p.balanceChange);
      const rakeGeneratedCents = centsFromDb(p.rakeGenerated);
      return {
        ...p,
        balanceChange: formatCents(balanceChangeCents),
        balanceChangeCents,
        rakeGenerated: formatCents(rakeGeneratedCents),
        rakeGeneratedCents,
      };
    }),
  };
}

function emptyReport(
  agentUser: { id: string; nickname: string },
  club: { id: string; name: string },
  startDate: Date,
  endDate: Date,
): AgentWeeklyReport {
  return {
    agentId: agentUser.id,
    agentNickname: agentUser.nickname,
    clubId: club.id,
    clubName: club.name,
    period: { start: startDate.toISOString(), end: endDate.toISOString() },
    totalReferredPlayers: 0,
    activePlayers: 0,
    totalSessions: 0,
    netPlayerBalanceChange: 0n,
    totalRakeGenerated: 0n,
    players: [],
  };
}
