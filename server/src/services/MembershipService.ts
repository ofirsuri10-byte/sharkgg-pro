import {
  ClubRole,
  MembershipRequestStatus,
  Prisma,
  UserRole,
  type MembershipRequest,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, centsToChipAmount, formatCents } from '../poker/money';
import { creditUnlimitedForRole, presentCredit } from './creditPolicy';
import { assertMemberCapacity } from './ClubLevelService';
import {
  assertClubExists,
  assertClubOwnerOrAdmin,
  assertClubStaffOrAdmin,
  CLUB_ROLE_RANK,
  clubRoleAtLeast,
  getClubRole,
  type ClubActor,
} from './clubAuth';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from './errors';

/**
 * MembershipService — the "apply → owner approves" join flow (Sprint 9).
 *
 * A `MembershipRequest` is the application; a `ClubMember` row is only created
 * when the request is approved, so every other membership check in the codebase
 * ("is this user a member?") keeps its exact meaning. This is the only
 * way into a club: the legacy join-by-code route was removed (audit S3).
 */

export interface MembershipRequestView {
  id: string;
  clubId: string;
  userId: string;
  status: MembershipRequestStatus;
  message: string | null;
  /** The referring agent's user id (`referrerCode` on apply), if any. */
  referrerUserId: string | null;
  /** ISO-8601 */
  createdAt: string;
  /** ISO-8601 | null */
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  /** Present on list responses. */
  user?: { nickname: string; avatarUri: string | null };
}

export interface SetRevenueShareResult {
  clubId: string;
  userId: string;
  previousRevenueShare: number;
  revenueShare: number;
}

export interface ClubMemberView {
  /** This member's `ClubMember.id` — used as the referral-tree node id. */
  membershipId: string;
  userId: string;
  role: ClubRole;
  /** This member's Red Chips bankroll in the club, integer cents — authoritative. */
  chipsCents: number;
  /** Same balance in chips (`chipsCents / 100`, e.g. `714.11`) — display only. */
  chips: number;
  /** Automatic revenue-share cut, as an agent, 0–100 (%). */
  revenueShare: number;
  /** ISO-8601 */
  joinedAt: string;
  /** Legacy: the AGENT (User id) who referred this member, if any. */
  referredByAgentId: string | null;
  /** Sprint 12 referral tree: the `ClubMember.id` directly above this member. */
  referrerId: string | null;
  user: { id: string; nickname: string; avatarUri: string | null };
  creditVisible: boolean;
  creditUnlimited: boolean;
  /** Null when hidden or unlimited. Integer cents otherwise. */
  creditCents: number | null;
}

export interface RejectMembershipResult {
  clubId: string;
  userId: string;
  deleted: true;
}

export interface ChangeMemberRoleResult {
  clubId: string;
  userId: string;
  previousRole: ClubRole;
  role: ClubRole;
  /** false if `newRole` equalled the member's current role (no-op). */
  changed: boolean;
}

/**
 * Roles the role-management endpoint may assign. `OWNER` is deliberately absent
 * — ownership is set at club creation and changed only by an ownership transfer.
 */
export const ASSIGNABLE_CLUB_ROLES: readonly ClubRole[] = [
  ClubRole.MASTER,
  ClubRole.SUPER_AGENT,
  ClubRole.AGENT,
  ClubRole.PLAYER,
];

export interface ApproveMembershipResult {
  request: MembershipRequestView;
  membership: {
    id: string;
    clubId: string;
    userId: string;
    role: ClubRole;
    chipsCents: number;
    /** `chipsCents / 100` — display only. */
    chips: number;
    /** The referrer's `ClubMember.id` this member was wired under, if any. */
    referrerId: string | null;
    /** true if this call created the membership row. */
    created: boolean;
  };
}

/* -------------------------------------------------------------------------- */
/*  Apply                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A player applies to join `clubId`.
 *
 * Idempotent: an existing PENDING request is returned unchanged; a previously
 * REJECTED request is reopened (status → PENDING). Being an active member is a
 * conflict.
 *
 * If the club has `autoAcceptMembers` on, the request is approved in the same
 * transaction (identical to a manual approve, `resolvedByUserId` null) and the
 * returned view has status APPROVED. If the club is at its member cap the
 * request is left PENDING for the owner instead of failing the application.
 *
 * @throws {NotFoundError}   the club or the user does not exist.
 * @throws {ConflictError}   the caller is already a member of the club.
 * @throws {ValidationError} bad message.
 */
