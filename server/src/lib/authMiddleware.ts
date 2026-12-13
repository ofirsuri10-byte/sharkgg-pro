import type { NextFunction, Request, Response } from 'express';

import { verifyToken } from '../services/AuthService';

/** Pull a bearer token from the `Authorization` header, or null. */
export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !value) return null;
  return value.trim() || null;
}

/**
 * Express middleware: require a valid `Authorization: Bearer <jwt>` header.
 * On success `req.auth` holds the token payload; otherwise responds 401.
 */
export function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const token = bearerToken(req.headers.authorization);
  if (!token) {
    res.status(401).json({
      error: 'UnauthorizedError',
      message: 'missing bearer token',
    });
    return;
  }

  try {
    req.auth = verifyToken(token);
    next();
  } catch {
    res.status(401).json({
      error: 'UnauthorizedError',
      message: 'invalid or expired token',
    });
  }
}
