import {
  ClubRole,
  ClubSubscriptionStatus,
  type GameType,
  Prisma,
  type TableStatus,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import { presentCredit } from './creditPolicy';
import { centsFromDb, centsToChipAmount } from '../poker/money';
import { maxSeatsForGameType, TABLE_FORM_SELECT, tableFormView, type TableFormView, tableMoneyView, type TableMoneyView } from './TableService';
import { assertClubExists, assertClubOwnerOrAdmin, getClubRole, type ClubActor } from './clubAuth';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';

/**
 * ClubService — club discovery + membership for the lobby.
 *
 * Players find clubs by the 6-digit public `displayId` (`searchClubByDisplayId`)
 * and then **apply** (`MembershipService.requestMembership`); a member row is
 * only ever created by an approval (the owner's, or the club's own
 * `autoAcceptMembers` setting). There is deliberately no join-by-code path —
 * the old `POST /api/clubs/join` let anyone into a private club with just its
 * 6-digit number and was removed (audit S3).
 */

const DISPLAY_ID_RE = /^\d{6}$/;

export interface MemberClubSummary {
  clubId: string;
  displayId: string;
  name: string;
  role: ClubRole;
  memberCount: number;
  /** Live (not deleted) tables in the club. */
  tableCount: number;
  /** ISO-8601 */
  joinedAt: string;
  /** Owner-uploaded club logo, or `null` until one is set. */
  logoUri: string | null;
  /** Club subscription level, 1–7. */
  level: number;
  /** This level's member cap — pair with memberCount for a capacity badge. */
  maxMembers: number;
}

export interface ClubSearchResult {
  clubId: string;
  displayId: string;
  name: string;
  memberCount: number;
  /** Live (not deleted) tables in the club. */
  tableCount: number;
  /** true if the requesting user is already a member. */
  isMember: boolean;
}

export interface MyMembership {
  // ---- Club header (Sprint 22) ----
  clubId: string;
  /** 6-digit public club code. */
  displayId: string;
  name: string;
  /** Current member count — pair with `maxMembers` for a capacity badge. */
  memberCount: number;
  /** Live (not deleted) tables in the club. */
  tableCount: number;

  isMember: boolean;
  role: ClubRole | null;
  /** Caller's club balance, integer cents — authoritative. */
  chipsCents: number;
  /** Same balance in chips (`chipsCents / 100`, e.g. `714.11`) — display only. */
  chips: number;
  /** Current club-wide Bad Beat Jackpot pool, integer cents. */
  badBeatJackpotCents: number;
  /** Same pool in chips (`/ 100`) — display only. */
  badBeatJackpot: number;
  /** Club subscription level, 1–7. */
  level: number;
  maxMembers: number;
  subscriptionStatus: ClubSubscriptionStatus;
  /** ISO-8601 | null */
  currentPeriodEnd: string | null;
  /** Join requests are approved instantly when true (Sprint 20). */
  autoAcceptMembers: boolean;
  /** Current club logo URL (null if none) — lets ClubInterior refresh it. */
  logoUri: string | null;
  /** Lobby notice. Empty string when unset. */
  notice: string;
  /** Blue C credit. Hidden (`creditVisible: false`) for players and non-members. */
  creditVisible: boolean;
  creditUnlimited: boolean;
  /** Null when hidden or unlimited. Integer cents otherwise. */
  creditCents: number | null;
}

export interface ClubSettingsView {
  clubId: string;
  autoAcceptMembers: boolean;
}

/* -------------------------------------------------------------------------- */
/*  Discovery                                                                 */
/* -------------------------------------------------------------------------- */

/** Look up a club by its 6-digit public id. Auth'd — also reports membership. */
export async function searchClubByDisplayId(
  userId: string,
  displayId: string,
): Promise<ClubSearchResult> {
  const code = String(displayId ?? '').trim();
  if (!DISPLAY_ID_RE.test(code)) {
    throw new ValidationError('a club id is exactly 6 digits');
  }

  const club = await prisma.club.findUnique({
    where: { displayId: code, deletedAt: null },
    select: {
      id: true,
      displayId: true,
      name: true,
      _count: {
        select: { members: true, tables: { where: { deletedAt: null } } },
      },
      members: { where: { userId }, select: { id: true } },
    },
  });
  if (!club) {
    throw new NotFoundError('club', code);
  }

  return {
    clubId: club.id,
    displayId: club.displayId,
    name: club.name,
    memberCount: club._count.members,
    tableCount: club._count.tables,
    isMember: club.members.length > 0,
  };
}

export interface CreateClubResult {
  clubId: string;
  displayId: string;
  name: string;
  /** the creator's per-club role (always OWNER). */
  role: ClubRole;
}

/**
 * Open-platform club creation: any authenticated user may create a club and
 * becomes its OWNER (their global `User.role` is untouched).
 *
 * @throws {ValidationError} bad name.
 * @throws {NotFoundError}   the user doesn't exist.
 */
export async function createClub(
  userId: string,
  rawName: string,
): Promise<CreateClubResult> {
  if (!userId) {
    throw new ValidationError('userId is required');
  }
  const name = String(rawName ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 40) {
    throw new ValidationError('club name must be 3–40 characters');
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true },
  });
  if (!user) {
    throw new NotFoundError('user', userId);
  }

  // Retry on the (tiny) chance two creators pick the same random displayId.
  for (let attempt = 0; attempt < 5; attempt++) {
    const displayId = await generateClubDisplayId();
    try {
      const club = await prisma.club.create({
        data: {
          displayId,
          name,
          ownerId: userId,
          members: { create: { userId, role: ClubRole.OWNER, creditUnlimited: true } },
        },
        select: { id: true, displayId: true, name: true },
      });

      // Shark Guard profile shell for the owner.
      await prisma.securityProfile.upsert({
        where: { userId_clubId: { userId, clubId: club.id } },
        create: { userId, clubId: club.id },
        update: {},
      });

      return {
        clubId: club.id,
        displayId: club.displayId,
        name: club.name,
        role: ClubRole.OWNER,
      };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002' &&
        String(err.meta?.target ?? '').includes('displayId')
      ) {
        continue; // collision — pick a new id
      }
      throw err;
    }
  }
  throw new Error('could not allocate a unique club display id');
}

