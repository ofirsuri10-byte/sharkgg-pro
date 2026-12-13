import {
  AlertSeverity,
  ClubRole,
  Prisma,
  SecurityAlertType,
  type SecurityAlert,
  type SecurityProfile,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import { assertClubOwnerOrAdmin, type ClubActor } from './clubAuth';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';

/**
 * SharkGuardService — "Shark Guard" anti-bot / anti-collusion heuristics.
 *
 * Every model output here is a real DB write against `SecurityProfile` /
 * `SecurityAlert`. The heuristics themselves are intentionally simple for the
 * MVP: the point of this module is the wiring (profiles, risk scoring, alert
 * de-duplication, dashboard aggregation), not the detection science.
 */

/* -------------------------------------------------------------------------- */
/*  Tuning constants                                                          */
/* -------------------------------------------------------------------------- */

const RISK_SCORE_MIN = 0;
const RISK_SCORE_MAX = 100;

/** `getClubCCTVDashboard` surfaces profiles strictly above this score. */
export const DASHBOARD_RISK_THRESHOLD = 20;

/** ROBOTIC_TIMING: rolling window of the most recent per-player action times. */
const TIMING_WINDOW = 8;
/** Need at least this many samples before the timing rule can fire. */
const TIMING_MIN_SAMPLES = 5;
/** Std-dev (ms) at or below which a player's cadence is "suspiciously consistent". */
const TIMING_STDDEV_MS = 60;
/** Risk added each time the robotic-timing rule fires. */
const ROBOTIC_TIMING_RISK_BUMP = 15;

/** Risk added to *each* party when two seated players share an IP. */
const IP_MATCH_RISK_BUMP = 30;

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  [AlertSeverity.LOW]: 0,
  [AlertSeverity.MEDIUM]: 1,
  [AlertSeverity.HIGH]: 2,
  [AlertSeverity.CRITICAL]: 3,
};

/**
 * MVP-only: per-player rolling action timings, keyed by `${clubId}:${userId}`.
 * A real deployment would keep this in Redis or a `PlayerAction` table (the one
 * we deferred from Sprint 1) so it survives restarts and scales horizontally.
 */
const recentTimings = new Map<string, number[]>();

/** Test hook: wipe the in-memory timing state. */
export function _resetTimingState(): void {
  recentTimings.clear();
}

/* -------------------------------------------------------------------------- */
/*  Public result types                                                       */
/* -------------------------------------------------------------------------- */

export interface TimingStats {
  samples: number;
  meanMs: number;
  stdDevMs: number;
  /** True when the cadence is consistent enough to look automated. */
  isRobotic: boolean;
}

export interface LogPlayerActionResult {
  profile: SecurityProfile;
  timing: TimingStats;
  /** The alert opened by this action, or null (rule didn't fire / already open). */
  alertRaised: SecurityAlert | null;
}

export interface IpMatchResult {
  matched: boolean;
  /** The shared IP when `matched`, else null. */
  ip: string | null;
  alertRaised: SecurityAlert | null;
}

type HighRiskProfile = Prisma.SecurityProfileGetPayload<{
  include: { user: { select: { id: true; nickname: true } } };
}>;

type OpenAlert = Prisma.SecurityAlertGetPayload<{
  include: {
    targetUser: { select: { id: true; nickname: true } };
    relatedUser: { select: { id: true; nickname: true } };
  };
}>;

export interface CCTVDashboard {
  clubId: string;
  generatedAt: string;
  /** Profiles with `riskScore > DASHBOARD_RISK_THRESHOLD`, worst first. */
  highRiskProfiles: HighRiskProfile[];
  /** Unresolved alerts, most severe then most recent first. */
  openAlerts: OpenAlert[];
  counts: {
    highRiskPlayers: number;
    openAlerts: number;
    bannedPlayers: number;
  };
}

/* -------------------------------------------------------------------------- */
/*  1. logPlayerAction — ROBOTIC_TIMING heuristic                             */
/* -------------------------------------------------------------------------- */

/**
 * Record one player action for security analysis.
 *
 * Side effects:
 *   • upserts the player's `SecurityProfile` and stores `ipAddress` as
 *     `lastKnownIp`;
 *   • if the player's recent action cadence is suspiciously consistent, bumps
 *     `riskScore` and (unless one is already open) raises a ROBOTIC_TIMING alert.
 *
 * @param actionType poker action name (FOLD/CALL/…); used only in the alert text.
 * @param timeTakenMs wall-clock time the player took to act.
 * @throws {ValidationError} bad arguments.
 * @throws {NotFoundError}   userId / clubId do not exist.
 */