export async function requestMembership(
  userId: string,
  clubId: string,
  rawMessage?: unknown,
  rawReferrerCode?: unknown,
): Promise<MembershipRequestView> {
  if (!userId) throw new ValidationError('userId is required');
  await assertClubExists(clubId);

  const message = parseMessage(rawMessage);
  const referrerUserId = await resolveReferrerCode(
    rawReferrerCode,
    clubId,
    userId,
  );

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true },
  });
  if (!user) throw new NotFoundError('user', userId);

  const existingMember = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId } },
    select: { id: true },
  });
  if (existingMember) {
    throw new ConflictError('you are already a member of this club');
  }

  const existing = await prisma.membershipRequest.findUnique({
    where: { clubId_userId: { clubId, userId } },
  });

  if (existing?.status === MembershipRequestStatus.PENDING) {
    // A request filed before auto-accept was switched on still gets through.
    return (await tryAutoApprove(clubId, existing)) ?? toRequestView(existing);
  }

  const row = existing
    ? await prisma.membershipRequest.update({
        where: { id: existing.id },
        data: {
          status: MembershipRequestStatus.PENDING,
          message,
          referrerUserId,
          resolvedAt: null,
          resolvedByUserId: null,
        },
      })
    : await prisma.membershipRequest.create({
        data: { clubId, userId, message, referrerUserId },
      });

  return (await tryAutoApprove(clubId, row)) ?? toRequestView(row);
}

/**
 * Approve `request` on the spot if its club has `autoAcceptMembers` on.
 * Returns the resolved view, or `null` when the request should stay PENDING
 * (auto-accept off, club at its member cap, or it was resolved concurrently).
 */
async function tryAutoApprove(
  clubId: string,
  request: MembershipRequest,
): Promise<MembershipRequestView | null> {
  const club = await prisma.club.findUnique({
    where: { id: clubId, deletedAt: null },
    select: { autoAcceptMembers: true },
  });
  if (!club?.autoAcceptMembers) return null;

  try {
    const result = await prisma.$transaction((tx) =>
      approveRequestTx(tx, clubId, request.id, null),
    );
    return result.request;
  } catch (err) {
    // Full club / request resolved by the owner in the meantime: leave it for
    // the manual queue rather than failing the applicant's request.
    if (err instanceof ConflictError) return null;
    throw err;
  }
}

/**
 * Validate an optional `referrerCode` (the referring agent's *user id*).
 * Returns the referrer's user id, or `null` when no code was supplied.
 *
 * @throws {ValidationError} the code names the applicant, a non-member, or a
 *                           member who is not agent-tier.
 */
async function resolveReferrerCode(
  raw: unknown,
  clubId: string,
  applicantUserId: string,
): Promise<string | null> {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new ValidationError('referrerCode must be a string');
  }
  const referrerUserId = raw.trim();
  if (!referrerUserId) return null;

  if (referrerUserId === applicantUserId) {
    throw new ValidationError('you cannot refer yourself');
  }

  const referrer = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: referrerUserId } },
    select: { role: true },
  });
  if (!referrer) {
    throw new ValidationError('referrerCode is not a member of this club');
  }
  if (!clubRoleAtLeast(referrer.role, ClubRole.AGENT)) {
    throw new ValidationError('referrerCode is not an agent in this club');
  }
  return referrerUserId;
}

/* -------------------------------------------------------------------------- */
/*  Approve                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The club OWNER (or a global ADMIN) approves `targetUserId`'s application,
 * creating their `ClubMember` row (role PLAYER, 0 chips) atomically with the
 * status flip.
 *
 * @throws {NotFoundError}  no club, or no request from that user.
 * @throws {ForbiddenError} caller is not the owner / a platform admin.
 * @throws {ConflictError}  the request is already APPROVED / REJECTED.
 */