/** A random unused 6-digit display id (for club creation / seeding). */
export async function generateClubDisplayId(): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = String(Math.floor(100000 + Math.random() * 900000));
    const taken = await prisma.club.findUnique({
      where: { displayId: candidate },
      select: { id: true },
    });
    if (!taken) return candidate;
  }
  throw new Error('could not allocate a unique club display id');
}

/**
 * Every club `userId` belongs to, newest membership first — the lobby list.
 */
export async function getMemberClubs(
  userId: string,
): Promise<MemberClubSummary[]> {
  if (!userId) {
    throw new ValidationError('userId is required');
  }

  const memberships = await prisma.clubMember.findMany({
    where: { userId, club: { deletedAt: null } },
    orderBy: { joinedAt: 'desc' },
    select: {
      role: true,
      joinedAt: true,
      club: {
        select: {
          id: true,
          displayId: true,
          name: true,
          logoUri: true,
          level: true,
          levelConfig: { select: { maxMembers: true } },
          _count: {
            select: { members: true, tables: { where: { deletedAt: null } } },
          },
        },
      },
    },
  });

  return memberships.map((m) => ({
    clubId: m.club.id,
    displayId: m.club.displayId,
    name: m.club.name,
    logoUri: m.club.logoUri,
    role: m.role,
    memberCount: m.club._count.members,
    tableCount: m.club._count.tables,
    joinedAt: m.joinedAt.toISOString(),
    level: m.club.level,
    maxMembers: m.club.levelConfig.maxMembers,
  }));
}

