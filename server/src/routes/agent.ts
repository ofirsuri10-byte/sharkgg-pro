import { Router, type Response } from 'express';

import { requireAuth } from '../lib/authMiddleware';
import {
  getAgentWeeklyReport,
  serializeAgentWeeklyReport,
} from '../services/AgentService';
import {
  computeAgentSettlement,
  getAgentAnalytics,
  recordAgentSettlement,
} from '../services/AgentSettlementService';
import { httpStatusFor } from '../services/errors';

/**
 * Agent-facing HTTP routes. Mounted under `/api` in `index.ts`, so the paths
 * below become `/api/clubs/...`. All require a bearer token.
 *
 *   GET  /api/clubs/:clubId/agents/:userId/settlement[?startDate&endDate]
 *        -> AgentSettlementComputation   (agent self, or OWNER/ADMIN)
 *        Automated revenue-share: Σ downline `Ledger.rakeGenerated` × the
 *        agent's `revenueShare`. Dates optional (both or neither) → all-time.
 *
 *   POST /api/clubs/:clubId/agents/:userId/settlement[?startDate&endDate]
 *        -> RecordedAgentSettlement      (OWNER/ADMIN)
 *        Same calculation, persisted as an `AgentSettlement` row (a recorded
 *        Monday payout).
 *
 *   GET  /api/clubs/:clubId/agents/:userId/settlement/weekly?startDate=&endDate=
 *        -> AgentWeeklyReportJSON        (legacy Sprint 7 detailed report;
 *           that agent themself or the club OWNER only — anyone else 403)
 *
 *   GET  /api/clubs/:clubId/analytics[?startDate&endDate]
 *        -> AgentAnalytics   (self-service; club staff — AGENT/SUPER_AGENT/
 *                             MASTER/OWNER — or a global ADMIN)
 *        Transparent gross-vs-net breakdown for the *caller's own* numbers:
 *        `grossRakeGenerated` (100% of downline rake), `revenueShare` (their
 *        configured %), `netProfit` (the real `AGENT_COMMISSION` chips already
 *        credited to them — not a recomputed estimate). A plain PLAYER is
 *        rejected (403), even for their own membership.
 */
export const agentRouter = Router();

agentRouter.use(requireAuth);

/* ------------------- Sprint 15 agent analytics (strict) ------------------ */

agentRouter.get('/clubs/:clubId/analytics', async (req, res) => {
  try {
    const { clubId } = req.params;
    const [start, end] = parseOptionalDates(req.query);
    const result = await getAgentAnalytics(
      { userId: req.auth!.sub, globalRole: req.auth!.role },
      clubId ?? '',
      start,
      end,
    );
    res.json(result);
  } catch (err) {
    respondError(res, err);
  }
});

/* ----------------------- Sprint 12 rev-share ---------------------------- */

agentRouter.get('/clubs/:clubId/agents/:userId/settlement', async (req, res) => {
  try {
    const { clubId, userId } = req.params;
    const [start, end] = parseOptionalDates(req.query);
    const result = await computeAgentSettlement(
      { userId: req.auth!.sub, globalRole: req.auth!.role },
      clubId ?? '',
      userId ?? '',
      start,
      end,
    );
    res.json(result);
  } catch (err) {
    respondError(res, err);
  }
});

agentRouter.post('/clubs/:clubId/agents/:userId/settlement', async (req, res) => {
  try {
    const { clubId, userId } = req.params;
    const [start, end] = parseOptionalDates(req.query);
    const result = await recordAgentSettlement(
      { userId: req.auth!.sub, globalRole: req.auth!.role },
      clubId ?? '',
      userId ?? '',
      start,
      end,
    );
    res.status(201).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

/* --------------------- Legacy detailed weekly report ------------------- */

agentRouter.get(
  '/clubs/:clubId/agents/:userId/settlement/weekly',
  async (req, res) => {
    try {
      const { clubId, userId } = req.params;
      if (!clubId || !userId) {
        res.status(400).json({
          error: 'ValidationError',
          message: 'clubId and userId are required in the path',
        });
        return;
      }

      const { startDate: startRaw, endDate: endRaw } = req.query;
      if (
        typeof startRaw !== 'string' ||
        typeof endRaw !== 'string' ||
        startRaw.length === 0 ||
        endRaw.length === 0
      ) {
        res.status(400).json({
          error: 'ValidationError',
          message:
            'startDate and endDate query parameters are required (ISO-8601)',
        });
        return;
      }

      const startDate = new Date(startRaw);
      const endDate = new Date(endRaw);
      if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
        res.status(400).json({
          error: 'ValidationError',
          message: 'startDate and endDate must be valid ISO-8601 dates',
        });
        return;
      }

      const report = await getAgentWeeklyReport(
        { userId: req.auth!.sub, globalRole: req.auth!.role },
        userId,
        clubId,
        startDate,
        endDate,
      );
      res.json(serializeAgentWeeklyReport(report));
    } catch (err) {
      respondError(res, err);
    }
  },
);

/* -------------------------------------------------------------------------- */

/** Parse optional `?startDate&endDate` ISO strings. Returns `[Date|null, Date|null]`. */
function parseOptionalDates(
  query: Record<string, unknown>,
): [Date | null, Date | null] {
  const toDate = (v: unknown): Date | null => {
    if (typeof v !== 'string' || v.trim() === '') return null;
    return new Date(v);
  };
  return [toDate(query.startDate), toDate(query.endDate)];
}

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) {
    console.error('[agents] unexpected error', err);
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
