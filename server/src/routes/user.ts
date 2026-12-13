import { Router, type Request, type Response } from 'express';

import { config } from '../lib/config';
import { requireAuth } from '../lib/authMiddleware';
import { acceptSingleImage } from '../lib/upload';
import { getUserInPlayCents } from '../controllers/TableController';
import {
  getMyProfile,
  getWalletSummary,
  setMyAvatar,
  setMyAvatarDefault,
} from '../services/UserProfileService';
import { getEntitlements } from '../services/EntitlementService';
import { httpStatusFor } from '../services/errors';

/**
 * User identity routes. Mounted at `/api/users`. All require a bearer token.
 *
 *   GET  /api/users/me          -> PublicUser (always the freshly-saved row,
 *                                  so a client can sync its avatar on startup)
 *   POST /api/users/me/avatar   (multipart: avatar=<image>) -> SetAvatarResult
 *   PUT  /api/users/me  { avatarDefaultId } -> SetAvatarDefaultResult
 *   GET  /api/users/me/entitlements -> { PLAYER_STATS: boolean, ... }  (paid
 *                                  features held now — drives lock/paywall UI)
 *   GET  /api/users/me/wallet-summary -> { balanceCents, inPlayCents, balance,
 *                                  inPlay } (Σ club wallets + Σ live stacks)
 */
export const userRouter = Router();

userRouter.use(requireAuth);

userRouter.get('/me', async (req, res) => {
  try {
    res.json(await getMyProfile(req.auth!.sub));
  } catch (err) {
    respondError(res, err);
  }
});

userRouter.get('/me/entitlements', async (req, res) => {
  try {
    res.json(await getEntitlements(req.auth!.sub));
  } catch (err) {
    respondError(res, err);
  }
});

userRouter.get('/me/wallet-summary', async (req, res) => {
  try {
    const userId = req.auth!.sub;
    // In-play is best-effort live state: a fault reading it must not take the
    // whole wallet header down, so it degrades to 0.
    let inPlayCents = 0;
    try {
      inPlayCents = getUserInPlayCents(userId);
    } catch (err) {
      console.error('[users] in-play lookup failed', err);
    }
    res.json(await getWalletSummary(userId, inPlayCents));
  } catch (err) {
    respondError(res, err);
  }
});

userRouter.post('/me/avatar', async (req, res) => {
  try {
    await acceptSingleImage('avatar', req, res);
    const result = await setMyAvatar(
      req.auth!.sub,
      req.file,
      // When PUBLIC_BASE_URL isn't set, build the avatar URL from the address
      // the client actually connected to (LAN IP, tunnel, …) — never `localhost`.
      config.publicBaseUrlExplicit ?? requestOrigin(req) ?? undefined,
    );
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

userRouter.put('/me', async (req, res) => {
  try {
    const { avatarDefaultId } = (req.body ?? {}) as { avatarDefaultId?: unknown };
    res.json(await setMyAvatarDefault(req.auth!.sub, avatarDefaultId));
  } catch (err) {
    respondError(res, err);
  }
});

/**
 * `scheme://host` the client used to reach this server, honouring a reverse
 * proxy's `X-Forwarded-*` headers. Returns null if there's no usable Host.
 */
function requestOrigin(req: Request): string | null {
  const fwdHost = firstHeaderValue(req.headers['x-forwarded-host']);
  const host = fwdHost ?? req.headers.host;
  if (!host) return null;
  const fwdProto = firstHeaderValue(req.headers['x-forwarded-proto']);
  const scheme = fwdProto ?? req.protocol ?? 'http';
  return `${scheme}://${host}`;
}

function firstHeaderValue(v: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  return raw ? raw.split(',')[0]!.trim() || undefined : undefined;
}

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) {
    console.error('[users] unexpected error', err);
  }
  res.status(status).json({
    error: err instanceof Error ? err.name : 'Error',
    message:
      status === 500
        ? 'internal server error'
        : err instanceof Error
          ? err.message
          : 'request failed',
  });
}