/** The requesting user's membership state in one club (role + chip bankroll). */
export async function getMyMembership(
  userId: string,
  clubId: string,
): Promise<MyMembership> {
  if (!userId || !clubId) {
    throw new ValidationError('userId and clubId are required');
  }

  const [membership, club] = await Promise.all([
    prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId } },
      select: { role: true, chipsCents: true, creditCents: true, creditUnlimited: true },
    }),
    prisma.club.findUnique({
      where: { id: clubId, deletedAt: null },
      select: {
        id: true,
        displayId: true,
        name: true,
        _count: {
          select: { members: true, tables: { where: { deletedAt: null } } },
        },
        badBeatJackpotCents: true,
        level: true,
        subscriptionStatus: true,
        currentPeriodEnd: true,
        autoAcceptMembers: true,
        logoUri: true,
        notice: true,
        levelConfig: { select: { maxMembers: true } },
      },
    }),
  ]);
  if (!club) {
    throw new NotFoundError('club', clubId);
  }

  const header = {
    clubId: club.id,
    displayId: club.displayId,
    name: club.name,
    memberCount: club._count.members,
    tableCount: club._count.tables,
  };
  const badBeatJackpotCents = centsFromDb(club.badBeatJackpotCents);
  const badBeatJackpot = centsToChipAmount(badBeatJackpotCents);
  const chipsCents = membership ? centsFromDb(membership.chipsCents) : 0;
  const level = club.level;
  const maxMembers = club.levelConfig.maxMembers;
  const subscriptionStatus = club.subscriptionStatus;
  const currentPeriodEnd = club.currentPeriodEnd ? club.currentPeriodEnd.toISOString() : null;
  const autoAcceptMembers = club.autoAcceptMembers;
  const logoUri = club.logoUri;
  const notice = club.notice;
  const credit = presentCredit(
    membership?.role ?? null,
    membership?.creditUnlimited ?? false,
    membership ? centsFromDb(membership.creditCents) : 0,
  );

  return membership
    ? {
        ...header,
        isMember: true,
        role: membership.role,
        chipsCents,
        chips: centsToChipAmount(chipsCents),
        badBeatJackpotCents,
        badBeatJackpot,
        level,
        maxMembers,
        subscriptionStatus,
        currentPeriodEnd,
        autoAcceptMembers,
        logoUri,
        notice,
        ...credit,
      }
    : {
        ...header,
        isMember: false,
        role: null,
        chipsCents: 0,
        chips: 0,
        badBeatJackpotCents,
        badBeatJackpot,
        level,
        maxMembers,
        subscriptionStatus,
        currentPeriodEnd,
        autoAcceptMembers,
        logoUri,
        notice,
        ...credit,
      };
}

/** Club OWNER, MASTER, or platform ADMIN. */
export async function updateClubNotice(
  actor: ClubActor,
  clubId: string,
  rawNotice: unknown,
): Promise<{ clubId: string; notice: string }> {
  if (typeof rawNotice !== 'string') {
    throw new ValidationError('notice must be a string');
  }
  const notice = rawNotice.replace(/\r\n/g, '\n').trim();
  if (notice.length > 2000) {
    throw new ValidationError('notice must be at most 2000 characters');
  }
  await assertClubExists(clubId);
  const role = await getClubRole(actor.userId, clubId);
  const allowed =
    role === 'OWNER' || role === 'MASTER' || actor.globalRole === 'ADMIN';
  if (!allowed) {
    throw new ForbiddenError('only the club owner or a manager may edit the notice');
  }
  const club = await prisma.club.update({
    where: { id: clubId },
    data: { notice },
    select: { id: true, notice: true },
  });
  return { clubId: club.id, notice: club.notice };
}

/* -------------------------------------------------------------------------- */
/*  Settings                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Update club-wide settings. **Club OWNER or global ADMIN only.** Currently just
 * `autoAcceptMembers`; turning it on does not retro-approve the pending queue —
 * those requests are approved by the owner, or on the applicant's next re-apply.
 *
 * @throws {ValidationError} `autoAcceptMembers` missing / not a boolean.
 * @throws {NotFoundError}   no such club.
 * @throws {ForbiddenError}  caller is not the owner / a platform admin.
 */
export async function updateClubSettings(
  actor: ClubActor,
  clubId: string,
  rawAutoAccept: unknown,
): Promise<ClubSettingsView> {
  if (typeof rawAutoAccept !== 'boolean') {
    throw new ValidationError('autoAcceptMembers must be a boolean');
  }
  await assertClubOwnerOrAdmin(actor, clubId);

  const club = await prisma.club.update({
    where: { id: clubId },
    data: { autoAcceptMembers: rawAutoAccept },
    select: { id: true, autoAcceptMembers: true },
  });
  return { clubId: club.id, autoAcceptMembers: club.autoAcceptMembers };
}

