import { ClubRole, type GameType, type HandActionType, type HandStreet, Prisma, UserRole } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { boardByStreet, type HandRecord } from '../poker/handLog';
import { centsFromDb } from '../poker/money';
import { type ClubActor, clubRoleAtLeast, getClubRole } from './clubAuth';
import { ForbiddenError, NotFoundError, ValidationError } from './errors';

/**
 * Hand history (Sprint 24): write-once persistence of finished hands, the
 * `/api/hands` read model, and the retention sweep.
 *
 *   - `persistHand` writes a `HandRecord` (built by `poker/handLog.ts` the
 *     moment the hand ends) and all its players / actions / pots in **one**
 *     transaction. Rows are never updated.
 *   - Reads redact hole cards: the requester's own cards always, anyone
 *     else's only if they were shown at a contested showdown (`showedDown`).
 *     Mucked / folded hands stay hidden — for staff too.
 *   - `deleteExpiredHands` is the only deletion. It never touches `Ledger` /
 *     `TransactionLedger`.
 */

export const DEFAULT_HAND_PAGE_SIZE = 20;
export const MAX_HAND_PAGE_SIZE = 100;

/* -------------------------------------------------------------------------- */
/*  Write                                                                     */
/* -------------------------------------------------------------------------- */

/** Persist one finished hand, atomically. Returns the new `Hand.id`. */
export async function persistHand(record: HandRecord): Promise<string> {
  return prisma.$transaction(async (tx) => {
    const hand = await tx.hand.create({
      data: {
        tableId: record.tableId,
        clubId: record.clubId,
        handNumber: record.handNumber,
        gameType: record.gameType as GameType,
        tableName: record.tableName,
        smallBlindCents: BigInt(record.smallBlindCents),
        bigBlindCents: BigInt(record.bigBlindCents),
        dealerSeat: record.dealerSeat,
        board: record.board,
        potCents: BigInt(record.potCents),
        rakeCents: BigInt(record.rakeCents),
        startedAt: record.startedAt,
        endedAt: record.endedAt,
      },
      select: { id: true },
    });
    await tx.handPlayer.createMany({
      data: record.players.map((p) => ({
        handId: hand.id,
        userId: p.userId,
        nickname: p.nickname,
        isMock: p.isMock,
        seatIndex: p.seatIndex,
        startStackCents: BigInt(p.startStackCents),
        endStackCents: BigInt(p.endStackCents),
        netCents: BigInt(p.netCents),
        wonCents: BigInt(p.wonCents),
        holeCards: p.holeCards,
        showedDown: p.showedDown,
        wonAtShowdown: p.wonAtShowdown,
        vpip: p.flags.vpip,
        pfr: p.flags.pfr,
        threeBet: p.flags.threeBet,
        threeBetOpp: p.flags.threeBetOpp,
        sawFlop: p.flags.sawFlop,
        clubId: record.clubId,
        tableId: record.tableId,
        endedAt: record.endedAt,
      })),
    });
    if (record.actions.length > 0) {
      await tx.handAction.createMany({
        data: record.actions.map((a) => ({
          handId: hand.id,
          seq: a.seq,
          street: a.street as HandStreet,
          userId: a.userId,
          seatIndex: a.seatIndex,
          type: a.type as HandActionType,
          amountCents: BigInt(a.amountCents),
          totalBetCents: BigInt(a.totalBetCents),
          potAfterCents: BigInt(a.potAfterCents),
        })),
      });
    }
    if (record.pots.length > 0) {
      await tx.handPot.createMany({
        data: record.pots.map((p) => ({
          handId: hand.id,
          potIndex: p.potIndex,
          amountCents: BigInt(p.amountCents),
          rakeCents: BigInt(p.rakeCents),
          eligibleUserIds: p.eligibleUserIds,
          winners: p.winners as unknown as Prisma.InputJsonValue,
        })),
      });
    }
    return hand.id;
  });
}

/** Highest persisted `handNumber` at `tableId` (0 if none) — seeds the engine on load. */
export async function lastHandNumber(tableId: string): Promise<number> {
  const agg = await prisma.hand.aggregate({
    where: { tableId },
    _max: { handNumber: true },
  });
  return agg._max.handNumber ?? 0;
}

/**
 * Retention: delete hands that ended more than `retentionDays` ago (children
 * cascade). The only deletion of hand history; never touches either ledger.
 */
export async function deleteExpiredHands(
  retentionDays: number,
  now: Date = new Date(),
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new ValidationError('retentionDays must be positive');
  }
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const res = await prisma.hand.deleteMany({ where: { endedAt: { lt: cutoff } } });
  return res.count;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Run `deleteExpiredHands` now and then daily (timers `unref`'d so they never
 * hold the process open). Failures are logged, never thrown. Returns a stop fn.
 */