export async function approveMembership(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
): Promise<ApproveMembershipResult> {
  if (!targetUserId) throw new ValidationError('a target userId is required');

  await assertClubOwnerOrAdmin(actor, clubId);

  return prisma.$transaction(async (tx) => {
    const request = await tx.membershipRequest.findUnique({
      where: { clubId_userId: { clubId, userId: targetUserId } },
      select: { id: true },
    });
    if (!request) {
      throw new NotFoundError(
        'membership request',
        `${targetUserId} @ ${clubId}`,
      );
    }
    return approveRequestTx(tx, clubId, request.id, actor.userId);
  });
}

/**
 * Shared approval step (manual approve + auto-accept): flip a PENDING request
 * to APPROVED and create the applicant's `ClubMember` row (role PLAYER,
 * 0 chips, wired under their referrer) plus Shark Guard profile. Must run
 * inside a transaction.
 *
 * @param resolvedByUserId the approving user, or `null` for auto-accept.
 * @throws {ConflictError} the request is not PENDING, or the club is full.
 */
async function approveRequestTx(
  tx: Prisma.TransactionClient,
  clubId: string,
  requestId: string,
  resolvedByUserId: string | null,
): Promise<ApproveMembershipResult> {
  const request = await tx.membershipRequest.findUniqueOrThrow({
    where: { id: requestId },
  });
  const targetUserId = request.userId;
  if (request.status !== MembershipRequestStatus.PENDING) {
    throw new ConflictError(
      `request is already ${request.status.toLowerCase()}`,
    );
  }

  const existing = await tx.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: targetUserId } },
    select: { id: true, role: true, chipsCents: true, referrerId: true },
  });

  // Wire the new member into the referral tree, if the request named an agent
  // who is still an agent-tier member of the club.
  let referrerMembershipId: string | null = null;
  if (!existing && request.referrerUserId) {
    const referrer = await tx.clubMember.findUnique({
      where: {
        clubId_userId: { clubId, userId: request.referrerUserId },
      },
      select: { id: true, role: true },
    });
    if (referrer && clubRoleAtLeast(referrer.role, ClubRole.AGENT)) {
      referrerMembershipId = referrer.id;
    }
  }

  if (!existing) {
    await assertMemberCapacity(tx, clubId);
  }

  const membership =
    existing ??
    (await tx.clubMember.create({
      data: {
        clubId,
        userId: targetUserId,
        role: ClubRole.PLAYER,
        referrerId: referrerMembershipId,
        // Keep the legacy user-pointer in sync for the weekly report.
        referredByAgentId: referrerMembershipId
          ? request.referrerUserId
          : null,
      },
      select: { id: true, role: true, chipsCents: true, referrerId: true },
    }));

  // Give Shark Guard a profile row to write to from the first hand.
  await tx.securityProfile.upsert({
    where: { userId_clubId: { userId: targetUserId, clubId } },
    create: { userId: targetUserId, clubId },
    update: {},
  });

  const resolved = await tx.membershipRequest.update({
    where: { id: request.id },
    data: {
      status: MembershipRequestStatus.APPROVED,
      resolvedAt: new Date(),
      resolvedByUserId,
    },
  });

  return {
    request: toRequestView(resolved),
    membership: {
      id: membership.id,
      clubId,
      userId: targetUserId,
      role: membership.role,
      chipsCents: centsFromDb(membership.chipsCents),
      chips: centsToChipAmount(centsFromDb(membership.chipsCents)),
      referrerId: membership.referrerId,
      created: !existing,
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  List                                                                      */
/* -------------------------------------------------------------------------- */

/** Pending applications for a club, oldest first. OWNER / ADMIN only. */
export async function listPendingMembershipRequests(
  actor: ClubActor,
  clubId: string,
): Promise<MembershipRequestView[]> {
  await assertClubOwnerOrAdmin(actor, clubId);

  const rows = await prisma.membershipRequest.findMany({
    where: { clubId, status: MembershipRequestStatus.PENDING },
    orderBy: { createdAt: 'asc' },
    include: { user: { select: { nickname: true, avatarUri: true } } },
  });

  return rows.map((r) => ({ ...toRequestView(r), user: r.user }));
}

/**
 * Reject (hard-delete) a pending application for `targetUserId`.
 * **Club OWNER or global ADMIN only.**
 *
 * The row is removed from the database; the applicant may re-apply later with a
 * fresh request. Only PENDING requests can be rejected — an already-APPROVED
 * request means the user is a member (409).
 *
 * @throws {NotFoundError}  no club, or no request from that user.
 * @throws {ForbiddenError} caller is not the owner / a platform admin.
 * @throws {ConflictError}  the request is not PENDING.
 */
export async function rejectMembershipRequest(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
): Promise<RejectMembershipResult> {
  if (!targetUserId) throw new ValidationError('a target userId is required');

  await assertClubOwnerOrAdmin(actor, clubId);

  const request = await prisma.membershipRequest.findUnique({
    where: { clubId_userId: { clubId, userId: targetUserId } },
    select: { id: true, status: true },
  });
  if (!request) {
    throw new NotFoundError(
      'membership request',
      `${targetUserId} @ ${clubId}`,
    );
  }
  if (request.status !== MembershipRequestStatus.PENDING) {
    throw new ConflictError(
      `request is already ${request.status.toLowerCase()} and cannot be rejected`,
    );
  }

  await prisma.membershipRequest.delete({ where: { id: request.id } });

  return { clubId, userId: targetUserId, deleted: true };
}

/* -------------------------------------------------------------------------- */
/*  Role management (agent network hierarchy)                                  */
/* -------------------------------------------------------------------------- */

/**
 * Promote / demote a member within the agent network hierarchy
 * (`MASTER` > `SUPER_AGENT` > `AGENT` > `PLAYER`).
 *
 * Authorization:
 *  - Club **OWNER** (or a global **ADMIN**): may set any member to any of the
 *    four assignable roles.
 *  - Club **MASTER**: may only act on members ranked *below* `MASTER`, and may
 *    only assign `SUPER_AGENT` or `AGENT`.
 *  - Anyone else: forbidden.
 *
 * The `OWNER` role can neither be assigned here nor stripped from the owner.
 * You cannot change your own role.
 *
 * @throws {ValidationError} `newRole` missing / not an assignable role.
 * @throws {NotFoundError}   no club, or the target is not a member.
 * @throws {ForbiddenError}  caller lacks the authority for this change.
 */
export async function changeMemberRole(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  rawNewRole: unknown,
): Promise<ChangeMemberRoleResult> {
  if (!targetUserId) throw new ValidationError('a target userId is required');

  const newRole = parseAssignableRole(rawNewRole);

  await assertClubExists(clubId);

  if (targetUserId === actor.userId) {
    throw new ForbiddenError('you cannot change your own role');
  }

  // Caller's effective seniority. A global ADMIN acts with OWNER authority.
  const callerClubRole = await getClubRole(actor.userId, clubId);
  const callerRank =
    actor.globalRole === UserRole.ADMIN
      ? CLUB_ROLE_RANK[ClubRole.OWNER]
      : callerClubRole !== null
        ? CLUB_ROLE_RANK[callerClubRole]
        : -1;

  if (callerRank < CLUB_ROLE_RANK[ClubRole.MASTER]) {
    throw new ForbiddenError('only an owner or master may change member roles');
  }

  const target = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: targetUserId } },
    select: { id: true, role: true },
  });
  if (!target) {
    throw new NotFoundError('club membership', `${targetUserId} @ ${clubId}`);
  }
  if (target.role === ClubRole.OWNER) {
    throw new ForbiddenError('the club owner role cannot be changed here');
  }

  const isOwnerAuthority = callerRank >= CLUB_ROLE_RANK[ClubRole.OWNER];
  if (!isOwnerAuthority) {
    // MASTER: target must rank strictly below MASTER…
    if (CLUB_ROLE_RANK[target.role] >= CLUB_ROLE_RANK[ClubRole.MASTER]) {
      throw new ForbiddenError(
        'a master cannot modify an owner or another master',
      );
    }
    // …and the new role may only be SUPER_AGENT or AGENT.
    if (
      newRole !== ClubRole.SUPER_AGENT &&
      newRole !== ClubRole.AGENT
    ) {
      throw new ForbiddenError(
        'a master may only assign SUPER_AGENT or AGENT',
      );
    }
  }

  if (target.role === newRole) {
    return {
      clubId,
      userId: targetUserId,
      previousRole: target.role,
      role: newRole,
      changed: false,
    };
  }

  const updated = await prisma.clubMember.update({
    where: { id: target.id },
    data: { role: newRole, creditUnlimited: creditUnlimitedForRole(newRole) },
    select: { role: true },
  });

  return {
    clubId,
    userId: targetUserId,
    previousRole: target.role,
    role: updated.role,
    changed: true,
  };
}

