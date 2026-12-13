import { Router, type Request, type Response } from 'express';

import { clientIpFrom } from '../lib/clientIp';
import { config } from '../lib/config';
import { requireAuth } from '../lib/authMiddleware';
import {
  claimToCredit,
  getCreditDesk,
  grantCredit,
  listClubTransactions,
  sendFromCredit,
} from '../services/CreditService';
import { getClubCCTVDashboard, setMemberBan } from '../services/SharkGuardService';
import { assertClubOwnerOrAdmin } from '../services/clubAuth';
import {
  approveDeposit,
  getBankroll,
  listMyDeposits,
  listPendingDeposits,
  rejectDeposit,
  requestDeposit,
} from '../services/BankrollService';
import {
  createClub,
  getClubTables,
  getMemberClubs,
  getMyMembership,
  searchClubByDisplayId,
  updateClubNotice,
  updateClubSettings,
} from '../services/ClubService';
import {
  changeClubLevel,
  getClubSubscription,
  listClubLevels,
} from '../services/ClubLevelService';
import {
  closeLiveTable,
  findSeatedMockNickname,
  getClubSeatsOf,
  kickFromLiveTable,
  liveTableLobbyInfo,
  removeUserFromClubTables,
  sitDownViaRest,
} from '../controllers/TableController';
import { centsToChipAmount, parseCents } from '../poker/money';
import {
  assertCanKickFromTable,
  createTable,
  deleteTable,
} from '../services/TableService';
import { getPlayerStats } from '../services/PlayerStatsService';
import { adjustMemberChips } from '../services/ChipService';
import { counterTransfer } from '../services/CounterService';
import { setClubLogo } from '../services/ClubLogoService';
import {
  approveMembership,
  changeMemberRole,
  leaveClub,
  listClubMembers,
  listPendingMembershipRequests,
  rejectMembershipRequest,
  requestMembership,
  setMemberRevenueShare,
} from '../services/MembershipService';
import type { ClubActor } from '../services/clubAuth';
import {
  TableActionError,
  ValidationError,
  errorBodyExtrasFor,
  httpStatusFor,
} from '../services/errors';
import { acceptSingleImage } from '../lib/upload';

