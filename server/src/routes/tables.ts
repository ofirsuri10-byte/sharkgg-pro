import { Router, type Response } from 'express';

import { requireAuth } from '../lib/authMiddleware';
import { rebuyViaRest } from '../controllers/TableController';
import { errorBodyExtrasFor, httpStatusFor } from '../services/errors';

/**
 * Live-table player actions over REST (Sprint 24). Mounted at `/api`.
 *
 *   POST /api/tables/:tableId/rebuy  { amountCents }
 *        -> { ok: true, stackCents, balanceCents }   applied now (between hands / sitting out)
 *        -> { ok: true, queued: true }               dealt into a running hand: applied when it ends
 *        errors (body { error, message, code }): 400 BAD_AMOUNT, 409 ABOVE_TABLE_MAX,
 *        402 INSUFFICIENT_FUNDS, 409 NOT_SEATED, 403 NOT_CLUB_MEMBER, 409 TABLE_CLOSED.
 *
 * Same rules as the `table:rebuy` socket event. The stack never exceeds the
 * table max buy-in; debit + `REBUY` ledger row + stack credit are atomic.
 */
export const tablesRouter = Router();

tablesRouter.use(requireAuth);

tablesRouter.post('/tables/:tableId/rebuy', async (req, res) => {
  try {
    const result = await rebuyViaRest(req.params.tableId ?? '', req.auth!.sub, req.body?.amountCents);
    res.json('queued' in result ? { ok: true, queued: true } : { ok: true, ...result });
  } catch (err) {
    respondError(res, err);
  }
});

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) console.error('[tables] unexpected error', err);
  res.status(status).json({
    error: err instanceof Error ? err.name : 'Error',
    message:
      status === 500 ? 'internal server error' : err instanceof Error ? err.message : 'request failed',
    ...errorBodyExtrasFor(err),
  });
}