function parseAssignableRole(value: unknown): ClubRole {
  if (
    typeof value === 'string' &&
    (ASSIGNABLE_CLUB_ROLES as string[]).includes(value)
  ) {
    return value as ClubRole;
  }
  throw new ValidationError(
    `newRole must be one of ${ASSIGNABLE_CLUB_ROLES.join(', ')}`,
  );
}

/* -------------------------------------------------------------------------- */
/*  Roster                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Full member roster for a club, ordered by seniority
 * (`OWNER` → `MASTER` → `SUPER_AGENT` → `AGENT` → `PLAYER`) then oldest first.
 * **Any agent-tier member (`AGENT`+) or a global ADMIN.**
 */
export async function listClubMembers(
  actor: ClubActor,
  clubId: string,
): Promise<ClubMemberView[]> {
  await assertClubStaffOrAdmin(actor, clubId);

  const rows = await prisma.clubMember.findMany({
    where: { clubId },
    orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }],
    select: {
      id: true,
      userId: true,
      role: true,
      chipsCents: true,
      creditCents: true,
      creditUnlimited: true,
      revenueShare: true,
      joinedAt: true,
      referredByAgentId: true,
      referrerId: true,
      user: { select: { id: true, nickname: true, avatarUri: true } },
    },
  });

  return rows.map((r) => ({
    membershipId: r.id,
    userId: r.userId,
    role: r.role,
    chipsCents: centsFromDb(r.chipsCents),
    chips: centsToChipAmount(centsFromDb(r.chipsCents)),
    revenueShare: r.revenueShare,
    joinedAt: r.joinedAt.toISOString(),
    referredByAgentId: r.referredByAgentId,
    referrerId: r.referrerId,
    user: r.user,
    ...presentCredit(r.role, r.creditUnlimited, centsFromDb(r.creditCents)),
  }));
}

