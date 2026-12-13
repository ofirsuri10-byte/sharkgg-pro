import { Router, type Request, type Response } from 'express';

import { requireAuth } from '../lib/authMiddleware';
import { errorBodyExtrasFor, httpStatusFor } from '../services/errors';
import {
  getHandDetail,
  listMyHands,
  listTableHands,
  parseHandPageLimit,
} from '../services/HandHistoryService';
import type { ClubActor } from '../services/clubAuth';

/**
 * Hand history (Sprint 24). Mounted at `/api/hands`. All require a bearer token.
 * Money fields are integer cents (JSON numbers); times are ISO strings.
 *
 *   GET /api/hands/mine?limit=20&cursor=<handId>        -> { hands: HandSummary[], nextCursor: string|null }
 *   GET /api/hands/table/:tableId?limit=20&cursor=<id>  -> same shape. Club staff (AGENT+) / platform ADMIN:
 *        every hand at the table; a member who played there: only the hands they were dealt into;
 *        other members / non-members 403; unknown table 404.
 *   GET /api/hands/:handId                              -> { hand: HandDetail }  (participants, club staff,
 *        ADMIN; other members 403; non-members 404). Others' hole cards only if shown at showdown.
 *
 * Pagination: newest first (endedAt, id); `limit` 1–100 (default 20); pass
 * `nextCursor` back as `cursor`; an unknown cursor is a 400.
 */
export const handsRouter = Router();

handsRouter.use(requireAuth);

function toActor(req: Request): ClubActor {
  return { userId: req.auth!.sub, globalRole: req.auth!.role };
}

function cursorOf(req: Request): string | undefined {
  const c = req.query.cursor;
  return typeof c === 'string' && c !== '' ? c : undefined;
}

handsRouter.get('/mine', async (req, res) => {
  try {
    res.json(await listMyHands(req.auth!.sub, parseHandPageLimit(req.query.limit), cursorOf(req)));
  } catch (err) {
    respondError(res, err);
  }
});

handsRouter.get('/table/:tableId', async (req, res) => {
  try {
    res.json(
      await listTableHands(
        toActor(req),
        req.params.tableId ?? '',
        parseHandPageLimit(req.query.limit),
        cursorOf(req),
      ),
    );
  } catch (err) {
    respondError(res, err);
  }
});

handsRouter.get('/:handId', async (req, res) => {
  try {
    res.json({ hand: await getHandDetail(toActor(req), req.params.handId ?? '') });
  } catch (err) {
    respondError(res, err);
  }
});

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) console.error('[hands] unexpected error', err);
  res.status(status).json({
    error: err instanceof Error ? err.name : 'Error',
    message:
      status === 500 ? 'internal server error' : err instanceof Error ? err.message : 'request failed',
    ...errorBodyExtrasFor(err),
  });
}
