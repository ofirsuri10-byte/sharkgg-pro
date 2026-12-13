import type { StorageDriver } from '../lib/config';
import { prisma } from '../lib/prisma';
import { type ClubActor, assertClubOwnerOrAdmin } from './clubAuth';
import { ValidationError } from './errors';
import { storageProvider } from './storage';

/**
 * ClubLogoService — upload a club logo to cloud storage and persist its URL.
 *
 * The heavy lifting (S3 / Cloudinary / local stub) lives behind
 * `storageProvider`; this service only enforces authorization, hands the
 * validated buffer to the provider, and writes the returned URL to
 * `Club.logoUri`.
 */

export interface UploadedFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

export interface SetClubLogoResult {
  clubId: string;
  logoUri: string;
  provider: StorageDriver;
}

export async function setClubLogo(
  actor: ClubActor,
  clubId: string,
  file: UploadedFile | undefined,
  /**
   * `local` driver only: base URL to build the public logo URL from (the
   * request's own origin). Used when `PUBLIC_BASE_URL` isn't configured, so the
   * URL is reachable from wherever the client connected — not `localhost`.
   */
  publicBaseUrlOverride?: string,
): Promise<SetClubLogoResult> {
  if (!file || !file.buffer || file.size <= 0) {
    throw new ValidationError('a logo image file is required (field "logo")');
  }

  // Authorization: club OWNER or platform ADMIN (also asserts the club exists).
  await assertClubOwnerOrAdmin(actor, clubId);

  const uploaded = await storageProvider.upload({
    buffer: file.buffer,
    contentType: file.mimetype,
    keyPrefix: `club-logos/${clubId}`,
    filename: file.originalname || 'logo',
    publicBaseUrlOverride,
  });

  const club = await prisma.club.update({
    where: { id: clubId },
    data: { logoUri: uploaded.url },
    select: { id: true, logoUri: true },
  });

  // NOTE: the previous object is left in storage. Add a `Club.logoKey` column
  // and call `storageProvider.delete(oldKey)` here when logo history matters.

  return {
    clubId: club.id,
    logoUri: club.logoUri!,
    provider: uploaded.provider,
  };
}