/* -------------------------------------------------------------------------- */
/*  Revenue share                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Set a member's automatic revenue-share cut (0–100 %). **Club `OWNER` or
 * global `ADMIN` only.** Used by the agent-settlement engine.
 *
 * @throws {ValidationError} `revenueShare` missing / out of range.
 * @throws {NotFoundError}   no club, or the target is not a member.
 * @throws {ForbiddenError}  caller is not the owner / a platform admin.
 */
export async function setMemberRevenueShare(
  actor: ClubActor,
  clubId: string,
  targetUserId: string,
  rawShare: unknown,
): Promise<SetRevenueShareResult> {
  if (!targetUserId) throw new ValidationError('a target userId is required');
  const revenueShare = parseRevenueShare(rawShare);

  await assertClubOwnerOrAdmin(actor, clubId);

  const target = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId: targetUserId } },
    select: { id: true, revenueShare: true },
  });
  if (!target) {
    throw new NotFoundError('club membership', `${targetUserId} @ ${clubId}`);
  }

  const updated = await prisma.clubMember.update({
    where: { id: target.id },
    data: { revenueShare },
    select: { revenueShare: true },
  });

  return {
    clubId,
    userId: targetUserId,
    previousRevenueShare: target.revenueShare,
    revenueShare: updated.revenueShare,
  };
}

function parseRevenueShare(value: unknown): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    throw new ValidationError(
      'revenueShare must be a whole number between 0 and 100',
    );
  }
  return n;
}

/* -------------------------------------------------------------------------- */

function toRequestView(row: MembershipRequest): MembershipRequestView {
  return {
    id: row.id,
    clubId: row.clubId,
    userId: row.userId,
    status: row.status,
    message: row.message,
    referrerUserId: row.referrerUserId,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    resolvedByUserId: row.resolvedByUserId,
  };
}

function parseMessage(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ValidationError('message must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 280) {
    throw new ValidationError('message cannot exceed 280 characters');
  }
  return trimmed;
}

/* -------------------------------------------------------------------------- */
/*  Leave                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A seat the leaving user holds at one of the club's live tables. The engine
 * lives in memory (`TableController`), so the caller collects these and passes
 * them in; this service decides whether they block the leave.
 */
