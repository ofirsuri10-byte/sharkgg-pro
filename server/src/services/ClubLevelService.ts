import {
  ClubSubscriptionStatus,
  Prisma,
  type Club,
  type ClubLevelConfig,
} from '@prisma/client';

import { mockPaymentsAllowed } from '../lib/config';
import { prisma } from '../lib/prisma';
import { centsToChipAmount } from '../poker/money';
import {
  assertClubOwnerOrAdmin,
  assertClubStaffOrAdmin,
  type ClubActor,
} from './clubAuth';
import {
  ConflictError,
  NotFoundError,
  PaymentRequiredError,
  ValidationError,
} from './errors';

/**
 * ClubLevelService — Sprint 17 club subscription levels.
 *
 * `ClubLevelConfig` (levels 1–7) is reference data seeded by migration, not a
 * hardcoded map, so ops can retune a cap or price with a write instead of a
 * deploy ("dynamic club level management"). `Club.level` is a plain FK into
 * it; billing itself (charging a card, moving PAST_DUE -> CANCELED) is out of
 * scope here — this only tracks the level and the current billing period.
 *
 * Single source of truth (Sprint 22): the tier table lives only in
 * `club_level_configs` (seeded/retuned by migration — currently 25 / 50 / 100
 * / 250 / 500 / 1,000 / 5,000 members at $0 / 29 / 59 / 99 / 199 / 349 / 599
 * a month). Clients read it from `GET /api/clubs/levels`; never hardcode it.
 */

const MIN_LEVEL = 1;
const MAX_LEVEL = 7;
/** Default billing period length applied on level change, in days. */
const BILLING_PERIOD_DAYS = 30;

export interface ClubLevelView {
  level: number;
  name: string;
  /** Member cap enforced on join / membership approval. */
  maxMembers: number;
  /** Monthly price, integer cents — authoritative. */
  monthlyPriceCents: number;
  /** Same price in dollars (`monthlyPriceCents / 100`, e.g. `29`) — display only. */
  price: number;
}

export interface ClubSubscriptionView {
  clubId: string;
  level: number;
  levelName: string;
  maxMembers: number;
  monthlyPriceCents: number;
  /** `monthlyPriceCents / 100` — display only. */
  price: number;
  memberCount: number;
  subscriptionStatus: ClubSubscriptionStatus;
  /** ISO-8601 */
  currentPeriodStart: string;
  /** ISO-8601 | null */
  currentPeriodEnd: string | null;
}

export interface ChangeClubLevelResult {
  clubId: string;
  previousLevel: number;
  level: number;
  subscriptionStatus: ClubSubscriptionStatus;
  currentPeriodStart: string;
  currentPeriodEnd: string;
}

/** All 7 levels, low -> high. Public reference data for the client. */
export async function listClubLevels(): Promise<ClubLevelView[]> {
  const rows = await prisma.clubLevelConfig.findMany({ orderBy: { level: 'asc' } });
  return rows.map(toLevelView);
}

/**
 * A club's current level + subscription standing (including price), for the
 * club-settings screen. Club staff (AGENT+) or a platform ADMIN only — players
 * get the lighter `MyMembership.level`/`maxMembers` fields instead.
 *
 * @throws {NotFoundError} no such club.
 */
export async function getClubSubscription(
  actor: ClubActor,
  clubId: string,
): Promise<ClubSubscriptionView> {
  if (!clubId) throw new ValidationError('clubId is required');
  await assertClubStaffOrAdmin(actor, clubId);

  const club = await prisma.club.findUnique({
    where: { id: clubId, deletedAt: null },
    include: { levelConfig: true, _count: { select: { members: true } } },
  });
  if (!club) throw new NotFoundError('club', clubId);

  return toSubscriptionView(club, club.levelConfig, club._count.members);
}

/**
 * Change a club's subscription level. OWNER or platform ADMIN only. Starts a
 * fresh billing period (today -> +30 days) and re-activates the subscription.
 *
 * **Never free (Sprint 23):** landing on a *paid* tier at or above the current
 * level — an upgrade, or re-selecting the current paid level (a renewal) —
 * needs a verified payment (`assertLevelPaymentVerified`). No payment provider
 * exists yet, so that is a 402 `PAYMENT_REQUIRED` for everyone (platform
 * ADMIN included — there is no separate admin level path) unless dev-only
 * mock payments are on. Downgrades (and moving to the free tier) need no
 * payment.
 *
 * A downgrade that would leave the club over its new member cap is rejected —
 * shrink membership first. The club row is locked for the whole change, so a
 * concurrent join can't slip a member in past the new cap.
 *
 * @throws {ValidationError}      `newLevel` isn't an integer 1–7.
 * @throws {ForbiddenError}       caller isn't the OWNER / a platform ADMIN.
 * @throws {PaymentRequiredError} paid upgrade/renewal without a verified payment.
 * @throws {ConflictError}        downgrade target is below current member count.
 */