/**
 * Club / lobby routes. Mounted at `/api/clubs`. All require a bearer token.
 *
 *   GET  /api/clubs/mine                          -> MemberClubSummary[]
 *   GET  /api/clubs/levels                        -> ClubLevelView[]        (reference data, levels 1-7)
 *   GET  /api/clubs/search/:displayId             -> ClubSearchResult
 *   POST /api/clubs                { name }       -> CreateClubResult  (any user; becomes OWNER)
 *   GET  /api/clubs/:clubId/me                    -> MyMembership
 *   GET  /api/clubs/:clubId/subscription           -> ClubSubscriptionView   (OWNER/AGENT/ADMIN)
 *   PUT  /api/clubs/:clubId/level   { level }     -> ChangeClubLevelResult  (OWNER/ADMIN; paid upgrade/renewal ⇒
 *        402 { code: PAYMENT_REQUIRED, message: 'Payments coming soon' } — no payment provider yet; downgrades free;
 *        409 if a downgrade is below the current member count)
 *   PUT  /api/clubs/:clubId/settings { autoAcceptMembers } -> ClubSettingsView (OWNER/ADMIN)
 *   POST /api/clubs/:clubId/leave                 -> LeaveClubResult  (any member but OWNER; idempotent; 409 if OWNER / holding chips / seated with chips)
 *   GET  /api/clubs/:clubId/tables                -> ClubTableSummary[]  (incl. live seatedCount / maxSeats / handRunning)
 *   POST /api/clubs/:clubId/tables/:tableId/sit  { buyInCents, seatIndex? } -> SitDownResult
 *        (any un-banned member; 404 TABLE_NOT_FOUND, 409 TABLE_CLOSED / SEAT_TAKEN / TABLE_FULL /
 *         ALREADY_SEATED, 403 NOT_CLUB_MEMBER / BANNED, 400 INVALID_SEAT / INVALID_BUY_IN /
 *         BELOW_MIN_BUYIN / ABOVE_MAX_BUYIN, 402 INSUFFICIENT_BALANCE — body { error, message, code })
 *   POST /api/clubs/:clubId/tables  { ...config } -> TableView  (OWNER or MASTER; 403 otherwise)
 *   POST /api/clubs/:clubId/tables/:tableId/kick  { userId } -> KickResult  (OWNER/ADMIN; between hands only — 409 mid-hand; 404 if not seated; works for mock-* bots)
 *   GET  /api/clubs/:clubId/players/:userId/stats -> PlayerStatsDto  (any member/ADMIN, 403 otherwise; 402 { code: ENTITLEMENT_REQUIRED, feature: PLAYER_STATS } without the sub; stub: true until hand history exists)
 *   POST   /api/clubs/:clubId/logo   (multipart: logo=<image>)   -> { clubId, logoUri, provider: "database" }  (OWNER/ADMIN; GET is public, see routes/clubLogo.ts)
 *   GET    /api/clubs/:clubId/members                            -> ClubMemberView[]                (OWNER/AGENT/ADMIN)
 *   POST   /api/clubs/:clubId/members/requests  { message?, referrerCode? } -> MembershipRequestView   (any user; status APPROVED if the club auto-accepts)
 *   GET    /api/clubs/:clubId/members/requests                   -> MembershipRequestView[] (pending) (OWNER/ADMIN)
 *   DELETE /api/clubs/:clubId/members/requests/:userId           -> { clubId, userId, deleted }     (OWNER/ADMIN)
 *   POST   /api/clubs/:clubId/members/:userId/approve            -> ApproveMembershipResult           (OWNER/ADMIN)
 *   PUT    /api/clubs/:clubId/members/:userId/role  { newRole }  -> ChangeMemberRoleResult            (OWNER/ADMIN full; MASTER limited)
 *   PUT    /api/clubs/:clubId/members/:userId/revenue-share  { revenueShare } -> SetRevenueShareResult (OWNER/ADMIN)
 *   POST   /api/clubs/:clubId/members/:userId/chips  { amount, type?, memo? } -> AdjustChipsResult    (OWNER/AGENT)
 *   POST   /api/clubs/:clubId/counter/transfer  { userId, amount, memo? } -> CounterTransferResult    (OWNER/ADMIN; infinite)
 *   GET  /api/clubs/:clubId/bankroll              -> BankrollSnapshot { clubId, chipsCents, chips, pendingDeposits }
 *   POST /api/clubs/:clubId/deposits  { amountCents } | { amount } -> 201 DepositRequestView (any member;
 *        400 bad amount, 404 not a member, 409 already has a pending request)
 *   GET  /api/clubs/:clubId/deposits              -> PendingDepositView[] (OWNER: all; AGENT/SUPER_AGENT/MASTER:
 *        own downline only; PLAYER 403)
 *   GET  /api/clubs/:clubId/deposits/mine         -> DepositRequestView[] (the caller's own last 20, all statuses,
 *        newest first; any member; 404 not a member)
 *   POST /api/clubs/:clubId/deposits/:id/approve  -> DepositRequestView (same scope; credits wallet + AGENT_DEPOSIT
 *        ledger row atomically; 404 outside your downline, 403 own request, 409 already resolved)
 *   POST /api/clubs/:clubId/deposits/:id/reject   -> DepositRequestView (same rules; no chips move)
 */
export const clubRouter = Router();

clubRouter.use(requireAuth);