export interface LeaveSeatInfo {
  tableId: string;
  /** Chips behind at the table, in cents. */
  stackCents: number;
  /** Still contesting the current hand (ACTIVE or ALL_IN). */
  inHand: boolean;
}

export interface LeaveClubResult {
  clubId: string;
  userId: string;
  /** False when the caller already wasn't a member (idempotent no-op). */
  left: boolean;
}

/**
 * The caller leaves their own membership in `clubId`. Any role except OWNER.
 *
 * Soft by design — it only removes what belongs to this one membership:
 *  - the `ClubMember` row (its `DepositRequest`s cascade with it);
 *  - the caller's PENDING `MembershipRequest` for the club, if any;
 *  - its downline (`referrerId` children) is re-parented to the leaver's own
 *    referrer, so the agent chain above keeps earning instead of the FK
 *    orphaning those players.
 * The club row, other members, both ledgers, settlements and the caller's
 * `SecurityProfile` (a ban must survive leave + rejoin) are left untouched.
 * Removing zero-stack seats from the live tables is the caller's job
 * (`TableController.removeUserFromClubTables`), after this succeeds.
 *
 * Never moves chips: a balance or a table stack would be silently destroyed by
 * deleting the row, and only `CounterService` may burn chips. So both must be
 * zero first — the member cashes out with their agent / stands up.
 *
 * Idempotent: not a member (or no such club) → `{ left: false }`, no error.
 *
 * @throws {ConflictError} caller is the club OWNER; still has a chip balance;
 *                         or holds chips / is mid-hand at one of its tables.
 */
export async function leaveClub(
  userId: string,
  clubId: string,
  seats: readonly LeaveSeatInfo[],
): Promise<LeaveClubResult> {
  if (typeof clubId !== 'string' || clubId.trim() === '') {
    throw new ValidationError('clubId is required');
  }

  const [member, club] = await Promise.all([
    prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId } },
      select: { id: true, role: true, chipsCents: true, referrerId: true },
    }),
    prisma.club.findUnique({ where: { id: clubId }, select: { ownerId: true } }),
  ]);
  if (!member || !club) {
    // Clear a stray open application too, so "leave" always means "gone".
    await prisma.membershipRequest.deleteMany({
      where: { clubId, userId, status: MembershipRequestStatus.PENDING },
    });
    return { clubId, userId, left: false };
  }

  if (member.role === ClubRole.OWNER || club.ownerId === userId) {
    throw new ConflictError(
      'the club owner cannot leave their own club — transfer ownership first, ' +
        'or use the (upcoming) approved club-deletion flow',
    );
  }

  const blocking = seats.find((s) => s.stackCents > 0 || s.inHand);
  if (blocking) {
    throw new ConflictError(
      `stand up from table ${blocking.tableId} before leaving the club` +
        (blocking.inHand ? ' (wait for the current hand to finish)' : ''),
    );
  }
  if (member.chipsCents > 0n) {
    throw new ConflictError(
      `you still hold ${formatCents(centsFromDb(member.chipsCents))} chips in this club — cash them out with ` +
        'your agent before leaving',
    );
  }

  await prisma.$transaction(async (tx) => {
    // Re-parent the downline one level up first — deleting the row would
    // otherwise null their `referrerId` (FK SetNull) before we could.
    await tx.clubMember.updateMany({
      where: { referrerId: member.id },
      data: { referrerId: member.referrerId },
    });
    // Guarded on chips: 0 so a credit that landed after the check above
    // (e.g. an agent transfer) is never destroyed with the row; throwing
    // rolls the re-parent back too.
    const { count } = await tx.clubMember.deleteMany({
      where: { id: member.id, chipsCents: 0 },
    });
    if (count === 0) {
      const still = await tx.clubMember.findUnique({
        where: { id: member.id },
        select: { id: true },
      });
      if (still) {
        throw new ConflictError(
          'your chip balance changed — cash out with your agent before leaving',
        );
      }
      // Otherwise a concurrent leave already removed it — still a success.
    }
    await tx.membershipRequest.deleteMany({
      where: { clubId, userId, status: MembershipRequestStatus.PENDING },
    });
  });

  return { clubId, userId, left: true };
}
