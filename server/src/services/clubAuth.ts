import { ClubRole, UserRole } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';

/**
 * Shared per-club authorization. Table/club administration is gated on the
 * caller's **per-club** `ClubRole`, with a global `UserRole.ADMIN` treated as a
 * platform superuser where noted.
 */

export interface ClubActor {
  /** The authenticated user id (JWT `sub`). */
  userId: string;
  /** The caller's global account role (JWT `role`), if known. */
  globalRole?: UserRole;
}

/**
 * Seniority within a club, high → low. The agent network hierarchy is
 * OWNER > MASTER > SUPER_AGENT > AGENT > PLAYER. Anything at or above `AGENT`
 * counts as "club staff".
 */
export const CLUB_ROLE_RANK: Record<ClubRole, number> = {
  [ClubRole.OWNER]: 4,
  [ClubRole.MASTER]: 3,
  [ClubRole.SUPER_AGENT]: 2,
  [ClubRole.AGENT]: 1,
  [ClubRole.PLAYER]: 0,
};

/** True if `role` is non-null and ranks at or above `min`. */
export function clubRoleAtLeast(
  role: ClubRole | null | undefined,
  min: ClubRole,
): boolean {
  return role != null && CLUB_ROLE_RANK[role] >= CLUB_ROLE_RANK[min];
}

/** The caller's role in `clubId`, or null if they are not a member. */
export async function getClubRole(
  userId: string,
  clubId: string,
): Promise<ClubRole | null> {
  const membership = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId } },
    select: { role: true },
  });
  return membership?.role ?? null;
}

/** Throw NotFoundError unless `clubId` exists and is not soft-deleted. */
export async function assertClubExists(clubId: string): Promise<void> {
  if (typeof clubId !== 'string' || clubId.trim() === '') {
    throw new ValidationError('clubId is required');
  }
  // A soft-deleted club (`Club.deletedAt`) is gone as far as every caller is
  // concerned — 404, same as one that never existed.
  const club = await prisma.club.findUnique({
    where: { id: clubId, deletedAt: null },
    select: { id: true },
  });
  if (!club) throw new NotFoundError('club', clubId);
}

/**
 * Require the caller to be the club `OWNER`, or a global `ADMIN`.
 * Verifies the club exists first (404 vs 403).
 */
export async function assertClubOwnerOrAdmin(
  actor: ClubActor,
  clubId: string,
): Promise<{ clubRole: ClubRole | null }> {
  await assertClubExists(clubId);
  const clubRole = await getClubRole(actor.userId, clubId);
  if (clubRole === ClubRole.OWNER || actor.globalRole === UserRole.ADMIN) {
    return { clubRole };
  }
  throw new ForbiddenError('only the club owner or a platform admin may do this');
}

/**
 * Require the caller to be an agent-tier member of the club — `AGENT`,
 * `SUPER_AGENT`, `MASTER`, or `OWNER`. A global admin who is not a club member
 * is **not** sufficient here.
 */
export async function assertClubOwnerOrAgent(
  actor: ClubActor,
  clubId: string,
): Promise<{ clubRole: ClubRole | null }> {
  await assertClubExists(clubId);
  const clubRole = await getClubRole(actor.userId, clubId);
  if (clubRoleAtLeast(clubRole, ClubRole.AGENT)) {
    return { clubRole };
  }
  throw new ForbiddenError('only a club owner or agent may do this');
}

/**
 * Require the caller to be club **staff** — any role at or above `AGENT`
 * (`AGENT` / `SUPER_AGENT` / `MASTER` / `OWNER`) — or a global `ADMIN`. Used for
 * read-only staff views such as the member roster.
 */
export async function assertClubStaffOrAdmin(
  actor: ClubActor,
  clubId: string,
): Promise<{ clubRole: ClubRole | null }> {
  await assertClubExists(clubId);
  const clubRole = await getClubRole(actor.userId, clubId);
  if (
    clubRoleAtLeast(clubRole, ClubRole.AGENT) ||
    actor.globalRole === UserRole.ADMIN
  ) {
    return { clubRole };
  }
  throw new ForbiddenError(
    'only a club owner, agent, or platform admin may do this',
  );
}
