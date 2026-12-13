import crypto from 'node:crypto';

import { prisma } from './prisma';

/**
 * Fill production env that this process is allowed to own, before `config`
 * is imported. `JWT_SECRET` from the host always wins. When it is absent in
 * production, a random key is created once and stored in `app_secrets` so
 * sessions survive a restart. The value is never logged.
 *
 * `STORAGE_DRIVER` defaults to `local` only when unset, so an explicit s3 /
 * cloudinary choice is left alone. `config` still warns when local disk is
 * used on a deployment.
 */
export async function ensureRuntimeEnv(): Promise<void> {
  if (!process.env.STORAGE_DRIVER?.trim()) {
    process.env.STORAGE_DRIVER = 'local';
  }
  if (process.env.JWT_SECRET?.trim()) return;
  if (process.env.NODE_ENV !== 'production') return;

  const existing = await prisma.appSecret.findUnique({ where: { key: 'jwt_secret' } });
  if (existing?.value) {
    process.env.JWT_SECRET = existing.value;
    return;
  }
  const value = crypto.randomBytes(48).toString('base64url');
  try {
    await prisma.appSecret.create({ data: { key: 'jwt_secret', value } });
    process.env.JWT_SECRET = value;
  } catch {
    const again = await prisma.appSecret.findUnique({ where: { key: 'jwt_secret' } });
    if (!again?.value) {
      throw new Error('could not persist jwt signing key');
    }
    process.env.JWT_SECRET = again.value;
  }
}
