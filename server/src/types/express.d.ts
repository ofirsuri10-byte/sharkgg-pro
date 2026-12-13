import type { AuthTokenPayload } from '../services/AuthService';

/**
 * `requireAuth` attaches the verified JWT payload here for downstream handlers.
 */
declare global {
  namespace Express {
    interface Request {
      auth?: AuthTokenPayload;
    }
  }
}

export {};