export async function changeClubLevel(
  actor: ClubActor,
  clubId: string,
  newLevel: unknown,
): Promise<ChangeClubLevelResult> {
  const level = Number(newLevel);
  if (!Number.isInteger(level) || level < MIN_LEVEL || level > MAX_LEVEL) {
    throw new ValidationError(`level must be an integer ${MIN_LEVEL}–${MAX_LEVEL}`);
  }

  await assertClubOwnerOrAdmin(actor, clubId);

  return prisma.$transaction(async (tx) => {
    await lockClubRow(tx, clubId);
    const club = await tx.club.findUnique({
      where: { id: clubId, deletedAt: null },
      select: { level: true, _count: { select: { members: true } } },
    });
    if (!club) throw new NotFoundError('club', clubId);

    const targetConfig = await tx.clubLevelConfig.findUnique({ where: { level } });
    if (!targetConfig) throw new NotFoundError('club level', String(level));

    if (level >= club.level && targetConfig.monthlyPriceCents > 0) {
      assertLevelPaymentVerified(clubId, targetConfig);
    }

    if (club._count.members > targetConfig.maxMembers) {
      throw new ConflictError(
        `club has ${club._count.members} members — above level ${level}'s cap of ${targetConfig.maxMembers}`,
      );
    }

    const currentPeriodStart = new Date();
    const currentPeriodEnd = new Date(
      currentPeriodStart.getTime() + BILLING_PERIOD_DAYS * 24 * 60 * 60 * 1000,
    );

    const updated = await tx.club.update({
      where: { id: clubId },
      data: {
        level,
        subscriptionStatus: ClubSubscriptionStatus.ACTIVE,
        currentPeriodStart,
        currentPeriodEnd,
        canceledAt: null,
      },
      select: {
        level: true,
        subscriptionStatus: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
      },
    });

    return {
      clubId,
      previousLevel: club.level,
      level: updated.level,
      subscriptionStatus: updated.subscriptionStatus,
      currentPeriodStart: updated.currentPeriodStart.toISOString(),
      currentPeriodEnd: updated.currentPeriodEnd!.toISOString(),
    };
  });
}

/**
 * Payment gate for a paid level change. There is no payment provider yet, so
 * a payment can never be verified for real: refuse with 402
 * `PAYMENT_REQUIRED`, unless dev-only mock payments are enabled
 * (`ALLOW_MOCK_PAYMENTS=true`, never in production — see `mockPaymentsAllowed`).
 * When a real provider lands, verify its receipt here.
 *
 * @throws {PaymentRequiredError}
 */
export function assertLevelPaymentVerified(
  clubId: string,
  target: Pick<ClubLevelConfig, 'level' | 'monthlyPriceCents'>,
): void {
  if (mockPaymentsAllowed()) {
    console.warn(
      `[club-level] MOCK payment accepted: club ${clubId} -> level ${target.level} ` +
        `(${target.monthlyPriceCents} cents/month) — ALLOW_MOCK_PAYMENTS, dev only`,
    );
    return;
  }
  throw new PaymentRequiredError('Payments coming soon');
}

/**
 * `SELECT … FOR UPDATE` on the club row: serialises every member-count-vs-cap
 * decision for one club (joins, approvals, level changes) until `tx` ends.
 * Without it two concurrent joins at `cap - 1` both read `count < cap` under
 * READ COMMITTED and both insert.
 */
async function lockClubRow(tx: Prisma.TransactionClient, clubId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Club" WHERE "id" = ${clubId} FOR UPDATE`;
}

/**
 * Enforce a club's member cap before a new `ClubMember` row is created.
 * Callers (`MembershipService` approval, manual or auto-accept)
 * must run this inside the same transaction as the eventual create: it locks
 * the club row (`lockClubRow`), so concurrent joins are serialised and can't
 * race past the cap.
 *
 * @throws {ConflictError} the club is already at its level's member cap.
 */
export async function assertMemberCapacity(
  tx: Prisma.TransactionClient,
  clubId: string,
): Promise<void> {
  await lockClubRow(tx, clubId);
  const club = await tx.club.findUnique({
    where: { id: clubId, deletedAt: null },
    select: { levelConfig: { select: { maxMembers: true } } },
  });
  if (!club) throw new NotFoundError('club', clubId);

  const memberCount = await tx.clubMember.count({ where: { clubId } });
  if (memberCount >= club.levelConfig.maxMembers) {
    throw new ConflictError(
      `club has reached its member limit (${club.levelConfig.maxMembers}) for its current level — upgrade required`,
    );
  }
}

function toLevelView(row: ClubLevelConfig): ClubLevelView {
  return {
    level: row.level,
    name: row.name,
    maxMembers: row.maxMembers,
    monthlyPriceCents: row.monthlyPriceCents,
    price: centsToChipAmount(row.monthlyPriceCents),
  };
}

function toSubscriptionView(
  club: Pick<Club, 'id' | 'subscriptionStatus' | 'currentPeriodStart' | 'currentPeriodEnd'>,
  levelConfig: ClubLevelConfig,
  memberCount: number,
): ClubSubscriptionView {
  return {
    clubId: club.id,
    level: levelConfig.level,
    levelName: levelConfig.name,
    maxMembers: levelConfig.maxMembers,
    monthlyPriceCents: levelConfig.monthlyPriceCents,
    price: centsToChipAmount(levelConfig.monthlyPriceCents),
    memberCount,
    subscriptionStatus: club.subscriptionStatus,
    currentPeriodStart: club.currentPeriodStart.toISOString(),
    currentPeriodEnd: club.currentPeriodEnd ? club.currentPeriodEnd.toISOString() : null,
  };
}
