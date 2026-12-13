import { Router, type Response } from 'express';

import { devToolsAllowed } from '../lib/config';
import { requireAuth } from '../lib/authMiddleware';
import { mockSeatUser } from '../controllers/TableController';
import { ForbiddenError, httpStatusFor } from '../services/errors';
import { assertCanInjectMockUser } from '../services/TableService';

/**
 * Internal test tooling — never client-facing, never for real-money tables.
 * Mounted at `/api` in `index.ts`.
 *
 *   POST /api/tables/:tableId/mock-user -> MockSeatResult
 *        Seats a synthetic test player (no real account, no real chips) at
 *        the first open seat and broadcasts the change exactly like a real
 *        join. Allowed for the table's club OWNER or a global `ADMIN`, and
 *        hard-disabled on any production deployment (`devToolsAllowed()`, re-read
 *        per request: off when `NODE_ENV=production` or `RENDER` is set) — this must never
 *        be reachable against a live production table, since it would inject
 *        a fabricated seated player (with a fake chip stack) into the state
 *        real, possibly real-money, players see.
 */
export const devToolsRouter = Router();

devToolsRouter.use(requireAuth);

devToolsRouter.post('/tables/:tableId/mock-user', async (req, res) => {
  try {
    // Environment gate first, regardless of role, so this can never be
    // exercised against a live production table.
    if (!devToolsAllowed()) {
      throw new ForbiddenError(
        'mock-user injection is disabled in production',
      );
    }
    const tableId = req.params.tableId ?? '';
    await assertCanInjectMockUser(
      { userId: req.auth!.sub, globalRole: req.auth!.role },
      tableId,
    );

    const result = await mockSeatUser(tableId);
    res.status(201).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) {
    console.error('[devTools] unexpected error', err);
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