export function startHandRetentionJob(retentionDays: number): () => void {
  const run = (): void => {
    deleteExpiredHands(retentionDays)
      .then((n) => {
        if (n > 0) console.log(`[hands] retention: deleted ${n} hand(s) older than ${retentionDays}d`);
      })
      .catch((err) => console.error('[hands] retention sweep failed', err));
  };
  const first = setTimeout(run, 30_000);
  first.unref?.();
  const daily = setInterval(run, DAY_MS);
  daily.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(daily);
  };
}

/* -------------------------------------------------------------------------- */
/*  Read DTOs (the S24 API contract)                                          */
/* -------------------------------------------------------------------------- */

export interface HandWinnerView {
  userId: string;
  nickname: string;
  amountCents: number;
}

export interface HandSummary {
  id: string;
  tableId: string;
  tableName: string;
  clubId: string;
  handNumber: number;
  gameType: GameType;
  startedAt: string;
  endedAt: string;
  board: string[];
  potCents: number;
  rakeCents: number;
  /** Requester's net (after rake); null if they weren't dealt in. */
  myNetCents: number | null;
  myHoleCards: string[] | null;
  /** Everyone who won chips, by gross (pre-rake) amount across all pots. */
  winners: HandWinnerView[];
}

export interface HandPlayerView {
  userId: string;
  nickname: string;
  seatIndex: number;
  startStackCents: number;
  endStackCents: number;
  /** Own cards always; others' only if `showedDown`. */
  holeCards: string[] | null;
  netCents: number;
  showedDown: boolean;
}

export interface HandActionView {
  seq: number;
  street: HandStreet;
  userId: string | null;
  seatIndex: number | null;
  type: HandActionType;
  amountCents: number;
  totalBetCents: number;
  potAfterCents: number;
}

export interface HandPotView {
  index: number;
  amountCents: number;
  eligibleUserIds: string[];
  winners: { userId: string; amountCents: number }[];
}

export interface HandDetail extends HandSummary {
  smallBlindCents: number;
  bigBlindCents: number;
  dealerSeat: number;
  players: HandPlayerView[];
  actions: HandActionView[];
  streets: { FLOP: string[]; TURN: string[]; RIVER: string[] };
  pots: HandPotView[];
}

export interface HandPage {
  hands: HandSummary[];
  nextCursor: string | null;
}

const summaryPlayerSelect = {
  userId: true,
  nickname: true,
  netCents: true,
  wonCents: true,
  holeCards: true,
  seatIndex: true,
} satisfies Prisma.HandPlayerSelect;

const summarySelect = {
  id: true,
  tableId: true,
  tableName: true,
  clubId: true,
  handNumber: true,
  gameType: true,
  startedAt: true,
  endedAt: true,
  board: true,
  potCents: true,
  rakeCents: true,
  players: { select: summaryPlayerSelect, orderBy: { seatIndex: 'asc' } },
} satisfies Prisma.HandSelect;

type SummaryRow = Prisma.HandGetPayload<{ select: typeof summarySelect }>;

function toSummary(row: SummaryRow, viewerId: string): HandSummary {
  const me = row.players.find((p) => p.userId === viewerId) ?? null;
  return {
    id: row.id,
    tableId: row.tableId,
    tableName: row.tableName,
    clubId: row.clubId,
    handNumber: row.handNumber,
    gameType: row.gameType,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt.toISOString(),
    board: row.board,
    potCents: centsFromDb(row.potCents),
    rakeCents: centsFromDb(row.rakeCents),
    myNetCents: me ? centsFromDb(me.netCents) : null,
    myHoleCards: me ? me.holeCards : null,
    winners: row.players
      .filter((p) => p.wonCents > 0n)
      .sort((a, b) => (b.wonCents > a.wonCents ? 1 : b.wonCents < a.wonCents ? -1 : 0))
      .map((p) => ({ userId: p.userId, nickname: p.nickname, amountCents: centsFromDb(p.wonCents) })),
  };
}

/** `?limit=` → 1..MAX (default 20). */
export function parseHandPageLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_HAND_PAGE_SIZE;
  const n = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1) throw new ValidationError('limit must be a positive integer');
  return Math.min(n, MAX_HAND_PAGE_SIZE);
}

/**
 * Keyset filter for "older than the cursor hand" in (endedAt desc, id desc)
 * order. An unknown cursor is a 400, not an empty page.
 */
async function cursorWhere(cursor: string | undefined): Promise<Prisma.HandWhereInput> {
  if (!cursor) return {};
  const at = await prisma.hand.findUnique({ where: { id: cursor }, select: { endedAt: true } });
  if (!at) throw new ValidationError('invalid cursor');
  return {
    OR: [{ endedAt: { lt: at.endedAt } }, { endedAt: at.endedAt, id: { lt: cursor } }],
  };
}

