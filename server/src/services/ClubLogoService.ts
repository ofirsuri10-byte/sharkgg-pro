import { config } from '../lib/config';
import { prisma } from '../lib/prisma';
import { type ClubActor, assertClubOwnerOrAdmin } from './clubAuth';
import { NotFoundError, ValidationError } from './errors';

/**
 * ClubLogoService — store a club logo in Postgres and persist its public URL.
 *
 * Render's disk is wiped on every deploy, so the image bytes live in the
 * `club_logo_images` table and are served back by the public route
 * `GET /api/clubs/:clubId/logo` (see `routes/clubLogo.ts`). `Club.logoUri`
 * points at that route with a `?v=` version so browsers refetch after a change.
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
  provider: 'database';
}

export interface ClubLogoImage {
  contentType: string;
  data: Buffer;
  updatedAt: Date;
}

/** Image types we accept, keyed to the magic bytes the file must start with. */
const SIGNATURES: { type: string; test: (b: Buffer) => boolean }[] = [
  { type: 'image/png', test: (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a },
  { type: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/gif', test: (b) => b.length > 6 && (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a') },
  { type: 'image/webp', test: (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

/** The image type the bytes really are, or null if they are not an accepted image. */
export function sniffImageType(buffer: Buffer): string | null {
  return SIGNATURES.find((s) => s.test(buffer))?.type ?? null;
}

export async function setClubLogo(
  actor: ClubActor,
  clubId: string,
  file: UploadedFile | undefined,
  /** Base URL for the public logo URL (the request's own origin when PUBLIC_BASE_URL is unset). */
  publicBaseUrlOverride?: string,
): Promise<SetClubLogoResult> {
  if (!file || !file.buffer || file.size <= 0 || file.buffer.length === 0) {
    throw new ValidationError('a logo image file is required (field "logo")');
  }
  if (file.buffer.length > config.storage.maxUploadBytes) {
    const mib = (config.storage.maxUploadBytes / (1024 * 1024)).toFixed(1);
    throw new ValidationError(`image is too large — the limit is ${mib} MiB`);
  }
  // Trust the bytes, not the client's declared type.
  const contentType = sniffImageType(file.buffer);
  if (!contentType) {
    throw new ValidationError('unsupported image type — use PNG, JPEG, WebP or GIF');
  }

  // Authorization: club OWNER or platform ADMIN (also asserts the club exists).
  await assertClubOwnerOrAdmin(actor, clubId);

  const data = new Uint8Array(file.buffer);
  const base = (publicBaseUrlOverride ?? config.publicBaseUrl).replace(/\/+$/, '');
  const club = await prisma.$transaction(async (tx) => {
    const img = await tx.clubLogoImage.upsert({
      where: { clubId },
      create: { clubId, contentType, data },
      update: { contentType, data },
      select: { updatedAt: true },
    });
    return tx.club.update({
      where: { id: clubId },
      data: { logoUri: `${base}/api/clubs/${encodeURIComponent(clubId)}/logo?v=${img.updatedAt.getTime()}` },
      select: { id: true, logoUri: true },
    });
  });

  return { clubId: club.id, logoUri: club.logoUri!, provider: 'database' };
}

/** The stored logo image of a club. Public: logos are shown to anyone who sees the club. */
export async function getClubLogoImage(clubId: string): Promise<ClubLogoImage> {
  const img = await prisma.clubLogoImage.findUnique({
    where: { clubId },
    select: { contentType: true, data: true, updatedAt: true },
  });
  if (!img) throw new NotFoundError('club logo', clubId);
  return { contentType: img.contentType, data: Buffer.from(img.data), updatedAt: img.updatedAt };
}