/* -------------------------------------------------------------------------- */
/*  Tables                                                                    */
/* -------------------------------------------------------------------------- */

export interface ClubTableSummary extends TableMoneyView, TableFormView {
  id: string;
  gameType: GameType;
  maxPlayers: number;
  actionTime: number;
  // Advanced configuration — drives the lobby badges.
  timeBank: boolean;
  isBadBeat: boolean;
  straddle: boolean;
  bombPot: boolean;
  runItMultiTime: boolean;
  insurance: boolean;
  status: TableStatus;
  /** Seats that can actually be dealt in (≤ `maxPlayers`; legacy rows are clamped per game). */
  maxSeats: number;
  /** Occupied seats right now (players + bots), 0 if the table isn't live — render "seatedCount / maxSeats". */
  seatedCount: number;
  /** A hand is being played right now (false if the table isn't live). */
  handRunning: boolean;
  pinned: boolean;
  /** Null when the table has no VPIP minimum. */
  minVpip: number | null;
  /** "" | AOF | SHORT | SNG | MTT */
  variant: string;
  /** ISO-8601 countdown, or null for an open cash game. */
  sessionEndsAt: string | null;
}

/**
 * Live table occupancy lookup, injected by the route (keeps sockets out of the
 * service layer). Null = the table isn't live in memory (empty, idle).
 */
export type LiveTableLookup = (
  tableId: string,
) => { seatedCount: number; handRunning: boolean } | null;

/**
 * Tables in a club — ACTIVE first, then by stakes. The caller must be a member.
 *
 * @throws {ValidationError} missing arguments.
 * @throws {NotFoundError}   the caller isn't a member of this club.
 */
export async function getClubTables(
  userId: string,
  clubId: string,
  liveInfoOf: LiveTableLookup = () => null,
): Promise<ClubTableSummary[]> {
  if (!userId || !clubId) {
    throw new ValidationError('userId and clubId are required');
  }

  const membership = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId }, club: { deletedAt: null } },
    select: { role: true },
  });
  if (!membership) {
    throw new NotFoundError('club membership', `${userId} @ ${clubId}`);
  }

  const tables = await prisma.table.findMany({
    where: { clubId, deletedAt: null },
    orderBy: [{ pinned: 'desc' }, { status: 'asc' }, { bigBlindCents: 'asc' }],
    select: {
      id: true,
      gameType: true,
      smallBlindCents: true,
      bigBlindCents: true,
      buyInMinCents: true,
      buyInMaxCents: true,
      feeBps: true,
      feeCapCents: true,
      anteCents: true,
      ...TABLE_FORM_SELECT,
      maxPlayers: true,
      actionTime: true,
      timeBank: true,
      isBadBeat: true,
      straddle: true,
      bombPot: true,
      runItMultiTime: true,
      insurance: true,
      status: true,
      pinned: true,
      minVpip: true,
      variant: true,
      sessionEndsAt: true,
    },
  });
  return tables.map((row) => {
    const live = liveInfoOf(row.id);
    const {
      smallBlindCents, bigBlindCents, buyInMinCents, buyInMaxCents, feeBps, feeCapCents, anteCents,
      gameMode, boards, autoStartPlayers, title,
      isPrivate, hiLo, evCashout, recurring, noTurnNoShow, buyInAuth, callTimeMinutes, noRatholeHours, restrictions,
      ...t
    } = row;
    return {
      ...t,
      ...tableMoneyView({ smallBlindCents, bigBlindCents, buyInMinCents, buyInMaxCents, feeBps, feeCapCents, anteCents }),
      ...tableFormView({
        gameMode, boards, autoStartPlayers, title,
        isPrivate, hiLo, evCashout, recurring, noTurnNoShow, buyInAuth, callTimeMinutes, noRatholeHours, restrictions,
      }),
      sessionEndsAt: t.sessionEndsAt ? t.sessionEndsAt.toISOString() : null,
      maxSeats: Math.min(t.maxPlayers, maxSeatsForGameType(t.gameType)),
      seatedCount: live?.seatedCount ?? 0,
      handRunning: live?.handRunning ?? false,
    };
  });
}
