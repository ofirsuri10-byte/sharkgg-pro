import type { StorageDriver } from '../lib/config';
import { prisma } from '../lib/prisma';
import { centsFromDb, centsToChipAmount } from '../poker/money';
import { toPublicUser, type PublicUser } from './AuthService';
import { NotFoundError, ValidationError } from './errors';
import { storageProvider } from './storage';

/**
 * UserProfileService — the authenticated user's own profile: fetch it (`/me`)
 * and set their avatar, either an uploaded image (`avatarUri`) or a
 * client-bundled preset (`avatarDefaultId`). The two are mutually exclusive —
 * setting one always clears the other, so a client never has to reconcile
 * both fields itself.
 *
 * Avatar upload mirrors `ClubLogoService`: the heavy lifting (S3 / Cloudinary /
 * local stub) lives behind `storageProvider`; this service only validates the
 * upload and persists the returned URL to `User.avatarUri`, so it survives
 * restarts and syncs back on the next `/me` fetch.
 */

export interface UploadedAvatarFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

export interface SetAvatarResult {
  userId: string;
  avatarUri: string;
  provider: StorageDriver;
}

export interface SetAvatarDefaultResult {
  userId: string;
  avatarDefaultId: string;
  avatarUri: null;
}

/** The caller's own profile, straight from the database — never stale. */
export async function getMyProfile(userId: string): Promise<PublicUser> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError('user', userId);
  return toPublicUser(user);
}

export interface WalletSummary {
  /** Σ `ClubMember.chipsCents` over the user's (non-deleted) clubs, in cents. */
  balanceCents: number;
  /** Σ live table stacks (+ chips in a pot still being contested), in cents. */
  inPlayCents: number;
  /** Display-only chip amounts (`balanceCents / 100`, `inPlayCents / 100`). */
  balance: number;
  inPlay: number;
}

/**
 * The profile's wallet header: total club-wallet balance plus chips currently
 * at live tables. `inPlayCents` lives in memory (`TableController`), so the
 * route reads it and passes it in — this layer only owns the DB sum.
 */
export async function getWalletSummary(
  userId: string,
  inPlayCents: number,
): Promise<WalletSummary> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true },
  });
  if (!user) throw new NotFoundError('user', userId);
  const agg = await prisma.clubMember.aggregate({
    where: { userId, club: { deletedAt: null } },
    _sum: { chipsCents: true },
  });
  const balanceCents = centsFromDb(agg._sum.chipsCents);
  return {
    balanceCents,
    inPlayCents,
    balance: centsToChipAmount(balanceCents),
    inPlay: centsToChipAmount(inPlayCents),
  };
}

/**
 * Upload a new avatar image and permanently associate it with `userId`.
 * @throws {ValidationError} no file (or an empty one) was provided.
 * @throws {NotFoundError}   the user no longer exists.
 */
export async function setMyAvatar(
  userId: string,
  file: UploadedAvatarFile | undefined,
  /**
   * `local` driver only: base URL to build the public avatar URL from (the
   * request's own origin). Used when `PUBLIC_BASE_URL` isn't configured, so the
   * URL is reachable from wherever the client connected — not `localhost`.
   */
  publicBaseUrlOverride?: string,
): Promise<SetAvatarResult> {
  if (!file || !file.buffer || file.size <= 0) {
    throw new ValidationError('an avatar image file is required (field "avatar")');
  }

  const uploaded = await storageProvider.upload({
    buffer: file.buffer,
    contentType: file.mimetype,
    keyPrefix: `avatars/${userId}`,
    filename: file.originalname || 'avatar',
    publicBaseUrlOverride,
  });

  let user;
  try {
    user = await prisma.user.update({
      where: { id: userId },
      // An uploaded image replaces any preset — never both set at once.
      data: { avatarUri: uploaded.url, avatarDefaultId: null },
      select: { id: true, avatarUri: true },
    });
  } catch {
    // The JWT's subject no longer maps to a row (deleted account, etc.).
    throw new NotFoundError('user', userId);
  }

  // NOTE: the previous object is left in storage — same tradeoff as
  // `ClubLogoService`. Track the storage key on the user row and call
  // `storageProvider.delete(oldKey)` here when avatar history matters.

  return {
    userId: user.id,
    avatarUri: user.avatarUri!,
    provider: uploaded.provider,
  };
}

/**
 * Pick a client-bundled preset avatar, replacing any uploaded image.
 * @throws {ValidationError} `avatarDefaultId` is missing or not a string.
 * @throws {NotFoundError}   the user no longer exists.
 */
export async function setMyAvatarDefault(
  userId: string,
  avatarDefaultId: unknown,
): Promise<SetAvatarDefaultResult> {
  const id = typeof avatarDefaultId === 'string' ? avatarDefaultId.trim() : '';
  if (!id) {
    throw new ValidationError('avatarDefaultId is required');
  }

  let user;
  try {
    user = await prisma.user.update({
      where: { id: userId },
      // A preset replaces any uploaded image — never both set at once.
      data: { avatarDefaultId: id, avatarUri: null },
      select: { id: true, avatarDefaultId: true },
    });
  } catch {
    throw new NotFoundError('user', userId);
  }

  return { userId: user.id, avatarDefaultId: user.avatarDefaultId!, avatarUri: null };
}
