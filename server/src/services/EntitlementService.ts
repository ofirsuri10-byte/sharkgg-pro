import { EntitlementFeature } from '@prisma/client';

import { config } from '../lib/config';
import { prisma } from '../lib/prisma';
import { EntitlementRequiredError } from './errors';

/**
 * Per-user paid features (store subscriptions) — Sprint 21.
 *
 * The single server-side check every paid feature goes through. Not tied to
 * club levels / club billing: a feature belongs to the *user*, in every club.
 *
 * Today there is no store receipt verification — a user is entitled iff:
 *   - `config.entitlementBypass` is on (local dev only; never in production), or
 *   - they hold a `UserEntitlement` row for the feature whose `expiresAt` is
 *     null or in the future (granted by hand until IAP verification exists).
 */

/** True if `userId` currently holds `feature`. */
export async function hasEntitlement(
  userId: string,
  feature: EntitlementFeature,
): Promise<boolean> {
  if (config.entitlementBypass) return true;
  const row = await prisma.userEntitlement.findUnique({
    where: { userId_feature: { userId, feature } },
    select: { expiresAt: true },
  });
  return row != null && (row.expiresAt == null || row.expiresAt > new Date());
}

/** @throws {EntitlementRequiredError} (HTTP 402) unless `userId` holds `feature`. */
export async function assertEntitlement(
  userId: string,
  feature: EntitlementFeature,
): Promise<void> {
  if (!(await hasEntitlement(userId, feature))) {
    throw new EntitlementRequiredError(feature);
  }
}

/** Every feature → whether `userId` holds it, for client paywall/lock UI. */
export async function getEntitlements(
  userId: string,
): Promise<Record<EntitlementFeature, boolean>> {
  const features = Object.values(EntitlementFeature);
  const out = {} as Record<EntitlementFeature, boolean>;
  for (const feature of features) {
    out[feature] = await hasEntitlement(userId, feature);
  }
  return out;
}