async function page(
  where: Prisma.HandWhereInput,
  viewerId: string,
  limit: number,
  cursor: string | undefined,
): Promise<HandPage> {
  const rows = await prisma.hand.findMany({
    where: { AND: [where, await cursorWhere(cursor)] },
    orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: summarySelect,
  });
  const more = rows.length > limit;
  const pageRows = more ? rows.slice(0, limit) : rows;
  return {
    hands: pageRows.map((r) => toSummary(r, viewerId)),
    nextCursor: more ? pageRows[pageRows.length - 1]!.id : null,
  };
}

/** `GET /api/hands/mine` — hands the caller was dealt into, newest first. */
export function listMyHands(
  userId: string,
  limit: number,
  cursor?: string,
): Promise<HandPage> {
  return page({ players: { some: { userId } } }, userId, limit, cursor);
}

/** Club staff (AGENT and up) or a platform ADMIN. */
async function isStaffOf(actor: ClubActor, clubId: string): Promise<boolean> {
  if (actor.globalRole === UserRole.ADMIN) return true;
  return clubRoleAtLeast(await getClubRole(actor.userId, clubId), ClubRole.AGENT);
}

/**
 * `GET /api/hands/table/:tableId`. Club staff / ADMIN see every hand at the
 * table; a plain member sees only the hands they were dealt into there (and
 * must have played at the table at all). Non-members: 403.
 */
export async function listTableHands(
  actor: ClubActor,
  tableId: string,
  limit: number,
  cursor?: string,
): Promise<HandPage> {
  const table = await prisma.table.findUnique({
    where: { id: tableId },
    select: { clubId: true, club: { select: { deletedAt: true } } },
  });
  if (!table || table.club.deletedAt) throw new NotFoundError('table', tableId);
  if (await isStaffOf(actor, table.clubId)) {
    return page({ tableId }, actor.userId, limit, cursor);
  }
  if ((await getClubRole(actor.userId, table.clubId)) === null) {
    throw new ForbiddenError('only members of this club may view its hand history');
  }
  const played = await prisma.handPlayer.findFirst({
    where: { tableId, userId: actor.userId },
    select: { id: true },
  });
  if (!played) {
    throw new ForbiddenError('you have not played at this table');
  }
  return page({ tableId, players: { some: { userId: actor.userId } } }, actor.userId, limit, cursor);
}

/**
 * `GET /api/hands/:handId`. Allowed for anyone dealt into the hand, and for
 * the club's staff / a platform ADMIN. Other club members: 403; everyone
 * else: 404 (existence isn't revealed).
 */
export async function getHandDetail(actor: ClubActor, handId: string): Promise<HandDetail> {
  const row = await prisma.hand.findUnique({
    where: { id: handId },
    select: {
      ...summarySelect,
      smallBlindCents: true,
      bigBlindCents: true,
      dealerSeat: true,
      players: {
        orderBy: { seatIndex: 'asc' },
        select: {
          ...summaryPlayerSelect,
          startStackCents: true,
          endStackCents: true,
          showedDown: true,
        },
      },
      actions: { orderBy: { seq: 'asc' } },
      pots: { orderBy: { potIndex: 'asc' } },
    },
  });
  if (!row) throw new NotFoundError('hand', handId);
  const participant = row.players.some((p) => p.userId === actor.userId);
  if (!participant && !(await isStaffOf(actor, row.clubId))) {
    if ((await getClubRole(actor.userId, row.clubId)) === null) {
      throw new NotFoundError('hand', handId);
    }
    throw new ForbiddenError('you were not dealt into this hand');
  }

  return {
    ...toSummary(row, actor.userId),
    smallBlindCents: centsFromDb(row.smallBlindCents),
    bigBlindCents: centsFromDb(row.bigBlindCents),
    dealerSeat: row.dealerSeat,
    players: row.players.map((p) => ({
      userId: p.userId,
      nickname: p.nickname,
      seatIndex: p.seatIndex,
      startStackCents: centsFromDb(p.startStackCents),
      endStackCents: centsFromDb(p.endStackCents),
      holeCards: p.userId === actor.userId || p.showedDown ? p.holeCards : null,
      netCents: centsFromDb(p.netCents),
      showedDown: p.showedDown,
    })),
    actions: row.actions.map((a) => ({
      seq: a.seq,
      street: a.street,
      userId: a.userId,
      seatIndex: a.seatIndex,
      type: a.type,
      amountCents: centsFromDb(a.amountCents),
      totalBetCents: centsFromDb(a.totalBetCents),
      potAfterCents: centsFromDb(a.potAfterCents),
    })),
    streets: boardByStreet(row.board),
    pots: row.pots.map((p) => ({
      index: p.potIndex,
      amountCents: centsFromDb(p.amountCents),
      eligibleUserIds: p.eligibleUserIds,
      winners: (p.winners as { userId: string; amountCents: number }[]).map((w) => ({
        userId: w.userId,
        amountCents: w.amountCents,
      })),
    })),
  };
}
