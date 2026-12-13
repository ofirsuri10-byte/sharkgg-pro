import { Router, type Response } from 'express';

import { login, register } from '../services/AuthService';
import { httpStatusFor } from '../services/errors';
import { clientIp, createRateLimiter } from './rateLimit';

/**
 * Auth routes. Mounted at `/api/auth`.
 *
 *   POST /api/auth/register  { email, phoneNumber, nickname, password }
 *   POST /api/auth/login     { email, password }
 *   -> { token, expiresIn, user }
 *
 * Creating a club (`POST /api/clubs`) makes the caller that club's owner.
 * The owner then assigns Master, Super Agent, or Agent on the member roster.
 */
export const authRouter = Router();

/*
 * Brute-force / signup-spam protection (in-memory, per process):
 *   login     10 attempts / 15 min per (IP + email)  — password guessing on one account
 *             50 attempts / 15 min per IP            — spraying many accounts
 *   register  10 accounts / hour per IP
 * Over the limit ⇒ 429 `{ code: 'RATE_LIMITED', retryAfterSeconds }` + `Retry-After`.
 */
export const AUTH_RATE_LIMITS = {
  loginPerAccount: { windowMs: 15 * 60_000, max: 10 },
  loginPerIp: { windowMs: 15 * 60_000, max: 50 },
  registerPerIp: { windowMs: 60 * 60_000, max: 10 },
} as const;

const TOO_MANY_LOGINS = 'too many login attempts — wait a few minutes and try again';
const loginPerIp = createRateLimiter({
  ...AUTH_RATE_LIMITS.loginPerIp,
  keyOf: (req) => clientIp(req),
  message: TOO_MANY_LOGINS,
});
const loginPerAccount = createRateLimiter({
  ...AUTH_RATE_LIMITS.loginPerAccount,
  keyOf: (req) => {
    const email: unknown = req.body?.email;
    return typeof email === 'string' && email.trim() !== ''
      ? `${clientIp(req)}|${email.trim().toLowerCase().slice(0, 320)}`
      : null;
  },
  message: TOO_MANY_LOGINS,
});
const registerPerIp = createRateLimiter({
  ...AUTH_RATE_LIMITS.registerPerIp,
  keyOf: (req) => clientIp(req),
  message: 'too many sign-ups from this network — try again later',
});

/** Test hook: forget every auth rate-limit counter. */
export function _resetAuthRateLimits(): void {
  loginPerIp.reset();
  loginPerAccount.reset();
  registerPerIp.reset();
}

authRouter.post('/register', registerPerIp.middleware, async (req, res) => {
  const { email, phoneNumber, nickname, password } = req.body ?? {};
  if (
    typeof email !== 'string' ||
    typeof phoneNumber !== 'string' ||
    typeof nickname !== 'string' ||
    typeof password !== 'string'
  ) {
    res.status(400).json({
      error: 'ValidationError',
      message: 'email, phoneNumber, nickname and password are required strings',
    });
    return;
  }

  try {
    res.status(201).json(await register({ email, phoneNumber, nickname, password }));
  } catch (err) {
    respondError(res, err);
  }
});

authRouter.post('/login', loginPerIp.middleware, loginPerAccount.middleware, async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    res.status(400).json({
      error: 'ValidationError',
      message: 'email and password are required strings',
    });
    return;
  }

  try {
    res.json(await login(email, password));
  } catch (err) {
    respondError(res, err);
  }
});

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) {
    console.error('[auth] unexpected error', err);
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
