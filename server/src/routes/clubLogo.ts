import { Router } from 'express';

import { getClubLogoImage } from '../services/ClubLogoService';
import { NotFoundError } from '../services/errors';

/**
 * Public club-logo image route (no auth: `<img>` tags can't send a token).
 *
 *   GET /api/clubs/:clubId/logo   -> the image bytes (404 if the club has none)
 *
 * Mounted before the authenticated `clubRouter`. `Club.logoUri` carries a
 * `?v=<updatedAt>` version, so a long cache is safe: a new upload = a new URL.
 */
export const clubLogoRouter = Router();

clubLogoRouter.get('/:clubId/logo', async (req, res) => {
  try {
    const img = await getClubLogoImage(req.params.clubId ?? '');
    res.setHeader('Content-Type', img.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Last-Modified', img.updatedAt.toUTCString());
    res.status(200).end(img.data);
  } catch (err) {
    if (err instanceof NotFoundError) {
      res.status(404).json({ error: 'club logo not found' });
      return;
    }
    console.error('[club-logo] unexpected error', err);
    res.status(500).json({ error: 'internal error' });
  }
});