export async function logPlayerAction(
  userId: string,
  clubId: string,
  tableId: string,
  actionType: string,
  timeTakenMs: number,
  ipAddress: string,
): Promise<LogPlayerActionResult> {
  if (!userId || !clubId) {
    throw new ValidationError('userId and clubId are required');
  }
  if (!Number.isFinite(timeTakenMs) || timeTakenMs < 0) {
    throw new ValidationError('timeTakenMs must be a non-negative number');
  }

  const ipData = ipAddress ? { lastKnownIp: ipAddress } : {};

  // 1. Ensure a profile exists and refresh the last-known IP.
  let profile: SecurityProfile;
  try {
    profile = await prisma.securityProfile.upsert({
      where: { userId_clubId: { userId, clubId } },
      create: { userId, clubId, ...ipData },
      update: { ...ipData },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2003'
    ) {
      throw new NotFoundError('user or club', `${userId} / ${clubId}`);
    }
    throw err;
  }

  // 2. Push into the rolling timing window.
  const key = `${clubId}:${userId}`;
  const window = recentTimings.get(key) ?? [];
  window.push(timeTakenMs);
  while (window.length > TIMING_WINDOW) window.shift();
  recentTimings.set(key, window);

  const timing = analyzeTiming(window);

  // 3. Robotic cadence -> raise risk and (maybe) open an alert.
  let alertRaised: SecurityAlert | null = null;
  if (timing.isRobotic) {
    profile = await applyRiskDelta(userId, clubId, ROBOTIC_TIMING_RISK_BUMP);

    const alreadyOpen = await prisma.securityAlert.findFirst({
      where: {
        clubId,
        targetUserId: userId,
        alertType: SecurityAlertType.ROBOTIC_TIMING,
        isResolved: false,
      },
      select: { id: true },
    });

    if (!alreadyOpen) {
      alertRaised = await prisma.securityAlert.create({
        data: {
          clubId,
          targetUserId: userId,
          alertType: SecurityAlertType.ROBOTIC_TIMING,
          severity: severityFromRiskScore(profile.riskScore),
          description:
            `Robotic timing on table ${tableId}: ${timing.samples} actions, ` +
            `mean ${timing.meanMs.toFixed(0)}ms, std-dev ${timing.stdDevMs.toFixed(1)}ms ` +
            `(<= ${TIMING_STDDEV_MS}ms threshold). Latest action: ${actionType}.`,
        },
      });
    }
  }

  return { profile, timing, alertRaised };
}

/* -------------------------------------------------------------------------- */
/*  2. checkIPMatch — IP_MATCH heuristic                                      */
/* -------------------------------------------------------------------------- */

/**
 * Compare two seated players' last-known IPs in a club. On a match, bump both
 * players' risk and raise a single HIGH-severity IP_MATCH alert (unless an
 * unresolved one already links this pair).
 *
 * @throws {ValidationError} bad arguments (including comparing a user to itself).
 * @throws {NotFoundError}   either player has no SecurityProfile in this club.
 */
export async function checkIPMatch(
  userId1: string,
  userId2: string,
  clubId: string,
): Promise<IpMatchResult> {
  if (!userId1 || !userId2 || !clubId) {
    throw new ValidationError('userId1, userId2 and clubId are required');
  }
  if (userId1 === userId2) {
    throw new ValidationError('cannot compare a user against themselves');
  }

  const [p1, p2] = await Promise.all([
    prisma.securityProfile.findUnique({
      where: { userId_clubId: { userId: userId1, clubId } },
      select: { lastKnownIp: true },
    }),
    prisma.securityProfile.findUnique({
      where: { userId_clubId: { userId: userId2, clubId } },
      select: { lastKnownIp: true },
    }),
  ]);
  if (!p1) throw new NotFoundError('security profile', `${userId1} / ${clubId}`);
  if (!p2) throw new NotFoundError('security profile', `${userId2} / ${clubId}`);

  const sharedIp =
    p1.lastKnownIp !== null && p1.lastKnownIp === p2.lastKnownIp
      ? p1.lastKnownIp
      : null;

  if (sharedIp === null) {
    return { matched: false, ip: null, alertRaised: null };
  }

  await Promise.all([
    applyRiskDelta(userId1, clubId, IP_MATCH_RISK_BUMP),
    applyRiskDelta(userId2, clubId, IP_MATCH_RISK_BUMP),
  ]);

  const alreadyOpen = await prisma.securityAlert.findFirst({
    where: {
      clubId,
      alertType: SecurityAlertType.IP_MATCH,
      isResolved: false,
      OR: [
        { targetUserId: userId1, relatedUserId: userId2 },
        { targetUserId: userId2, relatedUserId: userId1 },
      ],
    },
    select: { id: true },
  });

  const alertRaised = alreadyOpen
    ? null
    : await prisma.securityAlert.create({
        data: {
          clubId,
          targetUserId: userId1,
          relatedUserId: userId2,
          alertType: SecurityAlertType.IP_MATCH,
          severity: AlertSeverity.HIGH,
          description:
            `Shared IP ${sharedIp} between two players in the same club — ` +
            `possible collusion or multi-accounting.`,
        },
      });

  return { matched: true, ip: sharedIp, alertRaised };
}

/* -------------------------------------------------------------------------- */
/*  3. getClubCCTVDashboard                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Everything the Club Owner's CCTV screen needs: high-risk profiles and open
 * alerts for one club.
 *
 * @throws {ValidationError} missing clubId.
 * @throws {NotFoundError}   club does not exist.
 */
export async function getClubCCTVDashboard(
  clubId: string,
): Promise<CCTVDashboard> {
  if (!clubId) {
    throw new ValidationError('clubId is required');
  }

  const club = await prisma.club.findUnique({
    where: { id: clubId, deletedAt: null },
    select: { id: true },
  });
  if (!club) {
    throw new NotFoundError('club', clubId);
  }

  const [highRiskProfiles, openAlerts, bannedPlayers] = await Promise.all([
    prisma.securityProfile.findMany({
      where: { clubId, riskScore: { gt: DASHBOARD_RISK_THRESHOLD } },
      orderBy: [{ riskScore: 'desc' }, { userId: 'asc' }],
      include: { user: { select: { id: true, nickname: true } } },
    }),
    prisma.securityAlert.findMany({
      where: { clubId, isResolved: false },
      include: {
        targetUser: { select: { id: true, nickname: true } },
        relatedUser: { select: { id: true, nickname: true } },
      },
    }),
    prisma.securityProfile.count({ where: { clubId, isBanned: true } }),
  ]);

  // Prisma can't ORDER BY an enum in a custom rank order, so sort in memory:
  // most severe first, then most recent first.
  const sortedAlerts = [...openAlerts].sort((a, b) => {
    const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    return bySeverity !== 0
      ? bySeverity
      : b.timestamp.getTime() - a.timestamp.getTime();
  });

  return {
    clubId,
    generatedAt: new Date().toISOString(),
    highRiskProfiles,
    openAlerts: sortedAlerts,
    counts: {
      highRiskPlayers: highRiskProfiles.length,
      openAlerts: sortedAlerts.length,
      bannedPlayers,
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Internal helpers                                                          */
/* -------------------------------------------------------------------------- */

function analyzeTiming(samples: number[]): TimingStats {
  const n = samples.length;
  const mean = n === 0 ? 0 : samples.reduce((sum, v) => sum + v, 0) / n;
  const stdDev =
    n < 2
      ? 0
      : Math.sqrt(
          samples.reduce((sum, v) => sum + (v - mean) ** 2, 0) / n,
        );

  return {
    samples: n,
    meanMs: mean,
    stdDevMs: stdDev,
    isRobotic: n >= TIMING_MIN_SAMPLES && stdDev <= TIMING_STDDEV_MS,
  };
}

function severityFromRiskScore(score: number): AlertSeverity {
  if (score >= 85) return AlertSeverity.CRITICAL;
  if (score >= 60) return AlertSeverity.HIGH;
  if (score >= 35) return AlertSeverity.MEDIUM;
  return AlertSeverity.LOW;
}

/**
 * Add `delta` to a profile's risk score, clamped to [0, 100]. Runs in a
 * transaction so concurrent bumps don't lose an update. Auto-bans at 100.
 */
async function applyRiskDelta(
  userId: string,
  clubId: string,
  delta: number,
): Promise<SecurityProfile> {
  return prisma.$transaction(async (tx) => {
    const current = await tx.securityProfile.findUnique({
      where: { userId_clubId: { userId, clubId } },
    });
    if (!current) {
      throw new NotFoundError('security profile', `${userId} / ${clubId}`);
    }

    const nextScore = clamp(
      current.riskScore + delta,
      RISK_SCORE_MIN,
      RISK_SCORE_MAX,
    );

    return tx.securityProfile.update({
      where: { userId_clubId: { userId, clubId } },
      data: {
        riskScore: nextScore,
        isBanned: current.isBanned || nextScore >= RISK_SCORE_MAX,
      },
    });
  });
}

/** Owner / platform admin. A ban survives leave + rejoin (the profile row stays). */
export async function setMemberBan(
  actor: ClubActor,
  clubId: string,
  userId: string,
  banned: boolean,
): Promise<{ userId: string; clubId: string; isBanned: boolean }> {
  if (!userId) throw new ValidationError('userId is required');
  if (userId === actor.userId) throw new ValidationError('you cannot ban yourself');
  await assertClubOwnerOrAdmin(actor, clubId);
  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId } },
    select: { role: true },
  });
  if (!member) throw new NotFoundError('club membership', userId);
  if (member.role === ClubRole.OWNER) {
    throw new ForbiddenError('the club owner cannot be banned');
  }
  const profile = await prisma.securityProfile.upsert({
    where: { userId_clubId: { userId, clubId } },
    create: { userId, clubId, isBanned: banned },
    update: { isBanned: banned },
  });
  return { userId, clubId, isBanned: profile.isBanned };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
