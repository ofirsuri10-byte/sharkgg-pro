import { Router, type Response } from 'express';

import { requireAuth } from '../lib/authMiddleware';
import { cashierTransfer } from '../services/CashierService';
import { httpStatusFor } from '../services/errors';

/**
 * Cashier routes (Sprint 16). Mounted at `/api/clubs` in `index.ts`, so the
 * path below becomes `/api/clubs/:clubId/cashier/transfer`. All require a
 * bearer token.
 *
 *   POST /api/clubs/:clubId/cashier/transfer
 *        { targetUserId, amount | amountCents, direction: 'SEND' | 'CLAIM' }
 *        (`amount` in chips with ≤ 2 decimals, or `amountCents` integer)
 *        -> CashierTransferResult   (at least AGENT; target must be in the
 *           caller's downline)
 *        A real, zero-sum transfer between the agent's own balance and a
 *        downline player's — never mints. `SEND` = agent pays the player;
 *        `CLAIM` = the player pays the agent back.
 */
export const cashierRouter = Router();

cashierRouter.use(requireAuth);

cashierRouter.post('/:clubId/cashier/transfer', async (req, res) => {
  const body = (req.body ?? {}) as {
    targetUserId?: unknown;
    amount?: unknown;
    amountCents?: unknown;
    direction?: unknown;
  };
  try {
    const result = await cashierTransfer(
      { userId: req.auth!.sub, globalRole: req.auth!.role },
      req.params.clubId ?? '',
      {
        targetUserId: body.targetUserId as string,
        amount: body.amount,
        amountCents: body.amountCents,
        direction: body.direction as 'SEND' | 'CLAIM',
      },
    );
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) {
    console.error('[cashier] unexpected error', err);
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
