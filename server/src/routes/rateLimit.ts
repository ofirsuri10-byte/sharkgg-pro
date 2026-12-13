import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Tiny in-memory fixed-window rate limiter (single node, no external service).
 * Counts every request per key; over `max` within `windowMs` ⇒ 429 with a
 * `Retry-After` header and a JSON body `{ error, code: 'RATE_LIMITED',
 * message, retryAfterSeconds }`. State is per process — a restart resets it.
 */
export interface RateLimiter {
  middleware: RequestHandler;
  /** Forget every counter (tests). */
  reset: () => void;
}

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  /** Bucket key for a request; return null to skip limiting it. */
  keyOf: (req: Request) => string | null;
  message: string;
}

/** Above this many live buckets, expired ones are swept on the next request. */
const SWEEP_AT = 5_000;

export function createRateLimiter(opts: RateLimitOptions): RateLimiter {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const key = opts.keyOf(req);
    if (key === null) {
      next();
      return;
    }
    const now = Date.now();
    if (buckets.size > SWEEP_AT) {
      for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    }
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + opts.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > opts.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: 'RateLimitError',
        code: 'RATE_LIMITED',
        message: opts.message,
        retryAfterSeconds,
      });
      return;
    }
    next();
  };

  return { middleware, reset: () => buckets.clear() };
}

/** The caller's address (honours `trust proxy`, set in `index.ts` on deployments). */
export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}