clubRouter.get('/mine', async (req, res) => {
  try {
    res.json(await getMemberClubs(req.auth!.sub));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/levels', async (_req, res) => {
  try {
    res.json(await listClubLevels());
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/search/:displayId', async (req, res) => {
  const { displayId } = req.params;
  try {
    res.json(await searchClubByDisplayId(req.auth!.sub, displayId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/', async (req, res) => {
  const { name } = req.body ?? {};
  if (typeof name !== 'string' || name.trim().length === 0) {
    res.status(400).json({ error: 'ValidationError', message: 'name is required' });
    return;
  }
  try {
    res.status(201).json(await createClub(req.auth!.sub, name));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/me', async (req, res) => {
  try {
    res.json(await getMyMembership(req.auth!.sub, req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/subscription', async (req, res) => {
  try {
    res.json(await getClubSubscription(toActor(req), req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.put('/:clubId/level', async (req, res) => {
  const { level } = (req.body ?? {}) as { level?: unknown };
  try {
    const result = await changeClubLevel(toActor(req), req.params.clubId ?? '', level);
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.put('/:clubId/notice', async (req, res) => {
  try {
    res.json(await updateClubNotice(toActor(req), req.params.clubId ?? '', req.body?.notice));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/credit', async (req, res) => {
  try {
    res.json(await getCreditDesk(toActor(req), req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/credit/send', async (req, res) => {
  try {
    res.json(
      await sendFromCredit(toActor(req), req.params.clubId ?? '', String(req.body?.userId ?? ''), req.body ?? {}),
    );
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/credit/claim', async (req, res) => {
  try {
    res.json(
      await claimToCredit(toActor(req), req.params.clubId ?? '', String(req.body?.userId ?? ''), req.body ?? {}),
    );
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/credit/grant', async (req, res) => {
  try {
    res.json(
      await grantCredit(toActor(req), req.params.clubId ?? '', String(req.body?.userId ?? ''), req.body ?? {}),
    );
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/transactions', async (req, res) => {
  try {
    res.json(await listClubTransactions(toActor(req), req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/guard', async (req, res) => {
  try {
    await assertClubOwnerOrAdmin(toActor(req), req.params.clubId ?? '');
    res.json(await getClubCCTVDashboard(req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/members/:userId/remove', async (req, res) => {
  const clubId = req.params.clubId ?? '';
  const userId = req.params.userId ?? '';
  try {
    await assertClubOwnerOrAdmin(toActor(req), clubId);
    if (userId === req.auth!.sub) {
      res.status(400).json({ error: 'ValidationError', message: 'you cannot remove yourself' });
      return;
    }
    const result = await leaveClub(userId, clubId, getClubSeatsOf(clubId, userId));
    if (result.left) {
      try {
        await removeUserFromClubTables(clubId, userId);
      } catch (err) {
        console.error(`[club] clearing seats of ${userId} after removal failed`, err);
      }
    }
    res.json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/members/:userId/ban', async (req, res) => {
  try {
    const banned = req.body?.banned !== false;
    res.json(await setMemberBan(toActor(req), req.params.clubId ?? '', req.params.userId ?? '', banned));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.put('/:clubId/settings', async (req, res) => {
  const { autoAcceptMembers } = (req.body ?? {}) as { autoAcceptMembers?: unknown };
  try {
    res.json(
      await updateClubSettings(toActor(req), req.params.clubId ?? '', autoAcceptMembers),
    );
  } catch (err) {
    respondError(res, err);
  }
});

/**
 * Leave the caller's own membership. Permanent club deletion is deliberately
 * NOT exposed — it will be an OWNER-only, multi-approval flow later.
 */
clubRouter.post('/:clubId/leave', async (req, res) => {
  const userId = req.auth!.sub;
  const clubId = req.params.clubId ?? '';
  try {
    const result = await leaveClub(userId, clubId, getClubSeatsOf(clubId, userId));
    if (result.left) {
      try {
        await removeUserFromClubTables(clubId, userId);
      } catch (err) {
        // Membership is already gone (committed); a seat teardown hiccup must
        // not turn a successful leave into an error.
        console.error(`[club] clearing seats of ${userId} after leaving ${clubId} failed`, err);
      }
    }
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/tables', async (req, res) => {
  try {
    res.json(await getClubTables(req.auth!.sub, req.params.clubId ?? '', liveTableLobbyInfo));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/tables', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const table = await createTable(req.auth!.sub, req.params.clubId ?? '', {
      gameType: body.gameType as string,
      smallBlind: body.smallBlind as number,
      bigBlind: body.bigBlind as number,
      maxPlayers: body.maxPlayers as number,
      buyInMin: body.buyInMin as number,
      buyInMax: body.buyInMax as number,
      actionTime: body.actionTime as number,
      // Advanced configuration (Sprint 10) — all optional.
      fee: body.fee as number | undefined,
      feeCap: body.feeCap as number | undefined,
      timeBank: body.timeBank as boolean | undefined,
      isBadBeat: body.isBadBeat as boolean | undefined,
      straddle: body.straddle as boolean | undefined,
      bombPot: body.bombPot as boolean | undefined,
      runItMultiTime: body.runItMultiTime as boolean | undefined,
      insurance: body.insurance as boolean | undefined,
      variant: body.variant,
      pinned: body.pinned,
      minVpip: body.minVpip,
      // Sprint 29: exact money (cents / basis points) + ClubGG form fields.
      smallBlindCents: body.smallBlindCents,
      bigBlindCents: body.bigBlindCents,
      buyInMinCents: body.buyInMinCents,
      buyInMaxCents: body.buyInMaxCents,
      feeBps: body.feeBps,
      feeCapCents: body.feeCapCents,
      anteCents: body.anteCents,
      gameMode: body.gameMode,
      boards: body.boards,
      autoStartPlayers: body.autoStartPlayers,
      title: body.title,
      // Sprint 04: Advanced Options + Table Policies.
      isPrivate: body.isPrivate,
      hiLo: body.hiLo,
      evCashout: body.evCashout,
      recurring: body.recurring,
      noTurnNoShow: body.noTurnNoShow,
      buyInAuth: body.buyInAuth,
      callTimeMinutes: body.callTimeMinutes,
      noRatholeHours: body.noRatholeHours,
      restrictions: body.restrictions,
    });
    res.status(201).json(table);
  } catch (err) {
    respondError(res, err);
  }
});

/**
 * Soft-delete a table (club OWNER or platform ADMIN), then close its live
 * game: seated players are cashed out and the room is told
 * `server:tableClosed` — immediately between hands, or once the current hand
 * is awarded.
 */
clubRouter.delete('/:clubId/tables/:tableId', async (req, res) => {
  try {
    const result = await deleteTable(
      toActor(req),
      req.params.clubId ?? '',
      req.params.tableId ?? '',
    );
    await closeLiveTable(result.id);
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

/**
 * Buy in and take a seat over REST — the same atomic claim as the socket's
 * `client:sitDown`: the exact `buyInCents` is debited and the seat taken
 * together, or nothing happens and the body carries the exact `code`.
 * `seatIndex` omitted ⇒ first free seat.
 */
clubRouter.post('/:clubId/tables/:tableId/sit', async (req, res) => {
  const body = (req.body ?? {}) as { buyInCents?: unknown; seatIndex?: unknown };
  try {
    const seatIndex =
      body.seatIndex === undefined || body.seatIndex === null
        ? null
        : parseCents(body.seatIndex);
    if (body.seatIndex !== undefined && body.seatIndex !== null && seatIndex === null) {
      throw new TableActionError('INVALID_SEAT', 'seatIndex must be a whole number');
    }
    const result = await sitDownViaRest(
      req.params.clubId ?? '',
      req.params.tableId ?? '',
      req.auth!.sub,
      req.auth!.nickname,
      seatIndex,
      parseCents(body.buyInCents),
      // `req.ip` already applies trust proxy; only normalise it ("::ffff:" prefix).
      clientIpFrom(req.ip ?? req.socket.remoteAddress, undefined, null),
    );
    res.status(200).json({
      ...result,
      stack: centsToChipAmount(result.stackCents),
      balance: centsToChipAmount(result.balanceCents),
    });
  } catch (err) {
    respondError(res, err);
  }
});

/**
 * Staff kick: vacate a seated player's (or God Mode bot's) seat between
 * hands and cash them out like a stand-up. OWNER / platform ADMIN only.
 */
clubRouter.post('/:clubId/tables/:tableId/kick', async (req, res) => {
  const clubId = req.params.clubId ?? '';
  const tableId = req.params.tableId ?? '';
  const { userId } = req.body ?? {};
  try {
    if (typeof userId !== 'string' || userId.trim() === '') {
      throw new ValidationError('userId is required');
    }
    await assertCanKickFromTable(toActor(req), clubId, tableId);
    res.status(200).json(await kickFromLiveTable(clubId, tableId, userId));
  } catch (err) {
    respondError(res, err);
  }
});

/* ---------------------------- Player stats ------------------------------ */

/** ClubGG-style opponent stats (stub DTO), gated by the PLAYER_STATS entitlement. */
clubRouter.get('/:clubId/players/:userId/stats', async (req, res) => {
  try {
    res.json(
      await getPlayerStats(
        toActor(req),
        req.params.clubId ?? '',
        req.params.userId ?? '',
        findSeatedMockNickname,
      ),
    );
  } catch (err) {
    respondError(res, err);
  }
});

/* ----------------------------- Club logo -------------------------------- */

clubRouter.post('/:clubId/logo', async (req, res) => {
  const actor = toActor(req);
  try {
    await acceptSingleImage('logo', req, res);
    const result = await setClubLogo(
      actor,
      req.params.clubId ?? '',
      req.file,
      // When PUBLIC_BASE_URL isn't set, build the logo URL from the address the
      // client actually connected to (LAN IP, tunnel, …) — never `localhost`.
      config.publicBaseUrlExplicit ?? requestOrigin(req) ?? undefined,
    );
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

/* ------------------------- Member management ---------------------------- */

clubRouter.get('/:clubId/members', async (req, res) => {
  try {
    res.json(await listClubMembers(toActor(req), req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/members/requests', async (req, res) => {
  const { message, referrerCode } = (req.body ?? {}) as {
    message?: unknown;
    referrerCode?: unknown;
  };
  try {
    const result = await requestMembership(
      req.auth!.sub,
      req.params.clubId ?? '',
      message,
      referrerCode,
    );
    res.status(201).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/members/requests', async (req, res) => {
  try {
    res.json(
      await listPendingMembershipRequests(toActor(req), req.params.clubId ?? ''),
    );
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.delete('/:clubId/members/requests/:userId', async (req, res) => {
  try {
    res.json(
      await rejectMembershipRequest(
        toActor(req),
        req.params.clubId ?? '',
        req.params.userId ?? '',
      ),
    );
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/members/:userId/approve', async (req, res) => {
  try {
    const result = await approveMembership(
      toActor(req),
      req.params.clubId ?? '',
      req.params.userId ?? '',
    );
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.put('/:clubId/members/:userId/role', async (req, res) => {
  const { newRole } = (req.body ?? {}) as { newRole?: unknown };
  try {
    const result = await changeMemberRole(
      toActor(req),
      req.params.clubId ?? '',
      req.params.userId ?? '',
      newRole,
    );
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.put('/:clubId/members/:userId/revenue-share', async (req, res) => {
  const { revenueShare } = (req.body ?? {}) as { revenueShare?: unknown };
  try {
    const result = await setMemberRevenueShare(
      toActor(req),
      req.params.clubId ?? '',
      req.params.userId ?? '',
      revenueShare,
    );
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/members/:userId/chips', async (req, res) => {
  const body = (req.body ?? {}) as {
    amount?: unknown;
    amountCents?: unknown;
    type?: unknown;
    memo?: unknown;
  };
  try {
    const result = await adjustMemberChips(
      toActor(req),
      req.params.clubId ?? '',
      req.params.userId ?? '',
      {
        amount: body.amount,
        amountCents: body.amountCents,
        type: body.type as string | undefined,
        memo: body.memo as string | undefined,
      },
    );
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

/* ------------------------- Counter (cashier) --------------------------- */

clubRouter.post('/:clubId/counter/transfer', async (req, res) => {
  const body = (req.body ?? {}) as {
    userId?: unknown;
    amount?: unknown;
    amountCents?: unknown;
    memo?: unknown;
  };
  try {
    const result = await counterTransfer(toActor(req), req.params.clubId ?? '', {
      userId: body.userId as string,
      amount: body.amount,
      amountCents: body.amountCents,
      memo: body.memo as string | undefined,
    });
    res.status(200).json(result);
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/bankroll', async (req, res) => {
  try {
    res.json(await getBankroll(req.auth!.sub, req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/deposits', async (req, res) => {
  const { amount, amountCents } = (req.body ?? {}) as {
    amount?: unknown;
    amountCents?: unknown;
  };
  try {
    res
      .status(201)
      .json(
        await requestDeposit(req.auth!.sub, req.params.clubId ?? '', {
          amount,
          amountCents,
        }),
      );
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/deposits', async (req, res) => {
  try {
    res.json(await listPendingDeposits(req.auth!.sub, req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.get('/:clubId/deposits/mine', async (req, res) => {
  try {
    res.json(await listMyDeposits(req.auth!.sub, req.params.clubId ?? ''));
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/deposits/:requestId/approve', async (req, res) => {
  try {
    res.json(
      await approveDeposit(
        req.auth!.sub,
        req.params.clubId ?? '',
        req.params.requestId ?? '',
      ),
    );
  } catch (err) {
    respondError(res, err);
  }
});

clubRouter.post('/:clubId/deposits/:requestId/reject', async (req, res) => {
  try {
    res.json(
      await rejectDeposit(
        req.auth!.sub,
        req.params.clubId ?? '',
        req.params.requestId ?? '',
      ),
    );
  } catch (err) {
    respondError(res, err);
  }
});

/** Build the per-club authorization context from the verified JWT. */
function toActor(req: Request): ClubActor {
  return { userId: req.auth!.sub, globalRole: req.auth!.role };
}

/**
 * `scheme://host` the client used to reach this server, honouring a reverse
 * proxy's `X-Forwarded-*` headers. Returns null if there's no usable Host.
 */
function requestOrigin(req: Request): string | null {
  const fwdHost = firstHeaderValue(req.headers['x-forwarded-host']);
  const host = fwdHost ?? req.headers.host;
  if (!host) return null;
  const fwdProto = firstHeaderValue(req.headers['x-forwarded-proto']);
  const scheme = fwdProto ?? req.protocol ?? 'http';
  return `${scheme}://${host}`;
}

function firstHeaderValue(v: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  return raw ? raw.split(',')[0]!.trim() || undefined : undefined;
}

function respondError(res: Response, err: unknown): void {
  const status = httpStatusFor(err);
  if (status === 500) {
    console.error('[clubs] unexpected error', err);
  }
  res.status(status).json({
    error: err instanceof Error ? err.name : 'Error',
    message:
      status === 500
        ? 'internal server error'
        : err instanceof Error
          ? err.message
          : 'request failed',
    ...errorBodyExtrasFor(err),
  });
}
